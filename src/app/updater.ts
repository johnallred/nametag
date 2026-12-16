// The updater: poll the manifest, decide, download, verify, stage, and tell
// the launcher. It lives in the app, not the launcher, so its own bugs can be
// fixed by shipping an update (ADR-0005). See DESIGN.md#update-lifecycle.

import { createHash, type KeyObject } from "node:crypto";
import { mkdir, readFile, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "../shared/fs.ts";
import { stagedLauncherName } from "../shared/launcher-files.ts";
import type { Logger } from "../shared/log.ts";
import { evaluateRelease, launcherUpdateFor, ManifestError, readSignedManifest, type Artifact, type LauncherBuild, type Release, type RejectionReason } from "../shared/manifest.ts";
import type { DataLayout } from "../shared/paths.ts";
import { downloadVerified, fetchTextLimited, HttpError, VerificationError, type Fetch } from "./download.ts";

export interface UpdaterOptions {
  readonly manifestUrl: string;
  /** The trust anchors, baked into the bundle at build time. Any one may sign a release. */
  readonly publicKeys: readonly KeyObject[];
  readonly installedVersion: string;
  readonly launcherVersion: string;
  readonly badVersions: ReadonlySet<string>;
  /** Random per-install ID from client-id.ts; picks the rollout bucket. */
  readonly clientId: string;
  readonly layout: DataLayout;
  readonly log: Logger;
  readonly pollIntervalMs: number;
  /** Called once, after a release is fully staged. Polling stops at that point. */
  readonly onStaged: (version: string) => void;
  /**
   * Called once per launcher version, after a newer launcher executable is
   * downloaded, verified and placed in launcher-staged/ (ADR-0007). Absent
   * means this app does not stage launchers.
   */
  readonly onLauncherStaged?: (version: string) => void;

  readonly channel?: string;
  /** Never stage anything newer than this. */
  readonly pinnedVersion?: string;
  /** Defaults to this machine, e.g. "darwin-arm64". Overridable for tests. */
  readonly platformKey?: string;
  /** Free bytes on the volume holding `dir`. Injectable so tests need no real disk. */
  readonly freeBytes?: (dir: string) => Promise<number>;
  /** Delay before the first check, so startup and the health check finish first. */
  readonly initialDelayMs?: number;
  /** The first check lands at a random point in this window after the initial delay. Defaults to the poll interval. */
  readonly initialSpreadMs?: number;
  /** First retry delay after a failed check; doubles per failure up to pollIntervalMs. */
  readonly retryBaseMs?: number;
  /** ±fraction applied to every delay so a fleet doesn't poll in lockstep. */
  readonly jitter?: number;
  readonly manifestTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly maxManifestBytes?: number;
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  readonly random?: () => number;
}

export type CheckOutcome =
  | { readonly status: "staged"; readonly version: string }
  | { readonly status: "no-update"; readonly reason: RejectionReason; readonly detail: string };

const MAX_DOWNLOAD_ATTEMPTS = 3;

// Rejections an operator should hear about; the rest are routine.
const NOTEWORTHY: ReadonlySet<RejectionReason> = new Set(["expired", "wrong-channel", "launcher-too-old"]);

const OFFLINE_CODES: ReadonlySet<string> = new Set(["ENOTFOUND", "ECONNREFUSED", "ENETUNREACH", "EAI_AGAIN", "ETIMEDOUT"]);

/** fetch reports a network failure as a TypeError whose `cause` carries the system error code. */
function isOfflineError(error: unknown): boolean {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && OFFLINE_CODES.has(code);
}

export class Updater {
  readonly #options: Required<Omit<UpdaterOptions, "fetch" | "pinnedVersion" | "onLauncherStaged">> & {
    fetch: Fetch;
    pinnedVersion?: string;
    onLauncherStaged?: (version: string) => void;
  };
  readonly #abort = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #failures = 0;
  #offline = false;
  /** The ETag and verified release from the last full manifest response. */
  #lastEtag: string | undefined;
  #lastRelease: Release | undefined;
  /** Launcher versions already handed to the launcher by this process, so a refusal is not retried every poll. */
  readonly #launchersOffered = new Set<string>();

  constructor(options: UpdaterOptions) {
    this.#options = {
      channel: "stable",
      platformKey: `${process.platform}-${process.arch}`,
      freeBytes: async (dir) => {
        const stats = await statfs(dir);
        return Number(stats.bavail) * Number(stats.bsize);
      },
      initialDelayMs: 10_000,
      initialSpreadMs: options.pollIntervalMs,
      retryBaseMs: 60_000,
      jitter: 0.1,
      manifestTimeoutMs: 30_000,
      downloadTimeoutMs: 10 * 60_000,
      maxManifestBytes: 64 * 1024,
      fetch: globalThis.fetch,
      now: () => new Date(),
      random: Math.random,
      ...options,
    };
  }

  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = true;
    // A fleet that all restarts together (a reboot, a deploy) would otherwise
    // all check together. Spread the first check across the window.
    this.#schedule(this.#options.initialDelayMs + this.#options.random() * this.#options.initialSpreadMs);
  }

  /** Stops polling and aborts any request in flight. */
  stop(): void {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#abort.abort();
  }

  /** One full check. Throws on network, signature or verification failures. */
  async checkNow(): Promise<CheckOutcome> {
    const release = await this.#fetchManifest();
    // A launcher update does not depend on the app release being newer. It also
    // comes first: a release that needs a newer launcher is rejected below
    // until the launcher has moved.
    await this.#stageLauncher(release);
    const decision = evaluateRelease(release, {
      installedVersion: this.#options.installedVersion,
      launcherVersion: this.#options.launcherVersion,
      channel: this.#options.channel,
      badVersions: this.#options.badVersions,
      clientId: this.#options.clientId,
      ...(this.#options.pinnedVersion === undefined ? {} : { pinnedVersion: this.#options.pinnedVersion }),
      platformKey: this.#options.platformKey,
      now: this.#options.now(),
    });
    if (!decision.accepted) {
      return { status: "no-update", reason: decision.reason, detail: decision.detail };
    }
    if (decision.mandatory) {
      this.#options.log.warn("mandatory update", { stagedVersion: release.version, minVersion: release.minVersion });
    }
    await this.#stage(release);
    return { status: "staged", version: release.version };
  }

  #schedule(delayMs: number): void {
    const spread = 1 + (this.#options.random() * 2 - 1) * this.#options.jitter;
    this.#timer = setTimeout(() => void this.#runScheduledCheck(), delayMs * spread);
    // The updater alone must never keep the process alive.
    this.#timer.unref();
  }

  async #runScheduledCheck(): Promise<void> {
    const { log } = this.#options;
    let retryAfterMs = 0;
    try {
      const outcome = await this.checkNow();
      this.#failures = 0;
      if (this.#offline) {
        this.#offline = false;
        log.info("back online");
      }
      if (outcome.status === "staged") {
        log.info("update staged", { stagedVersion: outcome.version });
        this.#running = false;
        this.#options.onStaged(outcome.version);
        return;
      }
      const level = NOTEWORTHY.has(outcome.reason) ? "warn" : "info";
      log[level]("no update", { reason: outcome.reason, detail: outcome.detail });
    } catch (error) {
      if (!this.#running) {
        return; // Aborted by stop(); not a failure.
      }
      this.#failures += 1;
      if (error instanceof HttpError && error.retryAfterMs !== undefined) {
        retryAfterMs = error.retryAfterMs;
      }
      if (isOfflineError(error)) {
        // Being offline is normal for a laptop. Say so once, not on every retry.
        if (!this.#offline) {
          this.#offline = true;
          log.info("offline; will keep retrying", { consecutiveFailures: this.#failures });
        }
      } else {
        // A bad signature is worth shouting about: it means tampering or a key mix-up.
        const level = error instanceof ManifestError ? "error" : "warn";
        log[level]("update check failed", { error, consecutiveFailures: this.#failures, retryInMs: this.#nextDelay() });
      }
    }
    if (this.#running) {
      // A server that says "come back in 30 seconds" is never retried sooner.
      this.#schedule(Math.max(this.#nextDelay(), retryAfterMs));
    }
  }

  /** The poll interval when healthy; otherwise exponential backoff from retryBaseMs, capped at the poll interval. */
  #nextDelay(): number {
    const { pollIntervalMs, retryBaseMs } = this.#options;
    return this.#failures === 0 ? pollIntervalMs : Math.min(pollIntervalMs, retryBaseMs * 2 ** (this.#failures - 1));
  }

  async #fetchManifest(): Promise<Release> {
    const { manifestUrl, channel, maxManifestBytes, manifestTimeoutMs, publicKeys } = this.#options;
    // The configured URL names the stable manifest; other channels sit beside it.
    const url = channel === "stable" ? new URL(manifestUrl) : new URL(`manifest-${channel}.json`, manifestUrl);
    // Identify this install so the server can count the fleet. NAMETAG_TELEMETRY=off sends nothing.
    const headers =
      process.env.NAMETAG_TELEMETRY === "off"
        ? undefined
        : {
            "User-Agent": `nametag/${this.#options.installedVersion} (${process.platform}-${process.arch})`,
            "X-Nametag-Client": this.#options.clientId,
          };
    const response = await fetchTextLimited(
      url,
      maxManifestBytes,
      { fetch: this.#options.fetch, signal: this.#signal(manifestTimeoutMs), ...(headers === undefined ? {} : { headers }) },
      this.#lastEtag === undefined ? {} : { "If-None-Match": this.#lastEtag },
    );
    if (response.status === 304 && this.#lastRelease !== undefined) {
      // Unchanged since a manifest we already verified. checkNow still runs
      // evaluateRelease on it, so expiry is checked on every poll.
      return this.#lastRelease;
    }
    let document: unknown;
    try {
      document = JSON.parse(response.text);
    } catch {
      throw new ManifestError("manifest is not valid JSON");
    }
    // Accept a manifest signed by any trusted key; if none verify, report the last failure.
    let lastError: unknown;
    for (const publicKey of publicKeys) {
      try {
        const release = readSignedManifest(document, publicKey);
        // Remember the tag only after the signature checked out.
        this.#lastEtag = response.etag;
        this.#lastRelease = release;
        return release;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  /** Downloads, verifies and stages a newer launcher for this machine, then tells the launcher. Never throws: the app update must go on. */
  async #stageLauncher(release: Release): Promise<void> {
    const { log, onLauncherStaged, platformKey, launcherVersion, channel } = this.#options;
    if (!onLauncherStaged || release.channel !== channel || Date.parse(release.expiresAt) <= this.#options.now().getTime()) {
      return;
    }
    const build = launcherUpdateFor(release, platformKey, launcherVersion);
    if (build === null || this.#launchersOffered.has(build.version)) {
      return;
    }
    try {
      await this.#downloadLauncher(build);
      this.#launchersOffered.add(build.version);
      log.info("launcher staged", { launcherVersion: build.version, running: launcherVersion });
      onLauncherStaged(build.version);
    } catch (error) {
      if (this.#running) {
        log.warn("could not stage the launcher update", { launcherVersion: build.version, error });
      }
    }
  }

  async #downloadLauncher(build: LauncherBuild): Promise<void> {
    const { layout, log, platformKey } = this.#options;
    const final = path.join(layout.launcherStaging, stagedLauncherName(build.version, platformKey));
    if (await fileMatches(final, build)) {
      return; // A previous run staged it but died before telling the launcher.
    }
    const needed = build.size * 2 + 50 * 1024 * 1024;
    const free = await this.#options.freeBytes(layout.root);
    if (free < needed) {
      throw new Error(`not enough disk space to stage launcher ${build.version}: need ${needed} bytes, have ${free}`);
    }
    await mkdir(layout.launcherStaging, { recursive: true });
    const partial = `${final}.partial`;
    const url = new URL(build.url, this.#options.manifestUrl);
    log.info("downloading launcher", { launcherVersion: build.version, url: url.href, bytes: build.size });
    for (let attempt = 1; ; attempt++) {
      try {
        await downloadVerified(url, partial, build, { fetch: this.#options.fetch, signal: this.#signal(this.#options.downloadTimeoutMs) });
        break;
      } catch (error) {
        if (attempt >= MAX_DOWNLOAD_ATTEMPTS || error instanceof VerificationError) {
          await rm(partial, { force: true });
          throw error;
        }
      }
    }
    await renameWithRetry(partial, final);
  }

  // Downloads into versions/<v>.partial/ and renames it to versions/<v>/ only
  // once verified. A crash at any point leaves at most a .partial folder, which
  // the launcher deletes at startup (DESIGN.md#atomicity).
  async #stage(release: Release): Promise<void> {
    const { layout, log } = this.#options;
    // evaluateRelease already rejected a release with no build for this machine.
    const artifact = release.artifacts?.[this.#options.platformKey] ?? release.artifact;
    // Safe as a path segment: validateRelease guarantees MAJOR.MINOR.PATCH.
    const finalDir = path.join(layout.versions, release.version);
    if (await isStaged(finalDir, artifact)) {
      // A previous run staged it but died before telling the launcher.
      log.info("release already staged", { stagedVersion: release.version });
      return;
    }
    await rm(finalDir, { recursive: true, force: true });

    const needed = artifact.size * 2 + 50 * 1024 * 1024; // download plus unpack, plus headroom
    await mkdir(layout.versions, { recursive: true });
    const free = await this.#options.freeBytes(layout.versions);
    if (free < needed) {
      log.warn("not enough disk space", { stagedVersion: release.version, needed, free });
      throw new Error(`not enough disk space to stage ${release.version}: need ${needed} bytes, have ${free}`);
    }

    const partialDir = `${finalDir}.partial`;
    try {
      await mkdir(partialDir, { recursive: true });
      const url = new URL(artifact.url, this.#options.manifestUrl);
      log.info("downloading release", { stagedVersion: release.version, url: url.href, bytes: artifact.size });
      const started = performance.now();
      const file = path.join(partialDir, "app.cjs");
      for (let attempt = 1; ; attempt++) {
        try {
          await downloadVerified(
            url,
            file,
            artifact,
            { fetch: this.#options.fetch, signal: this.#signal(this.#options.downloadTimeoutMs) },
            (percent) => log.info("download progress", { stagedVersion: release.version, percent }),
          );
          break;
        } catch (error) {
          // Bad bytes or the last attempt: give up. Anything else may resume.
          if (attempt >= MAX_DOWNLOAD_ATTEMPTS || error instanceof VerificationError) {
            throw error;
          }
          const offset = (await stat(file).catch(() => null))?.size ?? 0;
          log.warn("download interrupted; will resume", { stagedVersion: release.version, attempt, offset, error });
        }
      }
      log.info("download verified", {
        stagedVersion: release.version,
        bytes: artifact.size,
        ms: Math.round(performance.now() - started),
      });
      await renameWithRetry(partialDir, finalDir);
      // Re-check what is now at its final path, so only bytes that match the
      // signed manifest can ever sit under versions/<v>/.
      if (!(await isStaged(finalDir, artifact))) {
        await rm(finalDir, { recursive: true, force: true });
        throw new Error("staged artifact failed re-verification");
      }
    } catch (error) {
      await rm(partialDir, { recursive: true, force: true });
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EROFS" || code === "EPERM") {
        // Say what is wrong and where, once, instead of a bare errno.
        log.error("cannot stage update; data folder is not writable", { path: layout.versions, code });
      }
      throw error;
    }
  }

  #signal(timeoutMs: number): AbortSignal {
    return AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)]);
  }
}

async function isStaged(dir: string, artifact: Artifact): Promise<boolean> {
  try {
    const content = await readFile(path.join(dir, "app.cjs"));
    return content.length === artifact.size && createHash("sha256").update(content).digest("hex") === artifact.sha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** True if `file` is exactly the artifact the manifest describes. */
async function fileMatches(file: string, artifact: Artifact): Promise<boolean> {
  const info = await stat(file).catch(() => null);
  if (info === null || info.size !== artifact.size) {
    return false;
  }
  return createHash("sha256").update(await readFile(file)).digest("hex") === artifact.sha256;
}

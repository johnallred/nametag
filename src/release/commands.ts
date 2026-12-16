// The developer-side release tool: generate the signing key, and publish a
// built app.cjs into a release directory that the update server serves.

import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../shared/fs.ts";
import { createSignedManifest, readSignedManifest, type LauncherBuild, type Release } from "../shared/manifest.ts";
import { compareVersions, parseVersion } from "../shared/semver.ts";
import { decodePrivateKey, decodePublicKey, generateSigningKeyPair } from "../shared/signing.ts";

export const PRIVATE_KEY_FILE = "signing.key";
export const PUBLIC_KEY_FILE = "signing.pub";
export const MANIFEST_FILE = "manifest.json";

/** Stable keeps the original file name; every other channel gets its own manifest. */
export function manifestFileFor(channel: string): string {
  // The name becomes part of a path, so keep it to a safe alphabet.
  if (!/^[a-z0-9-]+$/.test(channel)) {
    throw new Error(`channel must be lowercase letters, digits and dashes, got "${channel}"`);
  }
  return channel === "stable" ? MANIFEST_FILE : `manifest-${channel}.json`;
}

export interface KeygenResult {
  readonly privateKeyPath: string;
  readonly publicKeyPath: string;
  readonly publicKey: string;
}

/** Writes a new key pair into `outDir`. Never overwrites an existing key. */
export async function keygen(outDir: string): Promise<KeygenResult> {
  const pair = generateSigningKeyPair();
  const privateKeyPath = path.join(outDir, PRIVATE_KEY_FILE);
  const publicKeyPath = path.join(outDir, PUBLIC_KEY_FILE);

  await mkdir(outDir, { recursive: true });
  // `wx` fails if the file exists: silently replacing a signing key would
  // orphan every installed client, which only trusts the old one.
  await writeFile(privateKeyPath, `${pair.privateKey}\n`, { flag: "wx", mode: 0o600 });
  await writeFile(publicKeyPath, `${pair.publicKey}\n`, { flag: "wx" });
  return { privateKeyPath, publicKeyPath, publicKey: pair.publicKey };
}

export type ArtifactLayout = "versioned" | "flat";

export function artifactPathFor(version: string, layout: ArtifactLayout): string {
  return layout === "flat" ? `app-${version}.cjs` : `artifacts/${version}/app.cjs`;
}

export interface PublishOptions {
  /** The built app bundle to release. */
  readonly artifactPath: string;
  readonly version: string;
  /** Base64 PKCS#8 Ed25519 private key. */
  readonly privateKey: string;
  /** The release directory served by the update server. */
  readonly root: string;
  readonly channel?: string;
  readonly minLauncherVersion?: string;
  /** 0 to 100. Omit to release to everyone. */
  readonly rolloutPercent?: number;
  /** Clients older than this get the release regardless of pins. */
  readonly minVersion?: string;
  /** Per-platform builds: platform key to built file, e.g. { "linux-x64": "dist/linux.cjs" }. */
  readonly targets?: Readonly<Record<string, string>>;
  /**
   * Per-platform launcher executables, e.g. { "linux-x64": "dist/launcher/nametag" }, all of
   * the version in `launcherVersion`. Omit to keep the launchers of the previous release.
   */
  readonly launcherTargets?: Readonly<Record<string, string>>;
  /** The version the files in `launcherTargets` are. Required with them. */
  readonly launcherVersion?: string;
  /**
   * Where the artifact goes relative to the manifest. "versioned" (default) uses
   * `artifacts/<version>/app.cjs`, for the static update server. "flat" uses
   * `app-<version>.cjs` next to the manifest, which is the shape of a GitHub
   * release's assets (a flat list of files).
   */
  readonly layout?: ArtifactLayout;
  /** How long the signed manifest stays valid (DESIGN.md#manifest). */
  readonly validDays?: number;
  readonly now?: Date;
}

/**
 * Copies the artifact into `<root>/artifacts/<version>/app.cjs` (or, with the
 * "flat" layout, `<root>/app-<version>.cjs`) and replaces
 * `<root>/manifest.json` with a newly signed manifest pointing at it.
 *
 * The manifest is written last and atomically, so clients see either the
 * previous release or the complete new one, never a manifest pointing at a
 * missing artifact. Re-running after a crash is safe.
 */
export async function publish(options: PublishOptions): Promise<Release> {
  const {
    artifactPath,
    version,
    root,
    channel = "stable",
    minLauncherVersion = "1.0.0",
    layout = "versioned",
    validDays = 30,
    now = new Date(),
  } = options;
  parseVersion(version);
  parseVersion(minLauncherVersion);
  const expiresAt = expiryFrom(now, validDays);

  const privateKey = decodePrivateKey(options.privateKey);
  const previous = await readCurrentRelease(root, createPublicKey(privateKey), channel);
  if (previous && compareVersions(version, previous.version) <= 0) {
    // Clients only accept strictly newer versions (ADR-0004), so publishing
    // this would be ignored at best. Catch the mistake here instead.
    throw new Error(`version ${version} is not newer than the published ${previous.version}`);
  }

  const artifact = await readFile(artifactPath);
  const sha256 = createHash("sha256").update(artifact).digest("hex");
  const relativeUrl = artifactPathFor(version, layout);
  await storeArtifact(path.join(root, relativeUrl), artifact, sha256);

  const artifacts: Record<string, { url: string; size: number; sha256: string }> = {};
  for (const [key, file] of Object.entries(options.targets ?? {})) {
    const content = await readFile(file);
    const digest = createHash("sha256").update(content).digest("hex");
    const url = `artifacts/${version}/${key}/app.cjs`;
    await storeArtifact(path.join(root, url), content, digest);
    artifacts[key] = { url, size: content.length, sha256: digest };
  }

  const launchers = await storeLaunchers(options, root, previous?.launchers);

  const release: Release = {
    version,
    channel,
    publishedAt: toUtcTimestamp(now),
    expiresAt,
    minLauncherVersion,
    artifact: { url: relativeUrl, size: artifact.length, sha256 },
    ...(options.rolloutPercent === undefined ? {} : { rolloutPercent: options.rolloutPercent }),
    ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
    ...(Object.keys(artifacts).length === 0 ? {} : { artifacts }),
    ...(launchers === undefined ? {} : { launchers }),
  };
  await writeManifest(root, release, privateKey);
  return release;
}

/**
 * Stores the launcher builds named in the options and returns the manifest
 * entries. With none named, the previous release's launchers carry forward, so
 * an ordinary app release does not take a launcher update away from clients
 * that have not applied it yet.
 */
async function storeLaunchers(
  options: PublishOptions,
  root: string,
  previous: Release["launchers"],
): Promise<Record<string, LauncherBuild> | undefined> {
  const entries = Object.entries(options.launcherTargets ?? {});
  if (entries.length === 0) {
    return previous === undefined ? undefined : { ...previous };
  }
  const { launcherVersion } = options;
  if (launcherVersion === undefined) {
    throw new Error("--launcher-version is required with --launcher-target");
  }
  parseVersion(launcherVersion);
  const result: Record<string, LauncherBuild> = {};
  for (const [key, file] of entries) {
    const content = await readFile(file);
    const digest = createHash("sha256").update(content).digest("hex");
    const url = `launchers/${launcherVersion}/${key}/${key.startsWith("win32") ? "nametag.exe" : "nametag"}`;
    await storeArtifact(path.join(root, url), content, digest);
    result[key] = { version: launcherVersion, url, size: content.length, sha256: digest };
  }
  return result;
}

export interface RefreshOptions {
  readonly root: string;
  /** Base64 PKCS#8 Ed25519 private key. */
  readonly privateKey: string;
  /** Widen (or narrow) the rollout while re-signing. Omit to keep what is there. */
  readonly rolloutPercent?: number;
  /** Which channel's manifest to re-sign. Defaults to stable. */
  readonly channel?: string;
  readonly validDays?: number;
  readonly now?: Date;
}

/**
 * Re-signs the current release with a new expiry date, changing nothing else.
 *
 * Manifests expire so a stale one can't be replayed forever (ADR-0004). The
 * flip side is that if no release goes out before expiry, clients stop
 * accepting updates. Run this on a schedule (e.g. weekly, with the default
 * 30-day validity) to keep the current manifest fresh between releases.
 */
export async function refresh({ root, privateKey: encodedKey, channel = "stable", rolloutPercent, validDays = 30, now = new Date() }: RefreshOptions): Promise<Release> {
  const expiresAt = expiryFrom(now, validDays);
  const privateKey = decodePrivateKey(encodedKey);
  const current = await readCurrentRelease(root, createPublicKey(privateKey), channel);
  if (!current) {
    throw new Error(`no ${manifestFileFor(channel)} in ${root}; publish a release first`);
  }
  // Refuse to extend the life of a manifest whose artifact has gone missing
  // or changed: every client would download it and fail verification.
  const artifact = await readFile(path.join(root, current.artifact.url)).catch(() => null);
  if (!artifact || createHash("sha256").update(artifact).digest("hex") !== current.artifact.sha256) {
    throw new Error(`artifact for ${current.version} is missing or doesn't match the manifest`);
  }

  const refreshed: Release = {
    ...current, // carries rolloutPercent, now that validateRelease keeps it
    expiresAt,
    ...(rolloutPercent === undefined ? {} : { rolloutPercent }),
  };
  await writeManifest(root, refreshed, privateKey);
  return refreshed;
}

export interface VerifyOptions {
  readonly root: string;
  /** Base64 public key, same format keygen prints. */
  readonly publicKey: string;
  readonly now?: Date;
}

/** Checks a published release directory the way a client would. Throws with a specific reason. */
export async function verify({ root, publicKey, now = new Date() }: VerifyOptions): Promise<Release> {
  const text = await readFile(path.join(root, MANIFEST_FILE), "utf8").catch(() => {
    throw new Error(`no ${MANIFEST_FILE} in ${root}`);
  });
  const release = readSignedManifest(JSON.parse(text), decodePublicKey(publicKey));
  if (Date.parse(release.expiresAt) <= now.getTime()) {
    throw new Error(`manifest expired at ${release.expiresAt}`);
  }
  const artifactFile = path.resolve(root, release.artifact.url);
  if (path.relative(path.resolve(root), artifactFile).startsWith("..")) {
    throw new Error(`artifact url ${release.artifact.url} points outside ${root}`);
  }
  const bytes = await readFile(artifactFile).catch(() => {
    throw new Error(`artifact ${release.artifact.url} is missing from ${root}`);
  });
  if (bytes.length !== release.artifact.size) {
    throw new Error(`artifact is ${bytes.length} bytes, manifest says ${release.artifact.size}`);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== release.artifact.sha256) {
    throw new Error(`artifact sha256 is ${sha256}, manifest says ${release.artifact.sha256}`);
  }
  for (const [key, build] of Object.entries(release.launchers ?? {})) {
    const file = path.resolve(root, build.url);
    if (path.relative(path.resolve(root), file).startsWith("..")) {
      throw new Error(`launcher url ${build.url} points outside ${root}`);
    }
    const content = await readFile(file).catch(() => {
      throw new Error(`launcher ${build.url} for ${key} is missing from ${root}`);
    });
    if (content.length !== build.size || createHash("sha256").update(content).digest("hex") !== build.sha256) {
      throw new Error(`launcher ${build.url} for ${key} does not match the manifest`);
    }
  }
  return release;
}

async function writeManifest(root: string, release: Release, privateKey: KeyObject): Promise<void> {
  const manifest = createSignedManifest(release, privateKey);
  await writeFileAtomic(path.join(root, manifestFileFor(release.channel)), `${JSON.stringify(manifest, null, 2)}\n`);
}

function expiryFrom(now: Date, validDays: number): string {
  if (!Number.isFinite(validDays) || validDays <= 0) {
    throw new Error(`validDays must be positive, got ${validDays}`);
  }
  return toUtcTimestamp(new Date(now.getTime() + validDays * 24 * 60 * 60 * 1000));
}

/** The release currently published on `channel`, or null if none yet. */
async function readCurrentRelease(root: string, publicKey: KeyObject, channel: string): Promise<Release | null> {
  let text: string;
  try {
    text = await readFile(path.join(root, manifestFileFor(channel)), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  try {
    return readSignedManifest(JSON.parse(text), publicKey);
  } catch (error) {
    // Most likely the wrong key file. Publishing anyway would ship a manifest
    // that every installed client rejects.
    throw new Error(`existing ${manifestFileFor(channel)} can't be verified with this signing key: ${(error as Error).message}`);
  }
}

// Artifacts are immutable once published: clients and CDNs cache them forever.
// An identical file may already be there if an earlier publish crashed before
// writing the manifest; anything else is an error.
async function storeArtifact(destination: string, content: Buffer, sha256: string): Promise<void> {
  const existing = await readFile(destination).catch(() => null);
  if (existing) {
    if (createHash("sha256").update(existing).digest("hex") !== sha256) {
      throw new Error(`${destination} already exists with different content; artifacts are immutable`);
    }
    return;
  }
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFileAtomic(destination, content);
}

function toUtcTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

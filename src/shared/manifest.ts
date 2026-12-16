// The release manifest: its shape, how it's signed and verified, and the rules
// a client applies before acting on it. See DESIGN.md#manifest and ADR-0004.

import { createHash, type KeyObject } from "node:crypto";
import { compareVersions, isValidVersion } from "./semver.ts";
import { signBytes, verifyBytes } from "./signing.ts";

export interface Artifact {
  /** Location of app.cjs, resolved relative to the manifest's own URL. */
  readonly url: string;
  /** Exact size in bytes. Downloads are aborted as soon as they exceed it. */
  readonly size: number;
  /** Lowercase hex SHA-256 of the artifact. */
  readonly sha256: string;
}

/** A launcher executable for one platform. The launcher's own version is separate from the app's. */
export interface LauncherBuild extends Artifact {
  /** The launcher version this file is, e.g. "1.2.0". */
  readonly version: string;
}

export interface Release {
  readonly version: string;
  readonly channel: string;
  /** ISO 8601 UTC timestamps, e.g. "2026-11-18T12:00:00Z". */
  readonly publishedAt: string;
  readonly expiresAt: string;
  /** Oldest launcher able to run this release (ADR-0002). */
  readonly minLauncherVersion: string;
  readonly artifact: Artifact;
  /** 0 to 100. Absent means everyone. Part of the signed bytes, so a server cannot change it. */
  readonly rolloutPercent?: number;
  /** Clients older than this must take this release and ignore holds such as a pin. */
  readonly minVersion?: string;
  /** Per-platform builds, keyed like "darwin-arm64". Absent means `artifact` is for everyone. */
  readonly artifacts?: Readonly<Record<string, Artifact>>;
  /** Per-platform launcher executables, keyed like "darwin-arm64". Lets the app stage a newer launcher (ADR-0007). */
  readonly launchers?: Readonly<Record<string, LauncherBuild>>;
}

/**
 * What's actually served as manifest.json. `signed` holds the release as a JSON
 * string, and the signature covers its exact UTF-8 bytes. Clients verify first
 * and parse second, so no canonical JSON encoding is needed.
 */
export interface SignedManifest {
  readonly signed: string;
  readonly signature: string;
}

export class ManifestError extends Error {
  override name = "ManifestError";
}

export function createSignedManifest(release: Release, privateKey: KeyObject): SignedManifest {
  // Validate on the way out too, so the release tool can never publish a
  // manifest that clients would reject as malformed.
  const signed = JSON.stringify(validateRelease(release));
  return { signed, signature: signBytes(Buffer.from(signed, "utf8"), privateKey) };
}

/**
 * Verifies a manifest's signature and returns the release it describes.
 * Throws ManifestError if the manifest is malformed or the signature is invalid.
 *
 * A valid signature only proves who published the release. Whether this client
 * should install it is decided separately by `evaluateRelease`.
 */
export function readSignedManifest(document: unknown, publicKey: KeyObject): Release {
  if (!isRecord(document) || typeof document.signed !== "string" || typeof document.signature !== "string") {
    throw new ManifestError("manifest must be an object with string fields 'signed' and 'signature'");
  }
  if (!verifyBytes(Buffer.from(document.signed, "utf8"), document.signature, publicKey)) {
    throw new ManifestError("manifest signature is invalid");
  }

  let release: unknown;
  try {
    release = JSON.parse(document.signed);
  } catch {
    // Correctly signed but not JSON: a bug in the release tool, not an attack.
    throw new ManifestError("signed manifest content is not valid JSON");
  }
  return validateRelease(release);
}

export interface InstallContext {
  readonly installedVersion: string;
  readonly launcherVersion: string;
  readonly channel: string;
  /** Versions this client has rolled back from (ADR-0006). */
  readonly badVersions: ReadonlySet<string>;
  /** Random per-install ID; picks this client's rollout bucket. */
  readonly clientId: string;
  /** Never install anything newer than this. Absent means no pin. */
  readonly pinnedVersion?: string;
  /** This machine's platform and CPU, e.g. "linux-x64". */
  readonly platformKey: string;
  readonly now: Date;
}

export type RejectionReason =
  | "expired"
  | "wrong-channel"
  | "not-in-rollout"
  | "not-newer"
  | "known-bad"
  | "pinned"
  | "launcher-too-old"
  | "no-artifact-for-platform";

export type Decision =
  | { readonly accepted: true; readonly mandatory: boolean }
  | { readonly accepted: false; readonly reason: RejectionReason; readonly detail: string };

/** Decides whether a verified release should be installed on this client. */
export function evaluateRelease(release: Release, context: InstallContext): Decision {
  // Freshness: stops an attacker freezing clients on an old release by
  // replaying a stale (but validly signed) manifest forever.
  if (Date.parse(release.expiresAt) <= context.now.getTime()) {
    return reject("expired", `manifest expired at ${release.expiresAt}`);
  }
  if (release.channel !== context.channel) {
    return reject("wrong-channel", `release is for channel "${release.channel}", client is on "${context.channel}"`);
  }
  // Staged rollout: the same client always lands in the same bucket for a
  // given version, so raising the percentage only ever adds clients.
  if (release.rolloutPercent !== undefined && bucketFor(context.clientId, release.version) >= release.rolloutPercent) {
    return reject("not-in-rollout", `client bucket is outside the ${release.rolloutPercent}% rollout of ${release.version}`);
  }
  // Anti-rollback: only strictly newer versions, so an old signed manifest
  // can't be used to push clients back onto a vulnerable version.
  if (compareVersions(release.version, context.installedVersion) <= 0) {
    return reject("not-newer", `release ${release.version} is not newer than installed ${context.installedVersion}`);
  }
  if (context.badVersions.has(release.version)) {
    return reject("known-bad", `release ${release.version} previously failed its health check here`);
  }
  // A pin only holds a client back. It never forces a downgrade, because
  // not-newer above already refuses anything at or below the installed version.
  // Mandatory means this client is below the floor the publisher set. Holds
  // like a pin do not apply, but expiry, signature, newer-only and known-bad
  // above still do.
  const mandatory = release.minVersion !== undefined && compareVersions(context.installedVersion, release.minVersion) < 0;
  if (!mandatory && context.pinnedVersion !== undefined && compareVersions(release.version, context.pinnedVersion) > 0) {
    return reject("pinned", `release ${release.version} is newer than the pinned version ${context.pinnedVersion}`);
  }
  if (compareVersions(context.launcherVersion, release.minLauncherVersion) < 0) {
    return reject(
      "launcher-too-old",
      `release ${release.version} needs launcher ${release.minLauncherVersion}, this is ${context.launcherVersion}; manual update required`,
    );
  }
  if (release.artifacts !== undefined && release.artifacts[context.platformKey] === undefined) {
    return reject("no-artifact-for-platform", `release ${release.version} has no build for ${context.platformKey}`);
  }
  return { accepted: true, mandatory };
}

function reject(reason: RejectionReason, detail: string): Decision {
  return { accepted: false, reason, detail };
}

/** A stable number from 0 to 99 for this client and version: the first 4 bytes of a SHA-256, modulo 100. */
export function bucketFor(clientId: string, version: string): number {
  const digest = createHash("sha256").update(`${clientId}:${version}`).digest();
  return digest.readUInt32BE(0) % 100;
}

// --- Validation -------------------------------------------------------------
//
// Hand-written rather than schema-library based, to keep zero runtime
// dependencies (ADR-0001). Unknown fields are ignored, so a future manifest can
// add fields (e.g. a rollout percentage) without breaking older clients.

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function validateRelease(value: unknown): Release {
  if (!isRecord(value)) {
    throw new ManifestError("release must be an object");
  }
  const artifact = value.artifact;
  if (!isRecord(artifact)) {
    throw new ManifestError("release.artifact must be an object");
  }

  const rolloutPercent = value.rolloutPercent;
  if (rolloutPercent !== undefined && (typeof rolloutPercent !== "number" || !Number.isInteger(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100)) {
    throw new ManifestError("release.rolloutPercent must be an integer from 0 to 100");
  }
  const minVersion = value.minVersion === undefined ? undefined : requireVersion(value, "minVersion");

  const artifacts = readArtifacts(value.artifacts);
  const launchers = readLaunchers(value.launchers);
  const release: Release = {
    version: requireVersion(value, "version"),
    channel: requireNonEmptyString(value, "channel"),
    publishedAt: requireTimestamp(value, "publishedAt"),
    expiresAt: requireTimestamp(value, "expiresAt"),
    minLauncherVersion: requireVersion(value, "minLauncherVersion"),
    artifact: {
      url: requireNonEmptyString(artifact, "url", "artifact.url"),
      size: requireSize(artifact),
      sha256: requireSha256(artifact),
    },
    // Unknown fields are dropped, so a field only survives if it is copied here.
    ...(rolloutPercent === undefined ? {} : { rolloutPercent }),
    ...(minVersion === undefined ? {} : { minVersion }),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(launchers === undefined ? {} : { launchers }),
  };
  if (minVersion !== undefined && compareVersions(minVersion, release.version) > 0) {
    throw new ManifestError("release.minVersion must not be newer than release.version");
  }

  if (Date.parse(release.expiresAt) <= Date.parse(release.publishedAt)) {
    throw new ManifestError("release.expiresAt must be after release.publishedAt");
  }
  return release;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Each entry is validated exactly like `artifact`: size, hash and a URL, nothing else. */
function readArtifacts(value: unknown): Record<string, Artifact> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ManifestError("release.artifacts must be an object");
  }
  const result: Record<string, Artifact> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-z0-9]+-[a-z0-9]+$/.test(key) || !isRecord(entry)) {
      throw new ManifestError(`release.artifacts["${key}"] must be an object under a key like "linux-x64"`);
    }
    result[key] = { url: requireNonEmptyString(entry, "url", `artifacts.${key}.url`), size: requireSize(entry), sha256: requireSha256(entry) };
  }
  return result;
}

/** Like `artifacts`, plus the launcher version each file is. */
function readLaunchers(value: unknown): Record<string, LauncherBuild> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ManifestError("release.launchers must be an object");
  }
  const result: Record<string, LauncherBuild> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-z0-9]+-[a-z0-9]+$/.test(key) || !isRecord(entry)) {
      throw new ManifestError(`release.launchers["${key}"] must be an object under a key like "linux-x64"`);
    }
    result[key] = {
      version: requireVersion(entry, "version"),
      url: requireNonEmptyString(entry, "url", `launchers.${key}.url`),
      size: requireSize(entry),
      sha256: requireSha256(entry),
    };
  }
  return result;
}

/**
 * The launcher build this machine should move to, or null. Only strictly newer
 * versions count, so a manifest can never push a launcher backwards.
 */
export function launcherUpdateFor(release: Release, platformKey: string, runningLauncherVersion: string): LauncherBuild | null {
  const build = release.launchers?.[platformKey];
  return build !== undefined && compareVersions(build.version, runningLauncherVersion) > 0 ? build : null;
}

function requireNonEmptyString(record: Record<string, unknown>, key: string, label = key): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ManifestError(`release.${label} must be a non-empty string`);
  }
  return value;
}

function requireVersion(record: Record<string, unknown>, key: string): string {
  const value = requireNonEmptyString(record, key);
  if (!isValidVersion(value)) {
    throw new ManifestError(`release.${key} must be a MAJOR.MINOR.PATCH version, got "${value}"`);
  }
  return value;
}

function requireTimestamp(record: Record<string, unknown>, key: string): string {
  const value = requireNonEmptyString(record, key);
  if (!UTC_TIMESTAMP_PATTERN.test(value) || Number.isNaN(Date.parse(value))) {
    throw new ManifestError(`release.${key} must be an ISO 8601 UTC timestamp, got "${value}"`);
  }
  return value;
}

function requireSize(artifact: Record<string, unknown>): number {
  const value = artifact.size;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ManifestError("release.artifact.size must be a positive integer");
  }
  return value;
}

function requireSha256(artifact: Record<string, unknown>): string {
  const value = requireNonEmptyString(artifact, "sha256", "artifact.sha256");
  if (!SHA256_PATTERN.test(value)) {
    throw new ManifestError("release.artifact.sha256 must be 64 lowercase hex characters");
  }
  return value;
}

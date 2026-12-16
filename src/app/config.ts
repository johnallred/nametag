// Runtime settings (DESIGN.md#configuration). Each setting comes from the first
// valid source in this order:
//
//   1. environment variable   (tests, the demo, one-off debugging)
//   2. config.json in the data directory   (operators)
//   3. the value baked into the bundle at build time, or a default
//
// An invalid value is logged and skipped rather than fatal: a typo in a config
// file must not stop the program, or its ability to update, from working.
//
// The signing public key is deliberately *not* configurable. It's the trust
// anchor, so it only ever comes from the signed bundle itself.

import { readFile } from "node:fs/promises";
import type { Logger } from "../shared/log.ts";
import { isValidVersion } from "../shared/semver.ts";
import { isAllowedUpdateUrl } from "../shared/url-policy.ts";

export interface AppConfig {
  /** Undefined means updates are disabled (e.g. a development build). */
  readonly manifestUrl: string | undefined;
  /** Which release channel to follow, e.g. "stable" or "beta". */
  readonly channel: string;
  /** Hold this client at or below this version. Undefined means no pin. */
  readonly pinnedVersion: string | undefined;
  readonly pollIntervalMs: number;
  /** Delay before the first update check, so startup and probation settle first. */
  readonly firstCheckDelayMs: number;
  /** First retry delay after a failed check; doubles per failure up to the poll interval. */
  readonly retryBaseMs: number;
  /** The longest a staged update may wait for the app to go idle. */
  readonly maxDeferMs: number;
  readonly tickIntervalMs: number;
}

export interface ConfigSources {
  readonly configFile: string;
  readonly env: NodeJS.ProcessEnv;
  readonly builtInManifestUrl: string | undefined;
  readonly log: Logger;
}

const DEFAULT_POLL_INTERVAL_SECONDS = 60 * 60;
const DEFAULT_FIRST_CHECK_DELAY_SECONDS = 10;
const DEFAULT_RETRY_BASE_SECONDS = 60;
const DEFAULT_MAX_DEFER_SECONDS = 15 * 60;
const DEFAULT_TICK_INTERVAL_MS = 5000;

export async function loadConfig({ configFile, env, builtInManifestUrl, log }: ConfigSources): Promise<AppConfig> {
  const file = await readConfigFile(configFile, log);
  const pick = <T>(name: string, candidates: ReadonlyArray<readonly [string, unknown]>, parse: (value: unknown) => T | undefined, fallback: T): T => {
    for (const [source, value] of candidates) {
      if (value === undefined || value === "") {
        continue;
      }
      const parsed = parse(value);
      if (parsed !== undefined) {
        return parsed;
      }
      log.warn("ignoring invalid setting", { setting: name, source, value });
    }
    return fallback;
  };

  return {
    manifestUrl: pick(
      "manifestUrl",
      [
        ["env NAMETAG_MANIFEST_URL", env.NAMETAG_MANIFEST_URL],
        ["config.json", file.manifestUrl],
        ["built in", builtInManifestUrl],
      ],
      parseUpdateUrl,
      undefined,
    ),
    channel: pick(
      "channel",
      [
        ["env NAMETAG_CHANNEL", env.NAMETAG_CHANNEL],
        ["config.json", file.channel],
      ],
      parseChannel,
      "stable",
    ),
    pinnedVersion: pick(
      "pinnedVersion",
      [
        ["env NAMETAG_PINNED_VERSION", env.NAMETAG_PINNED_VERSION],
        ["config.json", file.pinnedVersion],
      ],
      (value) => (typeof value === "string" && isValidVersion(value) ? value : undefined),
      undefined,
    ),
    pollIntervalMs:
      1000 *
      pick(
        "pollIntervalSeconds",
        [
          ["env NAMETAG_POLL_INTERVAL_SECONDS", env.NAMETAG_POLL_INTERVAL_SECONDS],
          ["config.json", file.pollIntervalSeconds],
        ],
        parsePositiveNumber,
        DEFAULT_POLL_INTERVAL_SECONDS,
      ),
    firstCheckDelayMs:
      1000 *
      pick(
        "firstCheckDelaySeconds",
        [
          ["env NAMETAG_FIRST_CHECK_DELAY_SECONDS", env.NAMETAG_FIRST_CHECK_DELAY_SECONDS],
          ["config.json", file.firstCheckDelaySeconds],
        ],
        parseNonNegativeNumber,
        DEFAULT_FIRST_CHECK_DELAY_SECONDS,
      ),
    retryBaseMs:
      1000 *
      pick(
        "retryBaseSeconds",
        [
          ["env NAMETAG_RETRY_BASE_SECONDS", env.NAMETAG_RETRY_BASE_SECONDS],
          ["config.json", file.retryBaseSeconds],
        ],
        parsePositiveNumber,
        DEFAULT_RETRY_BASE_SECONDS,
      ),
    maxDeferMs:
      1000 *
      pick(
        "maxDeferSeconds",
        [
          ["env NAMETAG_MAX_DEFER_SECONDS", env.NAMETAG_MAX_DEFER_SECONDS],
          ["config.json", file.maxDeferSeconds],
        ],
        parsePositiveNumber,
        DEFAULT_MAX_DEFER_SECONDS,
      ),
    tickIntervalMs: pick(
      "tickIntervalMs",
      [
        ["env NAMETAG_TICK_INTERVAL_MS", env.NAMETAG_TICK_INTERVAL_MS],
        ["config.json", file.tickIntervalMs],
      ],
      parsePositiveNumber,
      DEFAULT_TICK_INTERVAL_MS,
    ),
  };
}

async function readConfigFile(configFile: string, log: Logger): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(configFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("could not read config file; using defaults", { configFile, error });
    }
    return {};
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Reported below.
  }
  log.warn("config file is not a JSON object; using defaults", { configFile });
  return {};
}

/** Same alphabet the release tool allows, so a typo is ignored instead of building a bad URL. */
function parseChannel(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9-]+$/.test(value) ? value : undefined;
}

function parseUpdateUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) {
    return undefined;
  }
  const url = new URL(value);
  return isAllowedUpdateUrl(url) ? url.href : undefined;
}

// Environment variables arrive as strings, config.json values as numbers.
function parsePositiveNumber(value: unknown): number | undefined {
  const number = parseNonNegativeNumber(value);
  return number !== undefined && number > 0 ? number : undefined;
}

function parseNonNegativeNumber(value: unknown): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number >= 0 ? number : undefined;
}

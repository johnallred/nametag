// Launcher self-update, the launcher's half (ADR-0007).
//
// The app downloads and verifies a new launcher executable and drops it in
// launcher-staged/. This module decides whether the launcher should trust that
// claim, swaps the files, and relaunches. It never downloads anything and
// never reads a manifest: like the rest of the launcher it stays small.
//
// Replacing a running executable: POSIX lets you rename over it. Windows lets
// you rename it aside but not delete or overwrite it. Doing the same two
// renames everywhere keeps one code path:
//
//   target      → target.old     (the running file, parked)
//   target.new  → target         (the new launcher, in place)
//
// target.new is a copy made beside the target, not the staged file itself,
// because the data folder and the install folder can be on different volumes
// and a rename cannot cross them.

import { spawn } from "node:child_process";
import { chmod, copyFile, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../shared/fs.ts";
import { stagedLauncherName, versionOfStagedLauncher } from "../shared/launcher-files.ts";
import type { Logger } from "../shared/log.ts";
import type { DataLayout } from "../shared/paths.ts";
import { compareVersions, isValidVersion } from "../shared/semver.ts";

export type SwapOutcome = { readonly swapped: true } | { readonly swapped: false; readonly problem: string };

/**
 * The app can be replaced by an update, so from here it is untrusted: check
 * its claim before touching any file. Returns the problem, or null if fine.
 */
export function checkClaim(version: unknown, running: string, alreadyTried: readonly string[]): string | null {
  if (typeof version !== "string" || !isValidVersion(version)) {
    return "not a valid version";
  }
  if (compareVersions(version, running) <= 0) {
    return `not newer than the running launcher ${running}`;
  }
  if (alreadyTried.includes(version)) {
    return "already tried here; not trying again";
  }
  return null;
}

/**
 * Validates a `launcher-staged` claim and swaps the staged file in for `target`.
 * On any failure the original launcher is left exactly as it was.
 */
export async function swapInStagedLauncher(args: {
  readonly layout: DataLayout;
  readonly log: Logger;
  readonly version: unknown;
  readonly runningVersion: string;
  /** The launcher executable to replace. */
  readonly target: string;
  readonly platformKey?: string;
}): Promise<SwapOutcome> {
  const { layout, log, version, runningVersion, target } = args;
  const platformKey = args.platformKey ?? `${process.platform}-${process.arch}`;
  const tried = await readTried(layout);
  const problem = checkClaim(version, runningVersion, tried);
  if (problem !== null) {
    return { swapped: false, problem };
  }
  const claimed = version as string;
  const staged = path.join(layout.launcherStaging, stagedLauncherName(claimed, platformKey));
  if (!(await stat(staged).then((info) => info.isFile(), () => false))) {
    return { swapped: false, problem: "no staged file for that version" };
  }

  // Record the attempt first. If the new launcher is mislabeled and reports an
  // older version than it claims, the app would stage it again forever.
  await writeFileAtomic(layout.launcherUpdates, `${JSON.stringify({ tried: [...tried, claimed] })}\n`);

  const fresh = `${target}.new`;
  const parked = `${target}.old`;
  try {
    await copyFile(staged, fresh);
    if (process.platform !== "win32") {
      await chmod(fresh, 0o755);
    }
    await rm(parked, { force: true });
    await rename(target, parked);
  } catch (error) {
    await rm(fresh, { force: true });
    return { swapped: false, problem: `could not prepare the swap: ${(error as Error).message}` };
  }
  try {
    await rename(fresh, target);
  } catch (error) {
    // Undo: put the original back so there is never a moment without a launcher.
    await rename(parked, target).catch((undoError: unknown) => log.error("could not restore the launcher", { error: undoError }));
    await rm(fresh, { force: true });
    return { swapped: false, problem: `could not move the new launcher into place: ${(error as Error).message}` };
  }
  await rm(staged, { force: true });
  return { swapped: true };
}

/** Starts `target` as a new, independent process. Call after releasing the lock. */
export function relaunch(target: string, args: readonly string[] = []): void {
  const child = spawn(target, [...args], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
}

/** At startup: remove the file parked by the last swap, and staged launchers that are no longer needed. */
export async function tidyAfterSelfUpdate(layout: DataLayout, target: string | null, runningVersion: string, log: Logger): Promise<void> {
  if (target !== null && (await stat(`${target}.old`).then(() => true, () => false))) {
    await rm(`${target}.old`, { force: true });
    log.info("removed the previous launcher", { path: `${target}.old` });
  }
  const names = await readdir(layout.launcherStaging).catch(() => [] as string[]);
  for (const name of names) {
    const version = versionOfStagedLauncher(name);
    // Partial downloads and anything at or below the running version are dead weight.
    if (version === null || compareVersions(version, runningVersion) <= 0) {
      await rm(path.join(layout.launcherStaging, name), { force: true });
    }
  }
}

async function readTried(layout: DataLayout): Promise<string[]> {
  try {
    const value: unknown = JSON.parse(await readFile(layout.launcherUpdates, "utf8"));
    const tried = (value as { tried?: unknown } | null)?.tried;
    return Array.isArray(tried) ? tried.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

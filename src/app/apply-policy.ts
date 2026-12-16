import { access } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DataLayout } from "../shared/paths.ts";

/**
 * Whether now is a good moment to restart into a new version. A stand-in for a
 * real busy check: here the app is busy while a file named `busy` exists in
 * the data directory.
 */
export async function isSafeToRestart(layout: DataLayout): Promise<boolean> {
  return access(path.join(layout.root, "busy")).then(
    () => false,
    () => true,
  );
}

export interface WaitOptions {
  readonly isSafe: () => Promise<boolean>;
  readonly maxDeferMs: number;
  readonly signal: AbortSignal;
  /** Called once, the first time the app turns out to be busy. */
  readonly onDeferred?: () => void;
  readonly pollMs?: number;
  readonly now?: () => number;
}

/**
 * Resolves true when it is time to tell the launcher: the app is idle, or
 * `maxDeferMs` has passed. Resolves false if `signal` aborts first (shutdown),
 * since the staged version is picked up on the next start anyway.
 */
export async function waitUntilSafe({ isSafe, maxDeferMs, signal, onDeferred, pollMs = 2000, now = Date.now }: WaitOptions): Promise<boolean> {
  const deadline = now() + maxDeferMs;
  let announced = false;
  while (!signal.aborted && !(await isSafe()) && now() < deadline) {
    if (!announced) {
      onDeferred?.();
      announced = true;
    }
    await sleep(pollMs, undefined, { signal }).catch(() => {});
  }
  return !signal.aborted;
}

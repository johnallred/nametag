import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { isSafeToRestart, waitUntilSafe } from "../../src/app/apply-policy.ts";
import { dataLayout } from "../../src/shared/paths.ts";
import { makeTempDir } from "../helpers.ts";

describe("isSafeToRestart", () => {
  it("is false while a busy file exists and true otherwise", async () => {
    const layout = dataLayout(await makeTempDir());
    assert.equal(await isSafeToRestart(layout), true);
    await writeFile(path.join(layout.root, "busy"), "");
    assert.equal(await isSafeToRestart(layout), false);
  });
});

describe("waitUntilSafe", () => {
  const controller = () => new AbortController();

  it("sends once the app goes from busy to idle, announcing the deferral once", async () => {
    const answers = [false, false, true];
    let deferred = 0;
    const send = await waitUntilSafe({
      isSafe: async () => answers.shift() ?? true,
      maxDeferMs: 60_000,
      signal: controller().signal,
      onDeferred: () => (deferred += 1),
      pollMs: 1,
    });
    assert.equal(send, true);
    assert.equal(deferred, 1);
  });

  it("sends anyway once the deadline passes", async () => {
    let clock = 0;
    const send = await waitUntilSafe({
      isSafe: async () => false,
      maxDeferMs: 100,
      signal: controller().signal,
      pollMs: 1,
      now: () => (clock += 40),
    });
    assert.equal(send, true);
  });

  it("sends nothing when shutdown starts mid-wait", async () => {
    const abort = controller();
    setTimeout(() => abort.abort(), 20);
    const send = await waitUntilSafe({ isSafe: async () => false, maxDeferMs: 60_000, signal: abort.signal, pollMs: 5 });
    assert.equal(send, false);
  });

  it("sends immediately when the app is already idle", async () => {
    let deferred = 0;
    const send = await waitUntilSafe({ isSafe: async () => true, maxDeferMs: 60_000, signal: controller().signal, onDeferred: () => (deferred += 1) });
    assert.equal(send, true);
    assert.equal(deferred, 0);
  });
});

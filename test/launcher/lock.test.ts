import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { acquireLock } from "../../src/launcher/lock.ts";
import { makeTempDir } from "../helpers.ts";

describe("acquireLock", () => {
  it("is exclusive until released", async () => {
    const file = path.join(await makeTempDir(), "nametag.lock");
    const lock = await acquireLock(file);
    assert.equal(lock.held, true);
    if (!lock.held) throw new Error("unreachable");
    assert.equal((await readFile(file, "utf8")).trim(), String(process.pid));
    const second = await acquireLock(file);
    assert.deepEqual(second, { held: false, holderPid: process.pid }, "a second holder is refused and told who holds it");

    lock.release();
    const again = await acquireLock(file);
    assert.equal(again.held, true, "free again after release");
    if (again.held) again.release();
  });

  it("takes over a lock left by a process that no longer exists", async () => {
    const file = path.join(await makeTempDir(), "nametag.lock");
    // A real PID that has certainly exited.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(file, `${deadPid}\n`);

    const lock = await acquireLock(file);
    assert.equal(lock.held, true);
    if (!lock.held) throw new Error("unreachable");
    lock.release();
  });

  it("takes over a lock file with garbage in it", async () => {
    const file = path.join(await makeTempDir(), "nametag.lock");
    await writeFile(file, "not a pid");
    const lock = await acquireLock(file);
    assert.equal(lock.held, true);
    if (!lock.held) throw new Error("unreachable");
    lock.release();
  });

  it("release() leaves a lock alone that someone else now holds", async () => {
    const file = path.join(await makeTempDir(), "nametag.lock");
    const lock = await acquireLock(file);
    assert.equal(lock.held, true);
    if (!lock.held) throw new Error("unreachable");
    await writeFile(file, "1\n"); // As if another launcher took over.
    lock.release();
    assert.equal(await readFile(file, "utf8"), "1\n");
  });
});

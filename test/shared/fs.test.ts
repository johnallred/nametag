import assert from "node:assert/strict";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { assertWritable, replaceRunningFile, writeFileAtomic } from "../../src/shared/fs.ts";
import { makeTempDir } from "../helpers.ts";

describe("writeFileAtomic", () => {
  it("creates a file and replaces it, leaving no temp files behind", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "current");

    await writeFileAtomic(target, "1.0.0");
    await writeFileAtomic(target, "1.1.0");

    assert.equal(await readFile(target, "utf8"), "1.1.0");
    assert.deepEqual(await readdir(dir), ["current"]);
  });

  it("cleans up its temp file and rethrows when the write fails", async () => {
    const dir = await makeTempDir();
    // The target's directory doesn't exist, so the temp write itself fails.
    await assert.rejects(writeFileAtomic(path.join(dir, "missing", "file"), "x"), { code: "ENOENT" });
    assert.deepEqual(await readdir(dir), []);
  });

  it("applies the requested mode to a new file", { skip: process.platform === "win32" && "POSIX modes" }, async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "secret");
    await writeFileAtomic(target, "x", { mode: 0o600 });
    assert.equal((await stat(target)).mode & 0o777, 0o600);
  });
});

describe("replaceRunningFile", () => {
  it("replaces the target and keeps the old content in .old", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "app");
    const replacement = path.join(dir, "app.new");
    await writeFile(target, "old");
    await writeFile(replacement, "new");

    await replaceRunningFile(target, replacement);

    assert.equal(await readFile(target, "utf8"), "new");
    assert.equal(await readFile(`${target}.old`, "utf8"), "old");
  });

  it("restores the target when the replacement cannot be moved into place", async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, "app");
    await writeFile(target, "old");

    await assert.rejects(replaceRunningFile(target, path.join(dir, "missing")), /ENOENT/);

    assert.equal(await readFile(target, "utf8"), "old");
  });
});

describe("assertWritable", () => {
  it("creates the folder, leaves nothing behind, and resolves", async () => {
    const dir = path.join(await makeTempDir(), "nested", "data");
    await assertWritable(dir);
    assert.deepEqual(await readdir(dir), []);
  });

  it("throws when the path cannot be used as a folder", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "not-a-folder");
    await writeFile(file, "");
    await assert.rejects(assertWritable(file), /EEXIST|ENOTDIR/);
  });
});

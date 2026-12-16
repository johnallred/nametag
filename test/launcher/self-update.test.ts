import assert from "node:assert/strict";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { checkClaim, swapInStagedLauncher, tidyAfterSelfUpdate } from "../../src/launcher/self-update.ts";
import { stagedLauncherName, versionOfStagedLauncher } from "../../src/shared/launcher-files.ts";
import { createLogger } from "../../src/shared/log.ts";
import { dataLayout } from "../../src/shared/paths.ts";
import { makeTempDir } from "../helpers.ts";

const silent = createLogger({ component: "test", sinks: [] });
const exists = (file: string) => stat(file).then(() => true, () => false);

async function setup() {
  const dir = await makeTempDir();
  const layout = dataLayout(path.join(dir, "data"));
  await mkdir(layout.launcherStaging, { recursive: true });
  const installDir = path.join(dir, "install");
  await mkdir(installDir, { recursive: true });
  const target = path.join(installDir, "nametag");
  await writeFile(target, "old launcher");
  const stage = (version: string, content = "new launcher") =>
    writeFile(path.join(layout.launcherStaging, stagedLauncherName(version, "linux-x64")), content);
  const swap = (version: unknown, runningVersion = "1.1.0") =>
    swapInStagedLauncher({ layout, log: silent, version, runningVersion, target, platformKey: "linux-x64" });
  return { layout, target, stage, swap };
}

describe("checkClaim", () => {
  it("accepts a valid, strictly newer version", () => {
    assert.equal(checkClaim("1.2.0", "1.1.0", []), null);
  });

  for (const [label, value] of [
    ["a path", "../../etc/passwd"],
    ["a two-part version", "1.2"],
    ["an empty string", ""],
    ["a number", 120],
    ["undefined", undefined],
  ] as const) {
    it(`rejects ${label} before any file is touched`, () => {
      assert.match(checkClaim(value, "1.1.0", []) ?? "", /not a valid version/);
    });
  }

  it("rejects the running version and anything older (no downgrades, no loops)", () => {
    assert.match(checkClaim("1.1.0", "1.1.0", []) ?? "", /not newer/);
    assert.match(checkClaim("1.0.0", "1.1.0", []) ?? "", /not newer/);
  });

  it("rejects a version already tried", () => {
    assert.match(checkClaim("1.2.0", "1.1.0", ["1.2.0"]) ?? "", /already tried/);
  });
});

describe("staged launcher file names", () => {
  it("adds .exe on Windows only, and reads the version back", () => {
    assert.equal(stagedLauncherName("1.2.0", "linux-x64"), "launcher-1.2.0");
    assert.equal(stagedLauncherName("1.2.0", "win32-x64"), "launcher-1.2.0.exe");
    assert.equal(versionOfStagedLauncher("launcher-1.2.0"), "1.2.0");
    assert.equal(versionOfStagedLauncher("launcher-1.2.0.exe"), "1.2.0");
    assert.equal(versionOfStagedLauncher("launcher-1.2.0.partial"), null);
    assert.equal(versionOfStagedLauncher("something-else"), null);
  });
});

describe("swapInStagedLauncher", () => {
  it("puts the new launcher in place, parks the old one and consumes the staged file", async () => {
    const { layout, target, stage, swap } = await setup();
    await stage("1.2.0");
    const outcome = await swap("1.2.0");

    assert.deepEqual(outcome, { swapped: true });
    assert.equal(await readFile(target, "utf8"), "new launcher");
    assert.equal(await readFile(`${target}.old`, "utf8"), "old launcher");
    assert.equal(await exists(path.join(layout.launcherStaging, "launcher-1.2.0")), false);
    assert.equal(await exists(`${target}.new`), false);
  });

  it("makes the new launcher executable", async function (t) {
    if (process.platform === "win32") {
      t.skip("no execute bit on Windows");
      return;
    }
    const { target, stage, swap } = await setup();
    await stage("1.2.0");
    await swap("1.2.0");
    assert.ok(((await stat(target)).mode & 0o111) !== 0);
  });

  it("replaces a leftover .old from an earlier swap", async () => {
    const { target, stage, swap } = await setup();
    await writeFile(`${target}.old`, "from long ago");
    await stage("1.2.0");
    await swap("1.2.0");
    assert.equal(await readFile(`${target}.old`, "utf8"), "old launcher");
  });

  it("refuses a claim with no file behind it and changes nothing", async () => {
    const { target, swap } = await setup();
    const outcome = await swap("1.2.0");
    assert.equal(outcome.swapped, false);
    assert.equal(await readFile(target, "utf8"), "old launcher");
  });

  it("refuses an invalid or older claim without touching anything", async () => {
    const { target, stage, swap } = await setup();
    await stage("1.2.0");
    assert.equal((await swap("../../etc/passwd")).swapped, false);
    assert.equal((await swap("1.0.0")).swapped, false);
    assert.equal(await readFile(target, "utf8"), "old launcher");
  });

  it("will not try the same version twice, so a mislabeled launcher cannot loop", async () => {
    const { target, stage, swap } = await setup();
    await stage("1.2.0");
    assert.equal((await swap("1.2.0")).swapped, true);
    await stage("1.2.0", "another copy");
    const again = await swap("1.2.0", "1.1.0"); // still reports 1.1.0, as a mislabeled build would
    assert.equal(again.swapped, false);
    assert.equal(await readFile(target, "utf8"), "new launcher");
  });

  it("leaves the original alone and cleans up when the target cannot be moved", async () => {
    const { layout, target, stage, swap } = await setup();
    await stage("1.2.0");
    const missing = path.join(path.dirname(target), "not-there");
    const outcome = await swapInStagedLauncher({
      layout,
      log: silent,
      version: "1.2.0",
      runningVersion: "1.1.0",
      target: missing,
      platformKey: "linux-x64",
    });
    assert.equal(outcome.swapped, false);
    assert.equal(await exists(`${missing}.new`), false);
    assert.equal(await readFile(target, "utf8"), "old launcher");
    await swap("1.0.0"); // unrelated: just proves the helper still works after a failure
  });
});

describe("tidyAfterSelfUpdate", () => {
  it("removes the parked launcher and staged files at or below the running version", async () => {
    const { layout, target, stage } = await setup();
    await writeFile(`${target}.old`, "parked");
    await stage("1.1.0");
    await stage("1.0.0");
    await stage("1.3.0");
    await writeFile(path.join(layout.launcherStaging, "launcher-1.4.0.partial"), "half");

    await tidyAfterSelfUpdate(layout, target, "1.1.0", silent);

    assert.equal(await exists(`${target}.old`), false);
    assert.equal(await exists(path.join(layout.launcherStaging, "launcher-1.1.0")), false);
    assert.equal(await exists(path.join(layout.launcherStaging, "launcher-1.0.0")), false);
    assert.equal(await exists(path.join(layout.launcherStaging, "launcher-1.4.0.partial")), false);
    assert.equal(await exists(path.join(layout.launcherStaging, "launcher-1.3.0")), true);
  });

  it("does nothing when there is no staging folder or no target (plain node)", async () => {
    const layout = dataLayout(await makeTempDir());
    await tidyAfterSelfUpdate(layout, null, "1.1.0", silent);
    await chmod(layout.root, 0o755);
  });
});

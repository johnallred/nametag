import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { keygen, MANIFEST_FILE, manifestFileFor, publish, refresh, verify } from "../../src/release/commands.ts";
import { readSignedManifest } from "../../src/shared/manifest.ts";
import { decodePublicKey, generateSigningKeyPair } from "../../src/shared/signing.ts";
import { makeTempDir } from "../helpers.ts";

const now = new Date("2026-11-18T12:00:00.123Z");

async function setup() {
  const dir = await makeTempDir();
  const keys = generateSigningKeyPair();
  const root = path.join(dir, "releases");
  const artifactPath = path.join(dir, "app.cjs");
  await writeFile(artifactPath, "console.log('hello');");
  const readManifest = async () =>
    readSignedManifest(JSON.parse(await readFile(path.join(root, MANIFEST_FILE), "utf8")), decodePublicKey(keys.publicKey));
  return { dir, keys, root, artifactPath, readManifest };
}

/** Puts an artifact in place directly, as an interrupted earlier publish would have. */
async function plantArtifact(root: string, version: string, content: string): Promise<void> {
  await mkdir(path.join(root, "artifacts", version), { recursive: true });
  await writeFile(path.join(root, "artifacts", version, "app.cjs"), content);
}

describe("keygen", () => {
  it("writes a usable key pair, with the private key readable only by its owner", async () => {
    const dir = await makeTempDir();
    const result = await keygen(dir);

    assert.equal((await readFile(result.publicKeyPath, "utf8")).trim(), result.publicKey);
    assert.doesNotThrow(() => decodePublicKey(result.publicKey));
    if (process.platform !== "win32") {
      assert.equal((await stat(result.privateKeyPath)).mode & 0o777, 0o600);
    }
  });

  it("refuses to overwrite an existing key", async () => {
    const dir = await makeTempDir();
    await keygen(dir);
    await assert.rejects(keygen(dir), { code: "EEXIST" });
  });
});

describe("flat layout (GitHub release assets)", () => {
  it("puts the artifact next to the manifest, named by version, with a relative url", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, layout: "flat", now });

    const release = await readManifest();
    assert.equal(release.artifact.url, "app-1.0.0.cjs");
    assert.equal(await readFile(path.join(root, "app-1.0.0.cjs"), "utf8"), "console.log('hello');");
    await assert.rejects(stat(path.join(root, "artifacts")), { code: "ENOENT" });
  });

  it("can be refreshed from just the manifest and artifact files, as the scheduled job does", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, layout: "flat", now });

    const later = new Date("2026-12-10T12:00:00Z");
    await refresh({ root, privateKey: keys.privateKey, now: later });
    const release = await readManifest();
    assert.equal(release.version, "1.0.0");
    assert.equal(release.artifact.url, "app-1.0.0.cjs");
    assert.equal(release.expiresAt, "2027-01-09T12:00:00Z");
  });
});

describe("publish", () => {
  it("writes the artifact and a signed manifest that verifies against the public key", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    const returned = await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });

    const release = await readManifest();
    assert.deepEqual(release, returned);
    assert.deepEqual(release, {
      version: "1.0.0",
      channel: "stable",
      publishedAt: "2026-11-18T12:00:00Z",
      expiresAt: "2026-12-18T12:00:00Z",
      minLauncherVersion: "1.0.0",
      artifact: {
        url: "artifacts/1.0.0/app.cjs",
        size: "console.log('hello');".length,
        sha256: createHash("sha256").update("console.log('hello');").digest("hex"),
      },
    });
    assert.equal(await readFile(path.join(root, release.artifact.url), "utf8"), "console.log('hello');");
  });

  it("replaces the manifest when a newer version is published", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    await writeFile(artifactPath, "console.log('v2');");
    await publish({ artifactPath, version: "1.1.0", privateKey: keys.privateKey, root, now });

    assert.equal((await readManifest()).version, "1.1.0");
    // The old artifact stays: clients mid-download, and CDN caches, may still want it.
    assert.equal(await readFile(path.join(root, "artifacts/1.0.0/app.cjs"), "utf8"), "console.log('hello');");
  });

  for (const version of ["1.0.0", "0.9.0"]) {
    it(`refuses ${version} after 1.0.0, since clients would ignore it`, async () => {
      const { keys, root, artifactPath } = await setup();
      await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
      await assert.rejects(publish({ artifactPath, version, privateKey: keys.privateKey, root, now }), /not newer/);
    });
  }

  it("can be re-run after a crash that left the artifact but no manifest", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    await writeFile(artifactPath, "console.log('v2');");
    // Simulate the crash: the 1.1.0 artifact is in place, the manifest still says 1.0.0.
    await plantArtifact(root, "1.1.0", "console.log('v2');");

    await publish({ artifactPath, version: "1.1.0", privateKey: keys.privateKey, root, now });
    assert.equal((await readManifest()).version, "1.1.0");
  });

  it("refuses to overwrite a published artifact with different content", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    await plantArtifact(root, "1.1.0", "something else");

    await assert.rejects(publish({ artifactPath, version: "1.1.0", privateKey: keys.privateKey, root, now }), /immutable/);
  });

  it("refuses to publish over a manifest signed with a different key", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    const otherKey = generateSigningKeyPair().privateKey;
    await assert.rejects(publish({ artifactPath, version: "1.1.0", privateKey: otherKey, root, now }), /can't be verified/);
  });

  it("rejects invalid versions and validity periods before touching disk", async () => {
    const { keys, root, artifactPath } = await setup();
    await assert.rejects(publish({ artifactPath, version: "1.0", privateKey: keys.privateKey, root, now }), /invalid version/);
    await assert.rejects(
      publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now, validDays: 0 }),
      /validDays/,
    );
  });
});

describe("refresh", () => {
  it("extends the expiry and changes nothing else", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    const published = await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });

    const later = new Date("2026-12-10T08:00:00Z");
    const refreshed = await refresh({ root, privateKey: keys.privateKey, now: later, validDays: 14 });

    assert.deepEqual(refreshed, { ...published, expiresAt: "2026-12-24T08:00:00Z" });
    assert.deepEqual(await readManifest(), refreshed);
  });

  it("fails if nothing has been published yet", async () => {
    const { keys, root } = await setup();
    await assert.rejects(refresh({ root, privateKey: keys.privateKey, now }), /publish a release first/);
  });

  it("refuses to re-sign a manifest whose artifact is missing or changed", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    await writeFile(path.join(root, "artifacts/1.0.0/app.cjs"), "tampered");
    await assert.rejects(refresh({ root, privateKey: keys.privateKey, now }), /missing or doesn't match/);
  });

  it("refuses a manifest signed with a different key", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    await assert.rejects(refresh({ root, privateKey: generateSigningKeyPair().privateKey, now }), /can't be verified/);
  });
});

describe("rollout", () => {
  it("is signed into the manifest by publish, kept by a plain refresh, and changed by refresh --rollout", async () => {
    const { keys, root, artifactPath, readManifest } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now, rolloutPercent: 40 });
    assert.equal((await readManifest()).rolloutPercent, 40);

    await refresh({ root, privateKey: keys.privateKey, now });
    assert.equal((await readManifest()).rolloutPercent, 40);

    await refresh({ root, privateKey: keys.privateKey, now, rolloutPercent: 100 });
    assert.equal((await readManifest()).rolloutPercent, 100);
  });

  it("refuses an out-of-range percentage at publish time", async () => {
    const { keys, root, artifactPath } = await setup();
    await assert.rejects(publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now, rolloutPercent: 150 }), /rolloutPercent/);
  });
});

describe("channels", () => {
  it("publishes a beta release without touching the stable manifest", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    const stableBefore = await readFile(path.join(root, MANIFEST_FILE), "utf8");

    await publish({ artifactPath, version: "1.0.1", privateKey: keys.privateKey, root, now, channel: "beta" });

    assert.equal(await readFile(path.join(root, MANIFEST_FILE), "utf8"), stableBefore);
    const beta = readSignedManifest(JSON.parse(await readFile(path.join(root, "manifest-beta.json"), "utf8")), decodePublicKey(keys.publicKey));
    assert.equal(beta.channel, "beta");
    assert.equal(beta.version, "1.0.1");
  });

  it("refreshes one channel at a time", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now, channel: "beta" });
    const refreshed = await refresh({ root, privateKey: keys.privateKey, now, channel: "beta", validDays: 14 });
    assert.equal(refreshed.channel, "beta");
    await assert.rejects(refresh({ root, privateKey: keys.privateKey, now }), /no manifest.json/);
  });

  it("rejects a channel name that is not a safe file name", () => {
    assert.throws(() => manifestFileFor("../x"), /channel must be/);
    assert.equal(manifestFileFor("stable"), "manifest.json");
    assert.equal(manifestFileFor("beta"), "manifest-beta.json");
  });
});

describe("verify", () => {
  it("accepts a freshly published release", async () => {
    const { keys, root, artifactPath } = await setup();
    await publish({ artifactPath, version: "1.0.0", privateKey: keys.privateKey, root, now });
    const release = await verify({ root, publicKey: keys.publicKey, now });
    assert.equal(release.version, "1.0.0");
  });

  const failures: Array<[string, (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>, (ctx: Awaited<ReturnType<typeof setup>>) => object, RegExp]> = [
    ["an artifact whose bytes changed (same size)", async ({ root }) => writeFile(path.join(root, "artifacts", "1.0.0", "app.cjs"), "console.log('HELLO');"), () => ({}), /sha256/],
    ["an artifact of the wrong size", async ({ root }) => writeFile(path.join(root, "artifacts", "1.0.0", "app.cjs"), "short"), () => ({}), /bytes, manifest says/],
    ["a missing artifact", async ({ root }) => (await import("node:fs/promises")).rm(path.join(root, "artifacts", "1.0.0", "app.cjs")), () => ({}), /missing/],
    ["an expired manifest", async () => {}, () => ({ now: new Date("2027-06-01T00:00:00Z") }), /expired/],
    ["a manifest signed by another key", async () => {}, () => ({ publicKey: generateSigningKeyPair().publicKey }), /signature is invalid/],
  ];
  for (const [label, damage, options, message] of failures) {
    it(`rejects ${label}`, async () => {
      const ctx = await setup();
      await publish({ artifactPath: ctx.artifactPath, version: "1.0.0", privateKey: ctx.keys.privateKey, root: ctx.root, now });
      await damage(ctx);
      await assert.rejects(verify({ root: ctx.root, publicKey: ctx.keys.publicKey, now, ...options(ctx) }), message);
    });
  }

  it("says so when there is no manifest at all", async () => {
    const { keys, root } = await setup();
    await assert.rejects(verify({ root, publicKey: keys.publicKey }), /no manifest.json/);
  });
});

describe("launcher builds", () => {
  async function withLauncher() {
    const env = await setup();
    const launcherPath = path.join(env.dir, "nametag");
    await writeFile(launcherPath, "launcher bytes");
    return { ...env, launcherPath };
  }

  it("stores each launcher build and lists it, signed, in the manifest", async () => {
    const { keys, root, artifactPath, launcherPath, readManifest } = await withLauncher();
    await publish({
      artifactPath,
      version: "1.1.0",
      privateKey: keys.privateKey,
      root,
      launcherTargets: { "linux-x64": launcherPath, "win32-x64": launcherPath },
      launcherVersion: "1.2.0",
      now,
    });
    const release = await readManifest();
    const build = release.launchers?.["linux-x64"];
    assert.equal(build?.version, "1.2.0");
    assert.equal(build?.url, "launchers/1.2.0/linux-x64/nametag");
    assert.equal(release.launchers?.["win32-x64"]?.url, "launchers/1.2.0/win32-x64/nametag.exe");
    assert.equal(build?.sha256, createHash("sha256").update("launcher bytes").digest("hex"));
    assert.equal(await readFile(path.join(root, build?.url ?? ""), "utf8"), "launcher bytes");
  });

  it("needs a launcher version alongside the files", async () => {
    const { keys, root, artifactPath, launcherPath } = await withLauncher();
    await assert.rejects(
      publish({ artifactPath, version: "1.1.0", privateKey: keys.privateKey, root, launcherTargets: { "linux-x64": launcherPath }, now }),
      /--launcher-version is required/,
    );
  });

  it("carries the launchers forward into the next app release", async () => {
    const { keys, root, artifactPath, launcherPath, readManifest } = await withLauncher();
    await publish({ artifactPath, version: "1.1.0", privateKey: keys.privateKey, root, launcherTargets: { "linux-x64": launcherPath }, launcherVersion: "1.2.0", now });
    await publish({ artifactPath, version: "1.1.1", privateKey: keys.privateKey, root, now });
    assert.equal((await readManifest()).launchers?.["linux-x64"]?.version, "1.2.0");
  });

  it("verify passes, then fails when a launcher file is changed", async () => {
    const { keys, root, artifactPath, launcherPath } = await withLauncher();
    await publish({ artifactPath, version: "1.1.0", privateKey: keys.privateKey, root, launcherTargets: { "linux-x64": launcherPath }, launcherVersion: "1.2.0", now });
    await verify({ root, publicKey: keys.publicKey, now });
    await writeFile(path.join(root, "launchers", "1.2.0", "linux-x64", "nametag"), "something else");
    await assert.rejects(verify({ root, publicKey: keys.publicKey, now }), /launcher .* does not match/);
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  bucketFor,
  createSignedManifest,
  evaluateRelease,
  launcherUpdateFor,
  ManifestError,
  readSignedManifest,
  validateRelease,
  type InstallContext,
  type Release,
} from "../../src/shared/manifest.ts";
import { decodePrivateKey, decodePublicKey, generateSigningKeyPair, signBytes } from "../../src/shared/signing.ts";

const keys = generateSigningKeyPair();
const publicKey = decodePublicKey(keys.publicKey);
const privateKey = decodePrivateKey(keys.privateKey);

const release: Release = {
  version: "1.4.0",
  channel: "stable",
  publishedAt: "2026-11-18T12:00:00Z",
  expiresAt: "2026-12-18T12:00:00Z",
  minLauncherVersion: "1.0.0",
  artifact: { url: "artifacts/1.4.0/app.cjs", size: 48211, sha256: "a".repeat(64) },
};

function withChanges(changes: Record<string, unknown>): Record<string, unknown> {
  return { ...release, ...changes };
}

describe("signed manifests", () => {
  it("round-trips: what's signed is what's read", () => {
    const manifest = createSignedManifest(release, privateKey);
    assert.deepEqual(readSignedManifest(manifest, publicKey), release);
  });

  it("survives serialization to and from JSON, as it would over HTTP", () => {
    const wire = JSON.stringify(createSignedManifest(release, privateKey));
    assert.deepEqual(readSignedManifest(JSON.parse(wire), publicKey), release);
  });

  it("rejects a manifest whose signed content was altered", () => {
    const manifest = createSignedManifest(release, privateKey);
    const tampered = { ...manifest, signed: manifest.signed.replace("1.4.0", "9.9.9") };
    assert.throws(() => readSignedManifest(tampered, publicKey), /signature is invalid/);
  });

  it("rejects a manifest signed by a different key", () => {
    const attacker = decodePrivateKey(generateSigningKeyPair().privateKey);
    const forged = createSignedManifest(release, attacker);
    assert.throws(() => readSignedManifest(forged, publicKey), /signature is invalid/);
  });

  for (const [label, document] of [
    ["null", null],
    ["an array", []],
    ["missing signature", { signed: "{}" }],
    ["non-string signed field", { signed: {}, signature: "x" }],
  ] as const) {
    it(`rejects a malformed envelope: ${label}`, () => {
      assert.throws(() => readSignedManifest(document, publicKey), ManifestError);
    });
  }

  it("rejects correctly signed content that isn't valid JSON", () => {
    // Bypasses createSignedManifest to simulate a buggy release tool.
    const signed = "not json";
    const document = { signed, signature: signBytes(Buffer.from(signed), privateKey) };
    assert.throws(() => readSignedManifest(document, publicKey), /not valid JSON/);
  });

  it("refuses to sign a malformed release", () => {
    const bad = withChanges({ version: "latest" }) as unknown as Release;
    assert.throws(() => createSignedManifest(bad, privateKey), /version/);
  });
});

describe("validateRelease", () => {
  it("ignores unknown fields so future manifests stay readable", () => {
    assert.deepEqual(validateRelease(withChanges({ someFutureField: 10 })), release);
  });

  const invalid: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a non-semver version", withChanges({ version: "1.4" }), /release\.version/],
    ["an empty channel", withChanges({ channel: "" }), /release\.channel/],
    ["a non-UTC timestamp", withChanges({ expiresAt: "2026-12-18T12:00:00+01:00" }), /release\.expiresAt/],
    ["an impossible date", withChanges({ publishedAt: "2026-13-45T12:00:00Z" }), /release\.publishedAt/],
    ["expiry before publication", withChanges({ expiresAt: "2026-11-01T00:00:00Z" }), /must be after/],
    ["a missing artifact", withChanges({ artifact: undefined }), /release\.artifact must be an object/],
    ["a zero size", withChanges({ artifact: { ...release.artifact, size: 0 } }), /artifact\.size/],
    ["a fractional size", withChanges({ artifact: { ...release.artifact, size: 1.5 } }), /artifact\.size/],
    ["an uppercase hash", withChanges({ artifact: { ...release.artifact, sha256: "A".repeat(64) } }), /artifact\.sha256/],
    ["a short hash", withChanges({ artifact: { ...release.artifact, sha256: "abc" } }), /artifact\.sha256/],
    ["an empty url", withChanges({ artifact: { ...release.artifact, url: "" } }), /artifact\.url/],
  ];
  for (const [label, value, message] of invalid) {
    it(`rejects ${label}`, () => {
      assert.throws(() => validateRelease(value), (error: unknown) => {
        assert.ok(error instanceof ManifestError);
        assert.match(error.message, message);
        return true;
      });
    });
  }
});

describe("evaluateRelease", () => {
  const context: InstallContext = {
    installedVersion: "1.3.0",
    launcherVersion: "1.0.0",
    channel: "stable",
    badVersions: new Set(),
    clientId: "client-1",
    platformKey: "linux-x64",
    now: new Date("2026-11-20T00:00:00Z"),
  };

  it("accepts a fresh, newer release on the right channel", () => {
    assert.deepEqual(evaluateRelease(release, context), { accepted: true, mandatory: false });
  });

  const rejections: Array<[string, Partial<InstallContext>, Partial<Release>, string]> = [
    ["an expired manifest", { now: new Date("2026-12-18T12:00:00Z") }, {}, "expired"],
    ["another channel", {}, { channel: "beta" }, "wrong-channel"],
    ["the installed version (replay)", { installedVersion: "1.4.0" }, {}, "not-newer"],
    ["an older version (downgrade)", { installedVersion: "1.5.0" }, {}, "not-newer"],
    ["a version that already failed here", { badVersions: new Set(["1.4.0"]) }, {}, "known-bad"],
    ["a release needing a newer launcher", {}, { minLauncherVersion: "1.1.0" }, "launcher-too-old"],
  ];
  for (const [label, contextChanges, releaseChanges, reason] of rejections) {
    it(`rejects ${label}`, () => {
      const decision = evaluateRelease({ ...release, ...releaseChanges }, { ...context, ...contextChanges });
      assert.equal(decision.accepted, false);
      assert.equal(!decision.accepted && decision.reason, reason);
    });
  }

  it("checks expiry before anything else, so a stale manifest is reported as stale", () => {
    const decision = evaluateRelease(release, {
      ...context,
      installedVersion: "1.4.0",
      now: new Date("2027-01-01T00:00:00Z"),
    });
    assert.equal(!decision.accepted && decision.reason, "expired");
  });
});

describe("staged rollout", () => {
  const ids = Array.from({ length: 1000 }, (_, i) => `client-${i}`);
  const context = (clientId: string): InstallContext => ({
    installedVersion: "1.3.0",
    launcherVersion: "1.0.0",
    channel: "stable",
    badVersions: new Set(),
    clientId,
    platformKey: "linux-x64",
    now: new Date("2026-11-20T00:00:00Z"),
  });
  const accepted = (percent: number) => ids.filter((id) => evaluateRelease({ ...release, rolloutPercent: percent }, context(id)).accepted);

  it("puts roughly the requested share of clients in the rollout", () => {
    const share = accepted(30).length / ids.length;
    assert.ok(share > 0.25 && share < 0.35, `share was ${share}`);
  });

  it("only ever adds clients as the percentage rises", () => {
    const at60 = new Set(accepted(60));
    for (const id of accepted(30)) {
      assert.ok(at60.has(id), `${id} dropped out when the rollout widened`);
    }
  });

  it("accepts nobody at 0 percent and everybody at 100", () => {
    assert.equal(accepted(0).length, 0);
    assert.equal(accepted(100).length, ids.length);
  });

  it("is stable for a given client and version, and differs between versions", () => {
    assert.equal(bucketFor("a", "1.4.0"), bucketFor("a", "1.4.0"));
    assert.ok(ids.some((id) => bucketFor(id, "1.4.0") !== bucketFor(id, "1.5.0")));
  });

  it("reports not-in-rollout as the reason", () => {
    const outside = ids.find((id) => bucketFor(id, release.version) >= 10) as string;
    const decision = evaluateRelease({ ...release, rolloutPercent: 10 }, context(outside));
    assert.equal(decision.accepted === false && decision.reason, "not-in-rollout");
  });

  it("survives validation and signing, and rejects out-of-range values", () => {
    assert.equal(validateRelease({ ...release, rolloutPercent: 40 }).rolloutPercent, 40);
    assert.throws(() => validateRelease({ ...release, rolloutPercent: 101 }), /rolloutPercent/);
    assert.throws(() => validateRelease({ ...release, rolloutPercent: 1.5 }), /rolloutPercent/);
  });
});

describe("pinned version", () => {
  const context = (pinnedVersion: string): InstallContext => ({
    installedVersion: "1.3.0",
    launcherVersion: "1.0.0",
    channel: "stable",
    badVersions: new Set(),
    clientId: "client-a",
    platformKey: "linux-x64",
    pinnedVersion,
    now: new Date("2026-11-20T00:00:00Z"),
  });

  it("holds a client back from anything newer than the pin", () => {
    const decision = evaluateRelease(release, context("1.3.5"));
    assert.equal(decision.accepted === false && decision.reason, "pinned");
  });

  it("still allows a release at or below the pin", () => {
    assert.deepEqual(evaluateRelease(release, context("1.4.0")), { accepted: true, mandatory: false });
    assert.deepEqual(evaluateRelease(release, context("1.9.0")), { accepted: true, mandatory: false });
  });

  it("never forces a downgrade: an installed version above the pin stays put", () => {
    const decision = evaluateRelease(release, { ...context("1.0.0"), installedVersion: "1.5.0" });
    assert.equal(decision.accepted === false && decision.reason, "not-newer");
  });
});

describe("mandatory update (minVersion)", () => {
  const context = (overrides: Partial<InstallContext> = {}): InstallContext => ({
    installedVersion: "1.3.0",
    launcherVersion: "1.0.0",
    channel: "stable",
    badVersions: new Set(),
    clientId: "client-1",
    platformKey: "linux-x64",
    pinnedVersion: "1.3.0",
    now: new Date("2026-11-20T00:00:00Z"),
    ...overrides,
  });
  const reason = (decision: ReturnType<typeof evaluateRelease>) => (decision.accepted ? "accepted" : decision.reason);

  it("holds a pinned client back from an ordinary release but not from a mandatory one", () => {
    assert.equal(reason(evaluateRelease(release, context())), "pinned");
    assert.deepEqual(evaluateRelease({ ...release, minVersion: "1.4.0" }, context()), { accepted: true, mandatory: true });
  });

  it("is not mandatory for a client already at the floor", () => {
    assert.deepEqual(
      evaluateRelease({ ...release, minVersion: "1.4.0" }, context({ installedVersion: "1.4.0", version: undefined } as never)),
      { accepted: false, reason: "not-newer", detail: "release 1.4.0 is not newer than installed 1.4.0" },
    );
  });

  it("still rejects an expired mandatory release", () => {
    assert.equal(reason(evaluateRelease({ ...release, minVersion: "1.4.0" }, context({ now: new Date("2026-12-18T12:00:00Z") }))), "expired");
  });

  it("still rejects a mandatory release this client already rolled back from", () => {
    assert.equal(reason(evaluateRelease({ ...release, minVersion: "1.4.0" }, context({ badVersions: new Set(["1.4.0"]) }))), "known-bad");
  });

  it("is kept by validation, and may not be newer than the release itself", () => {
    assert.equal(validateRelease({ ...release, minVersion: "1.4.0" }).minVersion, "1.4.0");
    assert.throws(() => validateRelease({ ...release, minVersion: "1.5.0" }), /minVersion must not be newer/);
  });
});

describe("per-platform artifacts", () => {
  const entry = { url: "artifacts/1.4.0/linux-x64/app.cjs", size: 10, sha256: "a".repeat(64) };
  const context: InstallContext = {
    installedVersion: "1.3.0",
    launcherVersion: "1.0.0",
    channel: "stable",
    badVersions: new Set(),
    clientId: "client-1",
    platformKey: "linux-x64",
    now: new Date("2026-11-20T00:00:00Z"),
  };

  it("accepts a manifest with only `artifact` on any platform", () => {
    assert.deepEqual(evaluateRelease(release, { ...context, platformKey: "plan9-mips" }), { accepted: true, mandatory: false });
  });

  it("accepts a release that has a build for this platform", () => {
    assert.deepEqual(evaluateRelease({ ...release, artifacts: { "linux-x64": entry } }, context), { accepted: true, mandatory: false });
  });

  it("rejects a release with no build for this platform", () => {
    const decision = evaluateRelease({ ...release, artifacts: { "win32-x64": entry } }, context);
    assert.equal(decision.accepted === false && decision.reason, "no-artifact-for-platform");
  });

  it("keeps validated entries and rejects malformed ones", () => {
    assert.deepEqual(validateRelease({ ...release, artifacts: { "linux-x64": entry } }).artifacts, { "linux-x64": entry });
    assert.throws(() => validateRelease({ ...release, artifacts: { "linux-x64": { ...entry, sha256: "nope" } } }), ManifestError);
    assert.throws(() => validateRelease({ ...release, artifacts: { "../etc": entry } }), /under a key like/);
  });
});

describe("launcher builds in a release", () => {
  const withLaunchers = {
    ...release,
    launchers: { "linux-x64": { version: "1.2.0", url: "launchers/1.2.0/linux-x64/nametag", size: 100, sha256: "b".repeat(64) } },
  };

  it("survive signing and reading", () => {
    const manifest = createSignedManifest(withLaunchers, privateKey);
    assert.deepEqual(readSignedManifest(manifest, publicKey).launchers, withLaunchers.launchers);
  });

  for (const [label, entry] of [
    ["a bad version", { version: "1.2", url: "u", size: 1, sha256: "b".repeat(64) }],
    ["a missing url", { version: "1.2.0", size: 1, sha256: "b".repeat(64) }],
    ["a bad hash", { version: "1.2.0", url: "u", size: 1, sha256: "xyz" }],
    ["a zero size", { version: "1.2.0", url: "u", size: 0, sha256: "b".repeat(64) }],
  ] as const) {
    it(`reject ${label}`, () => {
      assert.throws(() => validateRelease({ ...release, launchers: { "linux-x64": entry } }), ManifestError);
    });
  }

  it("reject a key that is not a platform", () => {
    assert.throws(() => validateRelease({ ...release, launchers: { "../x": withLaunchers.launchers["linux-x64"] } }), ManifestError);
  });

  it("launcherUpdateFor returns only a strictly newer build for this platform", () => {
    assert.equal(launcherUpdateFor(withLaunchers, "linux-x64", "1.1.0")?.version, "1.2.0");
    assert.equal(launcherUpdateFor(withLaunchers, "linux-x64", "1.2.0"), null);
    assert.equal(launcherUpdateFor(withLaunchers, "linux-x64", "1.3.0"), null);
    assert.equal(launcherUpdateFor(withLaunchers, "darwin-arm64", "1.1.0"), null);
    assert.equal(launcherUpdateFor(release, "linux-x64", "1.1.0"), null);
  });
});

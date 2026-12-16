import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Updater, type UpdaterOptions } from "../../src/app/updater.ts";
import { publish } from "../../src/release/commands.ts";
import { createLogger } from "../../src/shared/log.ts";
import { dataLayout } from "../../src/shared/paths.ts";
import { decodePublicKey } from "../../src/shared/signing.ts";
import { silentLogger, startReleaseServer, type ReleaseServer } from "../fixtures.ts";
import { makeTempDir, waitFor } from "../helpers.ts";

const V1 = "console.log('v1');";
const V2 = "console.log('v2 is here');";

describe("Updater", () => {
  let server: ReleaseServer;

  // Each test gets its own server, so tests can tamper with its files freely.
  before(async () => {
    server = await startReleaseServer();
  });
  after(() => server.close());

  async function freshServer(): Promise<ReleaseServer> {
    const fresh = await startReleaseServer();
    after(() => fresh.close());
    return fresh;
  }

  async function makeUpdater(target: ReleaseServer, overrides: Partial<UpdaterOptions> = {}) {
    const layout = dataLayout(await makeTempDir());
    const updater = new Updater({
      manifestUrl: target.manifestUrl,
      publicKeys: [decodePublicKey(target.keys.publicKey)],
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      clientId: "test-client",
      layout,
      log: silentLogger,
      pollIntervalMs: 60_000,
      initialDelayMs: 0,
      initialSpreadMs: 0,
      onStaged: () => {},
      ...overrides,
    });
    after(() => updater.stop());
    const versionsDir = async () => (await readdir(layout.versions).catch(() => [])).sort();
    return { updater, layout, versionsDir };
  }

  describe("checkNow", () => {
    it("reports no update when the published version is the installed one", async () => {
      await server.publishVersion("1.0.0", V1);
      const { updater, versionsDir } = await makeUpdater(server);
      const outcome = await updater.checkNow();
      assert.equal(outcome.status, "no-update");
      assert.equal(outcome.status === "no-update" && outcome.reason, "not-newer");
      assert.deepEqual(await versionsDir(), []);
    });

    it("downloads, verifies and stages a newer release, leaving nothing else behind", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const { updater, layout, versionsDir } = await makeUpdater(target);

      assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
      assert.equal(await readFile(path.join(layout.versions, "1.1.0", "app.cjs"), "utf8"), V2);
      assert.deepEqual(await versionsDir(), ["1.1.0"]);
    });

    it("skips a version this client has rolled back from", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const { updater } = await makeUpdater(target, { badVersions: new Set(["1.1.0"]) });
      const outcome = await updater.checkNow();
      assert.equal(outcome.status === "no-update" && outcome.reason, "known-bad");
    });

    it("reuses an already-staged release without downloading again", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const { updater, layout } = await makeUpdater(target);
      await mkdir(path.join(layout.versions, "1.1.0"), { recursive: true });
      await writeFile(path.join(layout.versions, "1.1.0", "app.cjs"), V2);
      // If it tried to download, this would fail with a 404.
      await rm(path.join(target.root, "artifacts", "1.1.0"), { recursive: true });

      assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    });

    it("replaces a corrupt leftover version folder", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const { updater, layout } = await makeUpdater(target);
      await mkdir(path.join(layout.versions, "1.1.0"), { recursive: true });
      await writeFile(path.join(layout.versions, "1.1.0", "app.cjs"), "half-writ");

      assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
      assert.equal(await readFile(path.join(layout.versions, "1.1.0", "app.cjs"), "utf8"), V2);
    });
  });

  describe("refuses untrustworthy releases, staging nothing", () => {
    async function expectRejected(tamper: (target: ReleaseServer) => Promise<void>, message: RegExp) {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      await tamper(target);
      const { updater, versionsDir } = await makeUpdater(target);
      await assert.rejects(updater.checkNow(), message);
      assert.deepEqual(await versionsDir(), [], "no version folder, partial folder or temp file left");
    }

    const manifestPath = (target: ReleaseServer) => path.join(target.root, "manifest.json");
    const artifactPath = (target: ReleaseServer) => path.join(target.root, "artifacts", "1.1.0", "app.cjs");

    it("a manifest altered after signing", () =>
      expectRejected(async (target) => {
        const text = await readFile(manifestPath(target), "utf8");
        await writeFile(manifestPath(target), text.replace("1.1.0", "1.1.1"));
      }, /signature is invalid/));

    it("a manifest signed by another key", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const imposter = await freshServer();
      const { updater } = await makeUpdater(target, { publicKeys: [decodePublicKey(imposter.keys.publicKey)] });
      await assert.rejects(updater.checkNow(), /signature is invalid/);
    });

    it("accepts a manifest signed by any one of several trusted keys", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const other = await freshServer();
      const { updater } = await makeUpdater(target, {
        publicKeys: [decodePublicKey(other.keys.publicKey), decodePublicKey(target.keys.publicKey)],
      });
      assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    });

    it("rejects a manifest signed by a key that is not in the trusted list", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const a = await freshServer();
      const b = await freshServer();
      const { updater } = await makeUpdater(target, {
        publicKeys: [decodePublicKey(a.keys.publicKey), decodePublicKey(b.keys.publicKey)],
      });
      await assert.rejects(updater.checkNow(), /signature is invalid/);
    });

    it("an artifact swapped for one of the same size", () =>
      expectRejected((target) => writeFile(artifactPath(target), "x".repeat(V2.length)), /sha256 .* does not match/));

    it("an artifact larger than declared", () =>
      expectRejected((target) => writeFile(artifactPath(target), `${V2}// and then some`), /exceeds its declared size/));

    it("an artifact smaller than declared", () =>
      expectRejected((target) => writeFile(artifactPath(target), "short"), /is 5 bytes, expected/));

    it("a missing artifact", () => expectRejected((target) => rm(artifactPath(target)), /HTTP 404/));

    it("an oversized manifest", () =>
      expectRejected((target) => writeFile(manifestPath(target), " ".repeat(70 * 1024)), /exceeds 65536 bytes/));

    it("a manifest that isn't JSON", () => expectRejected((target) => writeFile(manifestPath(target), "<html>"), /not valid JSON/));
  });

  describe("URL policy", () => {
    it("refuses a plain-HTTP manifest URL that isn't localhost", async () => {
      const { updater } = await makeUpdater(server, {
        manifestUrl: "http://updates.example.com/manifest.json",
        fetch: () => assert.fail("must not make the request"),
      });
      await assert.rejects(updater.checkNow(), /must use https/);
    });

    it("refuses a redirect to a plain-HTTP host", async () => {
      const { updater } = await makeUpdater(server, {
        manifestUrl: "https://updates.example.com/manifest.json",
        fetch: async () => {
          const response = new Response("{}");
          Object.defineProperty(response, "url", { value: "http://evil.example.com/manifest.json" });
          return response;
        },
      });
      await assert.rejects(updater.checkNow(), /redirect target must use https/);
    });
  });

  describe("polling", () => {
    it("stages a release, calls onStaged once, and stops polling", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const staged: string[] = [];
      let requests = 0;
      const { updater } = await makeUpdater(target, {
        pollIntervalMs: 5,
        onStaged: (version) => staged.push(version),
        fetch: (input, init) => {
          requests += 1;
          return fetch(input, init);
        },
      });
      updater.start();
      await waitFor(() => staged.length > 0);
      const requestsWhenStaged = requests;
      await sleep(50);

      assert.deepEqual(staged, ["1.1.0"]);
      assert.equal(requests, requestsWhenStaged, "no polling after staging");
    });

    it("retries failed checks with backoff, sooner than the poll interval", async () => {
      const target = await freshServer();
      await target.publishVersion("1.1.0", V2);
      const lines: string[] = [];
      let failuresLeft = 2;
      const staged: string[] = [];
      const { updater } = await makeUpdater(target, {
        pollIntervalMs: 60_000,
        retryBaseMs: 5,
        log: createLogger({ component: "test", sinks: [(line) => lines.push(line)] }),
        onStaged: (version) => staged.push(version),
        fetch: (input, init) => {
          if (failuresLeft > 0) {
            failuresLeft -= 1;
            return Promise.reject(new TypeError("fetch failed"));
          }
          return fetch(input, init);
        },
      });
      updater.start();
      await waitFor(() => staged.length > 0);

      const failures = lines.filter((line) => line.includes("update check failed"));
      assert.equal(failures.length, 2);
      assert.match(failures[1] ?? "", /"consecutiveFailures":2/);
      // Backoff doubles from the base: 5 ms after the first failure, 10 ms after the second.
      assert.match(failures[0] ?? "", /"retryInMs":5\b/);
      assert.match(failures[1] ?? "", /"retryInMs":10\b/);
    });

    it("stop() aborts a request in flight without reporting a failure", async () => {
      const lines: string[] = [];
      let aborted = false;
      const { updater } = await makeUpdater(server, {
        log: createLogger({ component: "test", sinks: [(line) => lines.push(line)] }),
        fetch: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(init.signal?.reason);
            });
          }),
      });
      updater.start();
      await sleep(20);
      updater.stop();
      await sleep(20);

      assert.ok(aborted);
      assert.deepEqual(lines.filter((line) => line.includes("update check failed")), []);
    });
  });
});

describe("Updater per-platform artifacts", () => {
  async function setup(platformKey: string, targets: Record<string, string>) {
    const server = await startReleaseServer();
    after(() => server.close());
    const dir = await makeTempDir();
    const files: Record<string, string> = {};
    for (const [key, content] of Object.entries(targets)) {
      files[key] = path.join(dir, `${key}.cjs`);
      await writeFile(files[key], content);
    }
    const generic = path.join(dir, "generic.cjs");
    await writeFile(generic, "generic build");
    await publish({ artifactPath: generic, version: "1.1.0", privateKey: server.keys.privateKey, root: server.root, targets: files });
    const layout = dataLayout(await makeTempDir());
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout,
      log: silentLogger,
      pollIntervalMs: 60_000,
      platformKey,
      onStaged: () => {},
    });
    after(() => updater.stop());
    return { updater, layout };
  }

  it("stages the build for its own platform", async () => {
    const { updater, layout } = await setup("linux-x64", { "linux-x64": "linux build", "win32-x64": "windows build" });
    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    assert.equal(await readFile(path.join(layout.versions, "1.1.0", "app.cjs"), "utf8"), "linux build");
  });

  it("declines a release that has no build for its platform", async () => {
    const { updater } = await setup("darwin-arm64", { "linux-x64": "linux build" });
    const outcome = await updater.checkNow();
    assert.equal(outcome.status === "no-update" && outcome.reason, "no-artifact-for-platform");
  });
});

describe("Updater offline logging", () => {
  function offlineError(code: string): TypeError {
    return new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
  }

  async function run(failWith: () => Error, failures: number) {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.0.0", V1);
    const lines: string[] = [];
    let left = failures;
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout: dataLayout(await makeTempDir()),
      log: createLogger({ component: "test", sinks: [(line) => lines.push(line)] }),
      pollIntervalMs: 20,
      retryBaseMs: 5,
      initialDelayMs: 0,
      jitter: 0,
      onStaged: () => {},
      fetch: (input, init) => {
        if (left > 0) {
          left -= 1;
          return Promise.reject(failWith());
        }
        return fetch(input, init);
      },
    });
    after(() => updater.stop());
    updater.start();
    await waitFor(() => lines.some((line) => line.includes("no update")), 5000);
    return lines;
  }

  it("logs one offline line for repeated network failures, then back online once", async () => {
    const lines = await run(() => offlineError("ECONNREFUSED"), 3);
    assert.equal(lines.filter((l) => l.includes("offline; will keep retrying")).length, 1);
    assert.equal(lines.filter((l) => l.includes("back online")).length, 1);
    assert.equal(lines.filter((l) => l.includes("update check failed")).length, 0);
  });

  it("still warns about failures that are not network failures", async () => {
    const lines = await run(() => new Error("boom"), 2);
    assert.equal(lines.filter((l) => l.includes("update check failed")).length, 2);
    assert.equal(lines.filter((l) => l.includes("offline")).length, 0);
    assert.equal(lines.filter((l) => l.includes("back online")).length, 0);
  });
});

describe("Updater resumable downloads", () => {
  const BIG = `console.log("${"y".repeat(2000)}");`;

  async function setup(overrides: (server: ReleaseServer) => Partial<UpdaterOptions>) {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.1.0", BIG);
    const layout = dataLayout(await makeTempDir());
    const logs: string[] = [];
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout,
      log: createLogger({ component: "test", sinks: [(line) => logs.push(line)] }),
      pollIntervalMs: 60_000,
      initialDelayMs: 0,
      onStaged: () => {},
      ...overrides(server),
    });
    after(() => updater.stop());
    return { updater, layout, logs, server };
  }

  /** The first artifact response ends after `fraction` of the bytes, as a dropped connection would. */
  function cutOnce(fraction: number, onRange: (range: string | null) => void): typeof fetch {
    let cut = false;
    return async (input, init) => {
      const url = String(input);
      const range = new Headers(init?.headers).get("range");
      if (url.includes("app.cjs")) {
        onRange(range);
      }
      const real = await fetch(input, init);
      if (!url.includes("app.cjs") || cut) {
        return real;
      }
      cut = true;
      const bytes = Buffer.from(await real.arrayBuffer());
      const part = bytes.subarray(0, Math.floor(bytes.length * fraction));
      // error() discards anything still queued, so hand over the bytes first and fail on the next pull.
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(part);
            return;
          }
          // Give the file stream time to flush what it has, as a real stall would.
          await new Promise((resolve) => setTimeout(resolve, 100));
          controller.error(new TypeError("terminated"));
        },
      });
      return new Response(body, { status: 200 });
    };
  }

  it("resumes with a Range request after the connection drops, and ends verified", async () => {
    const ranges: Array<string | null> = [];
    const { updater, layout } = await setup(() => ({ fetch: cutOnce(0.4, (range) => ranges.push(range)) }));

    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });

    assert.equal(ranges.length, 2);
    assert.equal(ranges[0], null);
    assert.match(ranges[1] ?? "", /^bytes=\d+-$/);
    assert.equal(await readFile(path.join(layout.versions, "1.1.0", "app.cjs"), "utf8"), BIG);
  });

  it("starts over when the server ignores Range and answers 200", async () => {
    const ranges: Array<string | null> = [];
    // Strip the Range header so the real server answers 200 with the whole body.
    const base = cutOnce(0.4, (range) => ranges.push(range));
    const { updater, layout } = await setup(() => ({
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete("range");
        return base(input, { ...init, headers });
      },
    }));

    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    assert.equal(await readFile(path.join(layout.versions, "1.1.0", "app.cjs"), "utf8"), BIG);
  });

  it("rejects a corrupted partial file, then stages cleanly on the next check", async () => {
    const { updater, layout } = await setup(() => ({}));
    const partialDir = path.join(layout.versions, "1.1.0.partial");
    await mkdir(partialDir, { recursive: true });
    await writeFile(path.join(partialDir, "app.cjs"), "z".repeat(500));

    await assert.rejects(updater.checkNow(), /sha256|bytes/);
    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    assert.equal(await readFile(path.join(layout.versions, "1.1.0", "app.cjs"), "utf8"), BIG);
  });
});

describe("Updater conditional manifest requests", () => {
  it("sends If-None-Match after the first poll, gets 304, re-sends the full manifest after a publish, and still checks expiry", async () => {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.0.0", V1);
    const layout = dataLayout(await makeTempDir());
    const seen: Array<{ ifNoneMatch: string | null; status: number }> = [];
    let clock = new Date();
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout,
      log: silentLogger,
      pollIntervalMs: 60_000,
      initialDelayMs: 0,
      onStaged: () => {},
      now: () => clock,
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (String(input).endsWith("manifest.json")) {
          seen.push({ ifNoneMatch: new Headers(init?.headers).get("if-none-match"), status: response.status });
        }
        return response;
      },
    });
    after(() => updater.stop());

    const first = await updater.checkNow();
    assert.equal(first.status === "no-update" && first.reason, "not-newer");
    const second = await updater.checkNow();
    assert.equal(second.status === "no-update" && second.reason, "not-newer");
    assert.deepEqual(seen.map((s) => s.status), [200, 304]);
    assert.equal(seen[0]?.ifNoneMatch, null);
    assert.ok(seen[1]?.ifNoneMatch);

    // A new publish changes the manifest, so the old tag gets a full 200 and the release is picked up.
    await sleep(15);
    await server.publishVersion("1.1.0", V2);
    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    assert.equal(seen[2]?.status, 200);

    // A 304 must not let an expired manifest through.
    clock = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
    const expired = await updater.checkNow();
    assert.equal(seen[3]?.status, 304);
    assert.equal(expired.status === "no-update" && expired.reason, "expired");
  });
});

describe("Updater load spreading", () => {
  async function build(overrides: Partial<UpdaterOptions>, fetchImpl: typeof fetch) {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.0.0", V1);
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout: dataLayout(await makeTempDir()),
      log: silentLogger,
      pollIntervalMs: 60_000,
      onStaged: () => {},
      fetch: fetchImpl,
      ...overrides,
    });
    after(() => updater.stop());
    return updater;
  }

  it("places the first check initialDelayMs plus a random share of initialSpreadMs after start", async () => {
    const times: number[] = [];
    const updater = await build(
      { initialDelayMs: 100, initialSpreadMs: 400, random: () => 0.5, jitter: 0 },
      (input, init) => {
        times.push(performance.now());
        return fetch(input, init);
      },
    );
    const started = performance.now();
    updater.start();
    await waitFor(() => times.length > 0);
    const waited = (times[0] ?? 0) - started;
    assert.ok(waited >= 290 && waited < 700, `first check came after ${waited} ms, expected about 300`);
  });

  it("never retries sooner than a Retry-After the server sent", async () => {
    const times: number[] = [];
    const updater = await build({ initialDelayMs: 0, initialSpreadMs: 0, retryBaseMs: 5, jitter: 0 }, async (input, init) => {
      if (String(input).endsWith("manifest.json")) {
        times.push(performance.now());
        return new Response("busy", { status: 503, headers: { "Retry-After": "1" } });
      }
      return fetch(input, init);
    });
    updater.start();
    await waitFor(() => times.length >= 2, 5000);
    const gap = (times[1] ?? 0) - (times[0] ?? 0);
    assert.ok(gap >= 950, `second attempt came ${gap} ms after the first; backoff alone would be about 5 ms`);
  });
});

describe("Updater disk space check", () => {
  async function setup(free: number) {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.1.0", V2);
    const layout = dataLayout(await makeTempDir());
    const lines: string[] = [];
    const asked: string[] = [];
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout,
      log: createLogger({ component: "test", sinks: [(line) => lines.push(line)] }),
      pollIntervalMs: 60_000,
      freeBytes: async (dir) => {
        asked.push(dir);
        return free;
      },
      onStaged: () => {},
    });
    after(() => updater.stop());
    return { updater, layout, lines, asked };
  }

  it("refuses to start a download with too little room, and does not report the release as staged", async () => {
    const { updater, layout, lines } = await setup(10 * 1024 * 1024);
    await assert.rejects(updater.checkNow(), /not enough disk space/);
    assert.ok(lines.some((line) => line.includes("not enough disk space")));
    assert.deepEqual(await readdir(layout.versions).catch(() => []), []);
  });

  it("stages normally when there is room, asking about the volume that holds versions/", async () => {
    const { updater, layout, asked } = await setup(10 * 1024 * 1024 * 1024);
    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
    assert.deepEqual(asked, [layout.versions]);
  });

  it("the default check reads the real disk and finds room for a small release", async () => {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.1.0", V2);
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.0.0",
      launcherVersion: "1.0.0",
      badVersions: new Set(),
      layout: dataLayout(await makeTempDir()),
      log: silentLogger,
      pollIntervalMs: 60_000,
      onStaged: () => {},
    });
    after(() => updater.stop());
    assert.deepEqual(await updater.checkNow(), { status: "staged", version: "1.1.0" });
  });
});

describe("Updater client identification", () => {
  async function headersSeen(env: string | undefined, clientId: string | undefined) {
    const server = await startReleaseServer();
    after(() => server.close());
    await server.publishVersion("1.0.0", V1);
    const seen: Headers[] = [];
    const previous = process.env.NAMETAG_TELEMETRY;
    if (env === undefined) delete process.env.NAMETAG_TELEMETRY;
    else process.env.NAMETAG_TELEMETRY = env;
    try {
      const updater = new Updater({
        manifestUrl: server.manifestUrl,
        publicKeys: [decodePublicKey(server.keys.publicKey)],
        installedVersion: "1.0.0",
        launcherVersion: "1.0.0",
        badVersions: new Set(),
        layout: dataLayout(await makeTempDir()),
        log: silentLogger,
        pollIntervalMs: 60_000,
        onStaged: () => {},
        clientId: clientId ?? "test-client",
        fetch: (input, init) => {
          seen.push(new Headers(init?.headers));
          return fetch(input, init);
        },
      });
      after(() => updater.stop());
      await updater.checkNow();
    } finally {
      if (previous === undefined) delete process.env.NAMETAG_TELEMETRY;
      else process.env.NAMETAG_TELEMETRY = previous;
    }
    return seen[0];
  }

  it("sends a user agent and the client id on manifest requests", async () => {
    const headers = await headersSeen(undefined, "abc-123");
    assert.equal(headers?.get("x-nametag-client"), "abc-123");
    assert.match(headers?.get("user-agent") ?? "", /^nametag\/1\.0\.0 \(\S+-\S+\)$/);
  });

  it("sends neither when NAMETAG_TELEMETRY=off", async () => {
    const headers = await headersSeen("off", "abc-123");
    assert.equal(headers?.get("x-nametag-client"), null);
    assert.doesNotMatch(headers?.get("user-agent") ?? "", /^nametag\//);
  });
});

describe("Updater launcher self-update", () => {
  async function setup(options: { appVersion?: string; launcherVersion?: string; withCallback?: boolean } = {}) {
    const { appVersion = "1.1.0", launcherVersion = "1.1.0", withCallback = true } = options;
    const server = await startReleaseServer();
    after(() => server.close());
    const dir = await makeTempDir();
    const app = path.join(dir, "app.cjs");
    const launcher = path.join(dir, "nametag");
    await writeFile(app, "app build");
    await writeFile(launcher, "launcher 1.2.0 bytes");
    await publish({
      artifactPath: app,
      version: appVersion,
      privateKey: server.keys.privateKey,
      root: server.root,
      launcherTargets: { "linux-x64": launcher },
      launcherVersion: "1.2.0",
    });
    const layout = dataLayout(await makeTempDir());
    const offered: string[] = [];
    const updater = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "test-client",
      installedVersion: "1.1.0",
      launcherVersion,
      badVersions: new Set(),
      layout,
      log: silentLogger,
      pollIntervalMs: 60_000,
      platformKey: "linux-x64",
      onStaged: () => {},
      ...(withCallback ? { onLauncherStaged: (version: string) => void offered.push(version) } : {}),
    });
    after(() => updater.stop());
    const stagedFile = path.join(layout.launcherStaging, "launcher-1.2.0");
    return { server, updater, layout, offered, stagedFile };
  }

  it("stages a newer launcher and offers it once, even when the app itself has no update", async () => {
    const { updater, offered, stagedFile } = await setup({ appVersion: "1.1.0" });
    const outcome = await updater.checkNow();

    assert.equal(outcome.status === "no-update" && outcome.reason, "not-newer");
    assert.equal(await readFile(stagedFile, "utf8"), "launcher 1.2.0 bytes");
    assert.deepEqual(offered, ["1.2.0"]);

    await updater.checkNow(); // a second poll must not offer it again
    assert.deepEqual(offered, ["1.2.0"]);
  });

  it("does nothing when the running launcher is already that version or newer", async () => {
    const { updater, offered, layout } = await setup({ launcherVersion: "1.2.0" });
    await updater.checkNow();
    assert.deepEqual(offered, []);
    assert.deepEqual(await readdir(layout.launcherStaging).catch(() => []), []);
  });

  it("does nothing when the app does not stage launchers", async () => {
    const { updater, layout } = await setup({ withCallback: false });
    await updater.checkNow();
    assert.deepEqual(await readdir(layout.launcherStaging).catch(() => []), []);
  });

  it("does not stage a launcher from an expired manifest", async () => {
    const { server, offered } = await setup({});
    const layout = dataLayout(await makeTempDir());
    const expired = new Updater({
      manifestUrl: server.manifestUrl,
      publicKeys: [decodePublicKey(server.keys.publicKey)],
      clientId: "x",
      installedVersion: "1.1.0",
      launcherVersion: "1.1.0",
      badVersions: new Set(),
      layout,
      log: silentLogger,
      pollIntervalMs: 60_000,
      platformKey: "linux-x64",
      now: () => new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
      onStaged: () => {},
      onLauncherStaged: (version) => void offered.push(version),
    });
    after(() => expired.stop());
    await expired.checkNow();
    assert.deepEqual(offered, []);
    assert.deepEqual(await readdir(layout.launcherStaging).catch(() => []), []);
  });

  it("stages a launcher first, so a release that needs it is accepted on the next poll", async () => {
    const { updater, offered } = await setup({ appVersion: "1.2.0" });
    const outcome = await updater.checkNow();
    assert.equal(outcome.status, "staged");
    assert.deepEqual(offered, ["1.2.0"]);
  });

  it("never fails the app update when the launcher download is corrupt", async () => {
    const { server, updater, offered, stagedFile } = await setup({ appVersion: "1.2.0" });
    await writeFile(path.join(server.root, "launchers", "1.2.0", "linux-x64", "nametag"), "tampered bytes!!!!!");
    const outcome = await updater.checkNow();

    assert.equal(outcome.status, "staged"); // the app update went ahead
    assert.deepEqual(offered, []);
    assert.equal(await readFile(stagedFile, "utf8").catch(() => null), null);
  });
});

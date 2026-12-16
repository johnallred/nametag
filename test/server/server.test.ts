import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createLogger } from "../../src/shared/log.ts";
import { createUpdateServer, statsFrom } from "../../src/server/server.ts";
import { makeTempDir } from "../helpers.ts";

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

// Raw requests, not fetch(): fetch normalizes "/../" away before sending,
// which would hide exactly the traversal attempts we want to test.
function send(server: Server, method: string, rawPath: string): Promise<RawResponse> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path: rawPath }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("update server", () => {
  let server: Server;
  let root: string;

  before(async () => {
    const base = await makeTempDir();
    root = path.join(base, "releases");
    await mkdir(path.join(root, "artifacts", "1.0.0"), { recursive: true });
    await writeFile(path.join(root, "manifest.json"), '{"signed":"{}","signature":"x"}');
    await writeFile(path.join(root, "manifest-beta.json"), '{"signed":"{}","signature":"y"}');
    await writeFile(path.join(root, "artifacts", "1.0.0", "app.cjs"), "console.log('v1');");
    // Something an attacker would love to read, just outside the root.
    await writeFile(path.join(base, "secret.txt"), "private key material");

    server = createUpdateServer({ root, log: createLogger({ component: "server", sinks: [] }) });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });

  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("serves the manifest with revalidation required", async () => {
    const res = await send(server, "GET", "/manifest.json");
    assert.equal(res.status, 200);
    assert.equal(res.body, '{"signed":"{}","signature":"x"}');
    assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(res.headers["cache-control"], "no-cache");
  });

  it("serves another channel's manifest with revalidation required too", async () => {
    const res = await send(server, "GET", "/manifest-beta.json");
    assert.equal(res.status, 200);
    assert.equal(res.headers["cache-control"], "no-cache");
  });

  it("answers a repeat request carrying the manifest's ETag with 304 and no body", async () => {
    const first = await send(server, "GET", "/manifest.json");
    const etag = String(first.headers.etag);
    assert.ok(etag.length > 0);

    const { port } = server.address() as AddressInfo;
    const second = await new Promise<RawResponse>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path: "/manifest.json", headers: { "If-None-Match": etag } }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(second.status, 304);
    assert.equal(second.body, "");
    assert.equal(second.headers["cache-control"], "no-cache");
  });

  it("gives artifacts no ETag", async () => {
    const res = await send(server, "GET", "/artifacts/1.0.0/app.cjs");
    assert.equal(res.headers.etag, undefined);
  });

  it("serves artifacts as immutable", async () => {
    const res = await send(server, "GET", "/artifacts/1.0.0/app.cjs");
    assert.equal(res.status, 200);
    assert.equal(res.body, "console.log('v1');");
    assert.equal(res.headers["content-length"], String("console.log('v1');".length));
    assert.match(String(res.headers["cache-control"]), /immutable/);
  });

  it("answers HEAD with headers and no body", async () => {
    const res = await send(server, "HEAD", "/artifacts/1.0.0/app.cjs");
    assert.equal(res.status, 200);
    assert.equal(res.body, "");
    assert.equal(res.headers["content-length"], String("console.log('v1');".length));
  });

  it("returns 404 for missing files and directories", async () => {
    assert.equal((await send(server, "GET", "/artifacts/9.9.9/app.cjs")).status, 404);
    assert.equal((await send(server, "GET", "/artifacts")).status, 404);
    assert.equal((await send(server, "GET", "/")).status, 404);
  });

  it("rejects other methods with 405", async () => {
    const res = await send(server, "POST", "/manifest.json");
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, "GET, HEAD");
  });

  for (const attempt of [
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/artifacts/..%2f..%2fsecret.txt",
    "/%2e%2e%5csecret.txt",
    "/manifest.json%00.js",
    "/%E0%A4%A",
  ]) {
    it(`refuses to escape the root: ${attempt}`, async () => {
      const res = await send(server, "GET", attempt);
      assert.equal(res.status, 404);
      assert.doesNotMatch(res.body, /private key material/);
    });
  }

  it("refuses a symlink that points outside the root", { skip: process.platform === "win32" && "symlinks need privileges" }, async () => {
    await symlink(path.join(root, "..", "secret.txt"), path.join(root, "leak.txt"));
    const res = await send(server, "GET", "/leak.txt");
    assert.equal(res.status, 404);
  });
});

describe("update server manifest max age", () => {
  async function serverWith(manifestMaxAgeSeconds?: number): Promise<Server> {
    const root = path.join(await makeTempDir(), "releases");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "manifest.json"), "{}");
    const server = createUpdateServer({
      root,
      log: createLogger({ component: "server", sinks: [] }),
      ...(manifestMaxAgeSeconds === undefined ? {} : { manifestMaxAgeSeconds }),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return server;
  }

  it("defaults to no-cache", async () => {
    assert.equal((await send(await serverWith(), "GET", "/manifest.json")).headers["cache-control"], "no-cache");
  });

  it("allows caches to keep the manifest for the configured time", async () => {
    assert.equal((await send(await serverWith(300), "GET", "/manifest.json")).headers["cache-control"], "public, max-age=300");
  });

  it("treats 0 as no-cache", async () => {
    assert.equal((await send(await serverWith(0), "GET", "/manifest.json")).headers["cache-control"], "no-cache");
  });
});

describe("update server ranges", () => {
  let server: Server;
  before(async () => {
    const root = path.join(await makeTempDir(), "releases");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "app.cjs"), "0123456789");
    server = createUpdateServer({ root, log: createLogger({ component: "server", sinks: [] }) });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  function sendRange(range: string): Promise<RawResponse> {
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path: "/app.cjs", headers: { Range: range } }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("answers bytes=N- with 206 and the rest of the file", async () => {
    const res = await sendRange("bytes=4-");
    assert.equal(res.status, 206);
    assert.equal(res.body, "456789");
    assert.equal(res.headers["content-range"], "bytes 4-9/10");
    assert.equal(res.headers["content-length"], "6");
  });

  it("answers a start past the end with 416", async () => {
    const res = await sendRange("bytes=10-");
    assert.equal(res.status, 416);
    assert.equal(res.headers["content-range"], "bytes */10");
  });

  it("ignores a Range form it does not support and sends the whole file", async () => {
    const res = await sendRange("bytes=0-3");
    assert.equal(res.status, 200);
    assert.equal(res.body, "0123456789");
  });
});

describe("update server fleet stats", () => {
  let server: Server;
  before(async () => {
    const root = path.join(await makeTempDir(), "releases");
    await mkdir(path.join(root, "artifacts", "1.0.0"), { recursive: true });
    await writeFile(path.join(root, "manifest.json"), "{}");
    await writeFile(path.join(root, "artifacts", "1.0.0", "app.cjs"), "x");
    server = createUpdateServer({ root, log: createLogger({ component: "server", sinks: [] }) });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  function get(pathname: string, headers: Record<string, string> = {}): Promise<RawResponse> {
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "GET", path: pathname, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("counts distinct clients by version and target, once each, and ignores everything but manifest requests", async () => {
    await get("/manifest.json", { "X-Nametag-Client": "a", "User-Agent": "nametag/1.0.0 (linux-x64)" });
    await get("/manifest.json", { "X-Nametag-Client": "a", "User-Agent": "nametag/1.0.0 (linux-x64)" });
    await get("/manifest.json", { "X-Nametag-Client": "b", "User-Agent": "nametag/1.1.0 (darwin-arm64)" });
    await get("/artifacts/1.0.0/app.cjs", { "X-Nametag-Client": "c", "User-Agent": "nametag/9.9.9 (plan9-mips)" });
    await get("/manifest.json", { "X-Nametag-Client": "d", "User-Agent": "curl/8" });

    const res = await get("/stats");
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /application\/json/);
    assert.deepEqual(JSON.parse(res.body), {
      clients: 2,
      byVersion: { "1.0.0": 1, "1.1.0": 1 },
      byTarget: { "linux-x64": 1, "darwin-arm64": 1 },
    });
  });

  it("leaves out clients last seen more than 24 hours ago", () => {
    const now = Date.now();
    const old = { version: "1.0.0", target: "linux-x64", lastSeen: now - 25 * 60 * 60 * 1000 };
    const fresh = { version: "1.1.0", target: "linux-x64", lastSeen: now - 60_000 };
    assert.deepEqual(statsFrom(new Map([["old", old], ["fresh", fresh]]), now), { clients: 1, byVersion: { "1.1.0": 1 }, byTarget: { "linux-x64": 1 } });
  });
});

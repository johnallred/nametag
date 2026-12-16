// The update server: a minimal static file server for a release directory laid
// out by `release publish`:
//
//   <root>/manifest.json
//   <root>/artifacts/<version>/app.cjs
//
// It holds no state and has no API, so in production it can be swapped for a
// bucket behind a CDN (ADR-0003). TLS is expected to be terminated in front of it.

import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Logger } from "../shared/log.ts";

export interface UpdateServerOptions {
  /** The release directory to serve. */
  readonly root: string;
  readonly log: Logger;
  /** How long caches may serve the manifest without asking again. 0 means always revalidate. */
  readonly manifestMaxAgeSeconds?: number;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
};

interface ClientSeen {
  readonly version: string;
  readonly target: string;
  readonly lastSeen: number;
}

export function createUpdateServer(options: UpdateServerOptions): Server {
  // In memory only: a restart resets the counts, which is fine for a fleet view.
  const clients = new Map<string, ClientSeen>();
  return createServer((request, response) => {
    handle(request, response, options, clients).catch((error: unknown) => {
      options.log.error("request failed", { url: request.url, error });
      if (!response.headersSent) {
        respond(response, 500);
      } else {
        // Mid-stream failure: cut the connection so the client sees a
        // truncated download, never a "complete" short one.
        response.destroy();
      }
    });
  });
}

async function handle(request: IncomingMessage, response: ServerResponse, { root, log, manifestMaxAgeSeconds = 0 }: UpdateServerOptions, clients: Map<string, ClientSeen>): Promise<void> {
  const started = performance.now();
  response.on("finish", () => {
    log.info("request", {
      method: request.method,
      url: request.url,
      status: response.statusCode,
      ms: Math.round(performance.now() - started),
    });
  });

  if (request.method !== "GET" && request.method !== "HEAD") {
    respond(response, 405, { Allow: "GET, HEAD" });
    return;
  }

  if (new URL(request.url ?? "/", "http://x").pathname === "/stats") {
    respondJson(response, statsFrom(clients, Date.now()));
    return;
  }

  const filePath = await resolveInsideRoot(root, request.url ?? "/");
  const info = filePath === null ? null : await stat(filePath).catch(() => null);
  if (filePath === null || info === null || !info.isFile()) {
    respond(response, 404);
    return;
  }

  rememberClient(request, filePath, clients);

  // Only the manifest gets an ETag: it changes, and everything else is immutable.
  const cacheControl = cacheControlFor(filePath, manifestMaxAgeSeconds);
  const etag = isManifest(filePath) ? `"${info.size}-${Math.round(info.mtimeMs)}"` : undefined;
  if (etag !== undefined && request.headers["if-none-match"] === etag) {
    // Same Cache-Control as a 200: the client keeps asking, it just does not re-download.
    response.writeHead(304, { ETag: etag, "Cache-Control": cacheControl });
    response.end();
    return;
  }

  // Only the open-ended form the client sends: "bytes=N-".
  const start = parseRangeStart(request.headers.range, info.size);
  if (start === "unsatisfiable") {
    respond(response, 416, { "Content-Range": `bytes */${info.size}` });
    return;
  }
  response.writeHead(start === null ? 200 : 206, {
    "Content-Type": CONTENT_TYPES[path.extname(filePath)] ?? "application/octet-stream",
    "Content-Length": info.size - (start ?? 0),
    "Cache-Control": cacheControl,
    "Accept-Ranges": "bytes",
    ...(etag === undefined ? {} : { ETag: etag }),
    ...(start === null ? {} : { "Content-Range": `bytes ${start}-${info.size - 1}/${info.size}` }),
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  await pipeline(createReadStream(filePath, { start: start ?? 0 }), response);
}

/** The start offset of "bytes=N-", null if there is no usable Range header, or "unsatisfiable". */
function parseRangeStart(header: string | undefined, size: number): number | null | "unsatisfiable" {
  const match = /^bytes=(\d+)-$/.exec(header ?? "");
  if (!match) {
    return null;
  }
  const start = Number(match[1]);
  return start >= size ? "unsatisfiable" : start;
}

// The manifest changes with every release, so by default caches must revalidate it.
// With a max age, a CDN can absorb the polling load, at the cost of a release
// taking up to that long to reach every client. Artifacts never change once
// published, so they can be cached forever.
function isManifest(filePath: string): boolean {
  return /^manifest(-[a-z0-9-]+)?\.json$/.test(path.basename(filePath));
}

function cacheControlFor(filePath: string, manifestMaxAgeSeconds: number): string {
  if (isManifest(filePath)) {
    return manifestMaxAgeSeconds > 0 ? `public, max-age=${manifestMaxAgeSeconds}` : "no-cache";
  }
  return "public, max-age=31536000, immutable";
}

/**
 * Maps a request URL to a real file path inside `root`, or returns null.
 *
 * Containment is checked on fully resolved real paths (after percent-decoding
 * and following symlinks), so neither `..` segments in any encoding nor a
 * symlink pointing outside the root can escape it.
 */
export async function resolveInsideRoot(root: string, requestUrl: string): Promise<string | null> {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, "http://localhost").pathname);
  } catch {
    return null; // Malformed percent-encoding.
  }
  if (pathname.includes("\0")) {
    return null;
  }

  const realRoot = await realpath(root);
  const realCandidate = await realpath(path.join(realRoot, pathname)).catch(() => null);
  if (realCandidate === null) {
    return null;
  }
  const relative = path.relative(realRoot, realCandidate);
  const escapes = relative === "" || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative);
  return escapes ? null : realCandidate;
}

/** Records who asked for the manifest, from the headers the app sends. Anything else is ignored. */
function rememberClient(request: IncomingMessage, filePath: string, clients: Map<string, ClientSeen>): void {
  const clientId = request.headers["x-nametag-client"];
  const agent = /^nametag\/(\S+) \((\S+)\)$/.exec(request.headers["user-agent"] ?? "");
  if (typeof clientId === "string" && clientId.length <= 64 && agent && path.basename(filePath) === "manifest.json") {
    clients.set(clientId, { version: agent[1] ?? "unknown", target: agent[2] ?? "unknown", lastSeen: Date.now() });
  }
}

/** Clients seen in the last 24 hours, counted by version and by target. */
export function statsFrom(clients: ReadonlyMap<string, ClientSeen>, now: number): { clients: number; byVersion: Record<string, number>; byTarget: Record<string, number> } {
  const byVersion: Record<string, number> = {};
  const byTarget: Record<string, number> = {};
  let total = 0;
  for (const seen of clients.values()) {
    if (now - seen.lastSeen > 24 * 60 * 60 * 1000) {
      continue;
    }
    total += 1;
    byVersion[seen.version] = (byVersion[seen.version] ?? 0) + 1;
    byTarget[seen.target] = (byTarget[seen.target] ?? 0) + 1;
  }
  return { clients: total, byVersion, byTarget };
}

function respondJson(response: ServerResponse, body: unknown): void {
  const text = `${JSON.stringify(body)}\n`;
  response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  response.end(text);
}

function respond(response: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
  response.end(`${status}\n`);
}

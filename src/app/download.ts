// Bounded, verified HTTP reads. The server is untrusted (ADR-0004), so every
// read has a size cap and a timeout, and a downloaded artifact is checked
// against the size and hash from the signed manifest before anyone uses it.

import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { assertAllowedUpdateUrl } from "../shared/url-policy.ts";

export type Fetch = typeof fetch;

/** A non-2xx answer. `retryAfterMs` is the server's own request for how long to wait. */
export class HttpError extends Error {
  override name = "HttpError";
  readonly status: number;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface FetchOptions {
  readonly fetch: Fetch;
  readonly signal: AbortSignal;
  /** Extra request headers, for example client identification. */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface TextResponse {
  readonly status: number;
  /** Empty on a 304. */
  readonly text: string;
  readonly etag: string | undefined;
}

/** GETs a URL and returns its body as text, refusing bodies over `maxBytes`. */
export async function fetchTextLimited(url: URL, maxBytes: number, options: FetchOptions, headers: Record<string, string> = {}): Promise<TextResponse> {
  const response = await get(url, options, headers);
  const etag = response.headers.get("etag") ?? undefined;
  if (response.status === 304 || response.body === null) {
    return { status: response.status, text: "", etag };
  }
  const body = response.body as ReadableStream<Uint8Array>;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of Readable.fromWeb(body)) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) {
      throw new Error(`response from ${url.href} exceeds ${maxBytes} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  return { status: response.status, text: Buffer.concat(chunks).toString("utf8"), etag };
}

export interface ExpectedArtifact {
  readonly size: number;
  readonly sha256: string;
}

/** The bytes are wrong (too long, too short or the wrong hash). Unlike a dropped connection, this is not worth resuming. */
export class VerificationError extends Error {
  override name = "VerificationError";
}

/**
 * Streams `url` into `destination` and verifies it. On any failure the
 * partial file is removed and the error rethrown, so `destination` exists
 * afterwards only if it holds exactly the expected bytes.
 *
 * If a previous attempt left a shorter partial file, ask the server for the
 * rest. A network error keeps the partial bytes; a verification failure deletes them.
 */
const PROGRESS_STEP_PERCENT = 25;

export async function downloadVerified(
  url: URL,
  destination: string,
  expected: ExpectedArtifact,
  options: FetchOptions,
  onProgress?: (percent: number) => void,
): Promise<void> {
  const hash = createHash("sha256");
  let received = 0;
  let nextMilestone = PROGRESS_STEP_PERCENT;
  try {
    const kept = await partialSize(destination, expected.size);
    const response = await get(url, options, kept > 0 ? { Range: `bytes=${kept}-` } : {});
    let flags = "w";
    if (kept > 0 && response.status === 206) {
      // The hash must cover the whole file, so feed it the bytes we already have.
      hash.update(await readFile(destination));
      received = kept;
      flags = "a";
    } // On a plain 200 the server ignored Range: start over (flags "w" truncates).

    // Count and hash in flight, aborting the moment the server sends more
    // than the manifest promised, rather than filling the disk first.
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > expected.size) {
          callback(new VerificationError(`artifact exceeds its declared size of ${expected.size} bytes`));
          return;
        }
        hash.update(chunk);
        // A `while`, not an `if`: one big chunk can cross several milestones,
        // and each should still be reported exactly once.
        while (nextMilestone <= 100 && (received * 100) / expected.size >= nextMilestone) {
          try {
            onProgress?.(nextMilestone);
          } catch {
            // Progress is a courtesy. A throwing callback must never fail a download
            // that is otherwise good.
          }
          nextMilestone += PROGRESS_STEP_PERCENT;
        }
        callback(null, chunk);
      },
    });
    const body = response.body as ReadableStream<Uint8Array>;
    await pipeline(Readable.fromWeb(body), meter, createWriteStream(destination, { flags, flush: true }), { signal: options.signal });

    if (received !== expected.size) {
      throw new VerificationError(`artifact is ${received} bytes, expected ${expected.size}`);
    }
    const actual = hash.digest("hex");
    if (actual !== expected.sha256) {
      throw new VerificationError(`artifact sha256 ${actual} does not match the signed manifest (${expected.sha256})`);
    }
  } catch (error) {
    // Keep the partial file for a retry unless the content itself was wrong.
    if (error instanceof VerificationError) {
      await rm(destination, { force: true });
    }
    throw error;
  }
}

/** Size of a usable partial file, or 0 (and the file removed) if there is none or it is not shorter than expected. */
async function partialSize(destination: string, expectedSize: number): Promise<number> {
  const info = await stat(destination).catch(() => null);
  if (info === null) {
    return 0;
  }
  if (info.size >= expectedSize) {
    await rm(destination, { force: true });
    return 0;
  }
  return info.size;
}

async function get(url: URL, { fetch, signal, headers: base }: FetchOptions, headers: Record<string, string> = {}): Promise<Response> {
  assertAllowedUpdateUrl(url, "update URL");
  // Node's fetch has no cache of its own, but proxies and CDNs in between do;
  // ask them to revalidate so a new manifest is seen promptly.
  const response = await fetch(url, { signal, headers: { "Cache-Control": "no-cache", ...base, ...headers } });
  // fetch follows redirects; make sure we didn't end up somewhere the policy forbids.
  if (response.url) {
    assertAllowedUpdateUrl(new URL(response.url), "redirect target");
  }
  // 304 is not "ok" to fetch, but it is the answer we asked for.
  if (!response.ok && response.status !== 304) {
    await response.body?.cancel();
    throw new HttpError(`GET ${url.href} failed: HTTP ${response.status}`, response.status, parseRetryAfter(response.headers.get("retry-after")));
  }
  if (!response.body && response.status !== 304) {
    throw new Error(`GET ${url.href} returned no body`);
  }
  return response;
}

/** Retry-After in seconds. The HTTP-date form is ignored; the client just uses its normal backoff. */
function parseRetryAfter(value: string | null): number | undefined {
  const seconds = value === null ? Number.NaN : Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

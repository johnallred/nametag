import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { downloadVerified } from "../../src/app/download.ts";
import { makeTempDir } from "../helpers.ts";

const BODY = Buffer.from("x".repeat(1000));
const expected = { size: BODY.length, sha256: createHash("sha256").update(BODY).digest("hex") };
const URL_ = new URL("http://localhost:8080/app.cjs");

/** Serves BODY in `chunks` equal pieces. */
function fakeFetch(chunks: number): typeof fetch {
  return async () => {
    const size = BODY.length / chunks;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunks; i++) {
          controller.enqueue(BODY.subarray(i * size, (i + 1) * size));
        }
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  };
}

describe("downloadVerified progress", () => {
  it("reports 25, 50, 75 and 100 once each, in order", async () => {
    const dest = path.join(await makeTempDir(), "app.cjs");
    const seen: number[] = [];
    await downloadVerified(URL_, dest, expected, { fetch: fakeFetch(10), signal: new AbortController().signal }, (percent) => seen.push(percent));
    assert.deepEqual(seen, [25, 50, 75, 100]);
  });

  it("reports every milestone even when one chunk crosses several", async () => {
    const dest = path.join(await makeTempDir(), "app.cjs");
    const seen: number[] = [];
    await downloadVerified(URL_, dest, expected, { fetch: fakeFetch(1), signal: new AbortController().signal }, (percent) => seen.push(percent));
    assert.deepEqual(seen, [25, 50, 75, 100]);
  });

  it("still succeeds when the progress callback throws", async () => {
    const dest = path.join(await makeTempDir(), "app.cjs");
    await downloadVerified(URL_, dest, expected, { fetch: fakeFetch(4), signal: new AbortController().signal }, () => {
      throw new Error("boom");
    });
    assert.equal((await readFile(dest)).length, BODY.length);
  });
});

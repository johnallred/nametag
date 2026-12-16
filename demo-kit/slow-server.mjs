import http from "node:http";
import { createReadStream, statSync } from "node:fs";
import path from "node:path";

const root = path.resolve(process.argv[2] ?? "practice/releases");
const bytesPerSecond = Number(process.argv[3] ?? 200_000);

http.createServer((req, res) => {
  const file = path.join(root, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  let size;
  try { size = statSync(file).size; } catch { res.writeHead(404).end(); return; }

  const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
  const start = match ? Number(match[1]) : 0;
  console.log(`${req.method} ${req.url} range=${req.headers.range ?? "none"}`);
  if (start >= size) { res.writeHead(416, { "content-range": `bytes */${size}` }).end(); return; }
  const headers = { "content-length": size - start, "accept-ranges": "bytes" };
  if (match) {
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${size - 1}/${size}` });
  } else {
    res.writeHead(200, headers);
  }
  const stream = createReadStream(file, { start, highWaterMark: bytesPerSecond / 10 });
  stream.on("data", (chunk) => { stream.pause(); res.write(chunk); setTimeout(() => stream.resume(), 100); });
  stream.on("end", () => res.end());
  res.on("close", () => stream.destroy());
}).listen(8080, "127.0.0.1", () => console.log(`slow server on 8080 at ${bytesPerSecond} bytes/s`));

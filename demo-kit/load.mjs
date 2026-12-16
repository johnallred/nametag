const url = process.argv[2] ?? "http://127.0.0.1:8080/manifest.json";
const concurrency = Number(process.argv[3] ?? 50);
const seconds = Number(process.argv[4] ?? 5);
const latencies = [];
let errors = 0;
const end = Date.now() + seconds * 1000;

async function worker() {
  while (Date.now() < end) {
    const start = performance.now();
    try {
      const response = await fetch(url);
      await response.arrayBuffer();
      if (!response.ok) errors++;
    } catch {
      errors++;
    }
    latencies.push(performance.now() - start);
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));
latencies.sort((a, b) => a - b);
const at = (q) => latencies[Math.floor(latencies.length * q)].toFixed(1);
console.log(`${latencies.length} requests in ${seconds}s = ${Math.round(latencies.length / seconds)} per second, errors ${errors}, p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, p99 ${at(0.99)} ms`);

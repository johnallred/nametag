# Delivery tolerates bad networks, busy servers and busy apps

Clients run on laptops that sleep, go offline and sit behind slow links, and a fleet
that polls together can overwhelm a small server. An update must arrive intact or not
at all, and must never interrupt the user.

## Decision

**Polling**
- Each poll interval is randomized by up to 10% either way so clients spread out. The first check waits
  `NAMETAG_FIRST_CHECK_DELAY_SECONDS` (default 10) so startup and probation settle.
- Manifest requests are conditional (`If-None-Match`). An unchanged manifest costs a
  304 with no body, and the app reuses the release it already verified.
- A failed check backs off from `NAMETAG_RETRY_BASE_SECONDS` (default 60), doubling up
  to the poll interval, and is logged with a consecutive-failure count. A server
  `Retry-After` is honored. Going offline is logged once, and "back online" once.

**Downloads**
- Bytes go to `<version>.partial`, are hashed and size-checked against the signed
  manifest, and only then renamed into place. A partial file is never run.
- An interrupted download resumes with a `Range` request when the server supports it,
  and starts over when it does not. Up to three attempts per download.
- Progress is logged every quarter of the file.
- Free disk space is checked first. A low-disk check skips the download and logs why.
- The final rename retries briefly, because Windows refuses to replace a file that
  antivirus or an indexer has open.
- Per-platform builds are picked by platform key; a release with no build for this
  platform is declined without error.

**Applying**
- A staged version waits until the app says it is idle (`waitUntilSafe`), for at most
  `NAMETAG_MAX_DEFER_SECONDS` (default 15 minutes), then switches anyway.
- The switch is a graceful shutdown: the app gets a signal and a deadline
  (`NAMETAG_SHUTDOWN_TIMEOUT_MS`), saves state, and exits; the launcher then starts the
  new version. Fields written by a newer version are kept when an older one saves.
- A second launcher on the same data folder refuses to start (single-instance lock). A
  read-only data folder fails with a clear message instead of a stack trace.
- On startup the launcher deletes interrupted partials and temp files, and installed
  versions other than the current and the previous one (kept for rollback). While
  running, it prunes versions older than the current one, and never touches a newer
  staged version or a download in progress.

**Server**
- The server is static files plus `/stats`. Manifests are `no-cache` with an ETag by
  default. `--manifest-max-age <seconds>` lets a CDN reuse them.
- Clients send their install ID and version with manifest requests unless
  `NAMETAG_TELEMETRY=off`. The server keeps counts in memory only, by version and
  platform, and serves them at `/stats`. A restart resets them.

## Why

Every piece is local and fails safe. The worst case is that an update arrives late.

## Limits

- Resume depends on the server honoring `Range`. A CDN in front must too.
- `/stats` counts installs seen since the server started; it is not durable analytics.
- Telemetry is on by default and opt-out. Change that default before shipping to
  anyone but yourself.

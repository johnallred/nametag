# The launcher updates itself, staged by the app and swapped by the launcher

The launcher is versioned separately from the app (ADR-0002) and used to be the one part
that could never change after install. A launcher bug meant a manual reinstall.

## Decision

1. **The signed manifest may list launcher builds.** `launchers` maps a platform key to
   `{ version, url, size, sha256 }`. The release tool stores them at
   `launchers/<version>/<platform>/nametag[.exe]` and carries them forward into later
   releases, so an app-only release does not drop them.
2. **The app downloads and verifies, the launcher swaps.** Following ADR-0005 the app does
   the network work. It fetches a strictly newer launcher with the same hash and size
   checks as app artifacts, parks it in `launcher-staged/`, and sends
   `{ type: "launcher-staged", version }` over IPC once it is idle. This runs on every
   poll, whether or not the app release itself is newer.
3. **The launcher treats the message as a claim, not a command.** It acts only when the
   app is the current, healthy instance, the version is well formed and strictly newer
   than the running launcher, it has not been tried before, and a staged file for it
   exists. The path comes from the version, never from the message.
4. **The swap keeps a way back.** Copy the staged file to `nametag.new` beside the
   target (rename cannot cross volumes), mark it executable, rename `nametag` to
   `nametag.old`, then `nametag.new` to `nametag`. If the second rename fails, the first
   is undone. The attempt is recorded in `launcher-updates.json` before the swap.
5. **Restart.** The launcher stops the app, releases the lock, starts the new launcher
   detached and exits. On startup the new launcher deletes `nametag.old` and any stale
   staged files.
6. **Only the real executable is replaced.** The swap runs only when the launcher is the
   Node SEA binary, so running from plain `node` never overwrites `node`.

## Why

- No new trust: same signature, hash and size checks, same download code.
- A lying or confused app cannot make the launcher run an arbitrary file or downgrade.
- The "tried" list stops a mislabeled build that reports an older version from looping.
- An old app sending the message to an old launcher is harmless; unknown IPC is ignored.

## Known limits

- Launchers built before this change cannot act on the message. The first self-update
  needs one manual install of a launcher that has this code.
- There is no watchdog for a new launcher that swaps in but will not start. The previous
  file stays as `nametag.old` until the new launcher runs, so recovery is manual.
- Windows (a running exe can be renamed but not overwritten) and macOS (signing and
  notarization of the new binary) behavior is designed for but was not tested here.
- A read-only install folder makes the swap fail; it is logged and the launcher keeps running.
- CLI: `release publish --launcher-target <platform>=<file> --launcher-version <v>`.

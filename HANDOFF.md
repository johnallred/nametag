# HANDOFF (updated 2026-12-15)

## Done
- Core: signed manifests, launcher with probation and rollback, app-side updater, static
  server, release CLI (keygen, publish, refresh, verify), GitHub workflows, CI on 3 OSes.
- 24 onsite features (channels, rollout, pin, mandatory, resume, ETag, jitter, idle wait,
  per-platform builds, prune, graceful shutdown, verify, /stats, and more) merged to main.
- Launcher self-update (ADR-0007): staged by the app, swapped by the launcher. 292 tests
  pass; a live run took launcher 1.1.0 to 1.2.0 on Linux.
- Docs: README (features, command reference), DESIGN.md, ADR-0007 to 0009.

## Failed / not verified
- GitHub workflows have never run (nothing on GitHub when written). gh flags unverified.
- Launcher self-update on Windows (rename of a running exe) and macOS (signing) is untested.
- No watchdog if a new launcher swaps in but will not start; recovery is manual
  (nametag.old is kept until the new launcher runs).
- Telemetry is on by default (opt-out). Reconsider before real users.

## Next, and why
1. Push main and run the Release workflow, then tag v1.1.0 and confirm a client updates.
2. Try launcher self-update on a Mac and a Windows machine before relying on it.
3. Add a watchdog: old launcher waits for the new one to report healthy, else swaps back.
4. Decide on a fresh key pair for the public repo (keys/ is gitignored).

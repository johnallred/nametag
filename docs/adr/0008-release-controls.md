# Releases carry controls: channels, staged rollout, pins and mandatory minimums

A signed release is an all-or-nothing push to every client unless the manifest can say
more. Operators need ways to test a build on a few clients, stop a bad build, and
force a security fix, all without trusting anything the server could forge.

## Decision

The signed manifest and a few client settings decide whether a client takes a release.
`evaluateRelease` checks in this order and reports the first reason it says no:

1. **expired**: `expiresAt` has passed.
2. **wrong-channel**: `channel` must match the client's channel (`NAMETAG_CHANNEL`,
   default `stable`). Publish with `--channel beta` to feed testers only.
3. **not-in-rollout**: `rolloutPercent` (0 to 100) is compared with a stable bucket
   computed from the install's random ID and the release version. A client in the first
   N buckets takes it. Raising the percentage and re-signing widens the rollout, and an
   install never flips back out as the number grows.
4. **not-newer**: never downgrade because a server said so (ADR-0004).
5. **known-bad**: versions the launcher rolled back from (ADR-0006) are never retried.
6. **pinned**: a client with `NAMETAG_PINNED_VERSION` (or `pinnedVersion` in
   `config.json`) will not move above it. This is the per-client kill switch.
7. **launcher-too-old** and **no-artifact-for-platform**: the release needs a newer
   launcher, or has no build for this OS and CPU (`--target <platform>=<file>`).

**Mandatory updates.** `minVersion` (`--min-version`) is signed into the release. A
client older than it is "mandatory": it skips the pin check and logs a warning, so an
operator can force a security fix past pinned clients. `minVersion` may not be newer
than the release itself.

**Launcher releases** (ADR-0007) are outside this order. The app offers a newer launcher
on every poll, whether or not the app release is accepted.

## Why

- Everything that decides "should I take this" is either signed or local, so a
  compromised server cannot widen a rollout, change channels or lift a pin.
- Bucketing by install ID and version spreads a rollout across installs without the
  server tracking anyone, and a different release gets a different set of early clients.
- Order matters for diagnosis: the logged reason names the first gate that failed.

## Consequences

- Clients without a stored install ID get one on first use (`client-id`); it identifies
  an install, not a person.
- A pin is local and unsigned by design: whoever controls the machine controls it.
- `release refresh` re-signs the latest manifest, keeping `rolloutPercent` unless
  `--rollout` changes it.

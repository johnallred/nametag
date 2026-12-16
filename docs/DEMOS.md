# Try each feature: 25 demos

Every feature in nametag can be run and watched on your own machine, with a local server and a local client. Each demo opens with what it shows, then **Run** (the exact steps), **Look at** (the log lines or output to look for) and **Where to look** (which terminal).

These demos assume macOS or Linux (they use `pkill`, `chmod` and `tail -F`). The helper files are in [demo-kit/](../demo-kit/); nothing in them ships in the product.

## Contents

- [Setup, once](#setup-once)

**Start here: the basics**

- [A. See it run: install, then update](#a-see-it-run-install-then-update)
- [B. State survives an update](#b-state-survives-an-update)
- [C. Run it without the launcher](#c-run-it-without-the-launcher)
- [D. Change a setting with config.json](#d-change-a-setting-with-configjson)

**Demos 1 to 12**

- [1. Roll back a crash loop](#1-roll-back-a-crash-loop)
- [2. Survive an interrupted download](#2-survive-an-interrupted-download)
- [3. Reject a bad signature](#3-reject-a-bad-signature)
- [4. Replace a file that is in use (Windows behavior)](#4-replace-a-file-that-is-in-use-windows-behavior)
- [5. Retry with backoff](#5-retry-with-backoff)
- [6. Download progress](#6-download-progress)
- [7. Staged rollout](#7-staged-rollout)
- [8. Release channels](#8-release-channels)
- [9. Pin a version (kill switch)](#9-pin-a-version-kill-switch)
- [10. Mandatory update beats a pin](#10-mandatory-update-beats-a-pin)
- [11. Resume a download](#11-resume-a-download)
- [12. Cheap polling with ETag and 304](#12-cheap-polling-with-etag-and-304)

**Demos 13 to 25**

- [13. Spread the load with jitter](#13-spread-the-load-with-jitter)
- [14. Wait until the app is idle](#14-wait-until-the-app-is-idle)
- [15. Different builds per platform](#15-different-builds-per-platform)
- [16. Fail clearly when the data folder is not writable](#16-fail-clearly-when-the-data-folder-is-not-writable)
- [17. One launcher per install](#17-one-launcher-per-install)
- [18. Offline, then back online](#18-offline-then-back-online)
- [19. Keep fields a newer version added](#19-keep-fields-a-newer-version-added)
- [20. Clean up old versions](#20-clean-up-old-versions)
- [21. Graceful shutdown](#21-graceful-shutdown)
- [22. A verify command for CI](#22-a-verify-command-for-ci)
- [23. Fleet stats](#23-fleet-stats)
- [24. How much load can the server take](#24-how-much-load-can-the-server-take)
- [25. The launcher updates itself](#25-the-launcher-updates-itself)

- [Not shown live](#not-shown-live)

## Setup, once

```sh
git clone <this repository> && cd nametag
bash demo-kit/setup.sh
```

The script installs dependencies if needed, copies the helpers into a git-ignored `practice/` folder, creates signing keys in `keys/` if you have none, and builds the launcher into `dist/launcher/`.

Use four terminals with fixed roles. In each, run `source practice/env.sh` once.

| Terminal | Role | Command |
|---|---|---|
| T1 | server | `npm run server -- --root practice/releases` |
| T2 | client | `client` |
| T3 | logs | `tail -F practice/client/logs/app.log practice/client/logs/launcher.log` |
| T4 | your commands | `ship`, `fresh`, `npm run release -- ...` |

Helpers from `env.sh`: `build_app 1.0.1` builds a version; `ship 1.0.1` builds and publishes it; `fresh 1.0.0` wipes the scratch world, publishes 1.0.0 and installs it; `client` runs the installed client polling every 2 seconds; `ship_big` publishes a padded version for slow-download demos; `install_n` and `run_n` make and run numbered clients; `stopall` stops every server and client the demos started.

Every demo that starts with `fresh 1.0.0` resets the scratch world itself. Between demos, press Ctrl+C in T1 and T2 or run `stopall` in T4.

Three tiny apps are copied into `practice/`: `broken.cjs` (dies at startup), `crashy.cjs` (healthy for 6 seconds, then exits) and `stuck.cjs` (ignores shutdown requests). `slow-server.mjs` serves releases slowly so downloads can be watched or interrupted, and `load.mjs` is a small load generator.

## Start here: the basics

Run these four first. They show the product working normally, before any of the special cases.

### A. See it run: install, then update

This is the whole product in one loop. A client is installed at 1.0.0 and polls a server. I publish 1.0.1, and the client downloads it, verifies it against the signed manifest, switches over in a fraction of a second and keeps going.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log practice/client/logs/launcher.log
# T2:
client
# T4: after a couple of ticks, publish the next version
ship 1.0.1
# T4, a few seconds later:
cat practice/client/current; ls practice/client/versions     # 1.0.1, then 1.0.0 and 1.0.1
```

**Look at:** `tick` lines on version 1.0.0 and a `no update` line every 2 seconds. After `ship`, in order: `downloading release`, four `download progress` lines, `download verified`, `update staged`, then `switching version` from 1.0.0 to 1.0.1, `shutting down`, `stopped`, `app starting` with `probation` true, `app healthy` and `handoff complete` with `downtimeMs` (tens of milliseconds). About 30 seconds later `new version confirmed` ends probation.

**Where to look:** T3 (the log tail), then T4 for the `cat` and `ls`.

### B. State survives an update

The program has a tick counter. An update must not reset it.

```sh
# T4, right after demo A finishes (the client is still running):
cat practice/client/app-state.json
```

**Look at:** in T3, the `stopped` line for 1.0.0 shows its final `ticks`, the `started` line for 1.0.1 shows the same `ticks`, and the next `tick` is one higher. The `cat` shows the saved count.

**Where to look:** T3 (scroll back to the switch), then T4.

### C. Run it without the launcher

The app only updates itself when a launcher is supervising it. Run on its own it is just the ticker, which is how you develop it.

```sh
# T4 (stop the client in T2 first, or use a different terminal)
NAMETAG_DATA_DIR=practice/plain-data node src/app/main.ts
# Ctrl+C after a few ticks
```

**Look at:** `updates disabled` with reason `not started by the launcher`, the `started` line showing `"updates":"disabled"`, and ticks every 5 seconds.

**Where to look:** the terminal you ran it in.

### D. Change a setting with config.json

Operators can tune a client with a small file in its data folder, with no rebuild. A bad value is logged and skipped. It never stops the program.

```sh
# T4
source practice/env.sh; fresh 1.0.0
echo '{"tickIntervalMs": 1000, "pollIntervalSeconds": "oops"}' > practice/client/config.json
# T2:
client
# stop with Ctrl+C when done, then
rm practice/client/config.json
```

**Look at:** a `warn` line `ignoring invalid setting` naming `pollIntervalSeconds` and its source `config.json`, then `tick` lines once a second instead of every 5. Settings come from, in order, an environment variable, then `config.json`, then the built-in default.

**Where to look:** T2 (the client output).

## Demos 1 to 12

### 1. Roll back a crash loop

A new version that dies at startup is rolled back and remembered as bad. One that passes the health check and then keeps crashing is now rolled back too.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log practice/client/logs/launcher.log
# T2:
NAMETAG_PROBATION_MS=3000 client
# T4: publish a version that dies at startup
npm run release -- publish --artifact practice/broken.cjs --version 1.0.1 --key keys/signing.key --root practice/releases
```

**Look at:** `switching version`, then `new version failed probation; rolling back`, then 1.0.0 starting again, then `no update` with reason `known-bad`.

**Where to look:** T3 (the log tail). Every line named above is in it.

Second half, in the same terminals:

```sh
# T4 (stop T2 first with Ctrl+C)
fresh 1.0.0
# T2:
NAMETAG_PROBATION_MS=3000 client
# T4: healthy for 6 seconds, then exits
npm run release -- publish --artifact practice/crashy.cjs --version 1.0.1 --key keys/signing.key --root practice/releases
```

**Look at:** two `app stopped unexpectedly; restarting` lines, then `new version failed probation; rolling back` with failure `crash loop`, and `cat practice/client/current` printing `1.0.0`.

**Where to look:** T3 (the log tail) for the log lines, T4 for the `cat`.

### 2. Survive an interrupted download

A half-written download can never be mistaken for a real version. It sits in a `.partial` folder that is deleted on the next start.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: node practice/slow-server.mjs practice/releases 200000
# T3: tail -F practice/client/logs/app.log practice/client/logs/launcher.log
# T2:
client
# T4: publish a 5 MB version
ship_big 1.0.1 5000000
# when T3 shows "downloading release", cut the power:
pkill -9 -f 'client/nametag'
ls practice/client/versions        # 1.0.0 and 1.0.1.partial
# T2: start it again
client
```

**Look at:** `1.0.1.partial` on disk after the kill, then after the restart the download runs again and `update staged` appears. The stale lock from the killed launcher is cleared because its process is gone.

**Where to look:** T4 for `ls` after the kill, T3 for the log lines after the restart.

### 3. Reject a bad signature

The client trusts only the public key baked into its build. The server is untrusted.

```sh
# T4
source practice/env.sh; fresh 1.0.0; ship 1.0.1
# tamper with the signed manifest
node -e 'const fs=require("fs");const p="practice/releases/manifest.json";const m=JSON.parse(fs.readFileSync(p,"utf8"));m.signed=m.signed.replace("1.0.1","9.9.9");fs.writeFileSync(p,JSON.stringify(m))'
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log practice/client/logs/launcher.log
# T2:
client
```

**Look at:** `update check failed` at error level with `manifest signature is invalid`, and the app still ticking on 1.0.0. Then show a validly signed manifest from the wrong key:

```sh
npm run release -- keygen --out practice/otherkeys
npm run release -- publish --artifact practice/app-1.0.1.cjs --version 1.0.2 --key practice/otherkeys/signing.key --root practice/releases
```

It is rejected too. To clear the tampered manifest, delete `practice/releases/manifest.json` (publishing refuses to build on a tampered one).

**Where to look:** T3 (the log tail), the error line.

### 4. Replace a file that is in use (Windows behavior)

On Windows a running file cannot be overwritten, so the swap renames the old file aside first. macOS and Linux allow a direct overwrite, so this shows the mechanism only.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T2: client
# T3: watch the folder and pointer
while true; do clear; ls practice/client/versions; cat practice/client/current; echo; sleep 0.5; done
# T4
ship 1.0.1
```

**Look at:** `1.0.0` untouched while `1.0.1.partial` becomes `1.0.1`, and `current` changing only at the switch. Then the helper:

```sh
echo old > practice/target.txt; echo new > practice/target.new
node --input-type=module -e 'import { replaceRunningFile } from "./src/shared/fs.ts"; await replaceRunningFile("practice/target.txt", "practice/target.new")'
cat practice/target.txt; cat practice/target.txt.old
```

**Look at:** `target.txt` now says `new`, and `target.txt.old` says `old`. The failure path is proven by the unit test.

**Where to look:** T3 for the folder watcher, then T4 for the `cat` output.

### 5. Retry with backoff

A failing check retries with exponential backoff and jitter, and the app keeps running on the current version.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T3: tail -F practice/client/logs/app.log
# T2 (server NOT running):
NAMETAG_POLL_INTERVAL_SECONDS=60 NAMETAG_RETRY_BASE_SECONDS=1 client
# after about 30 seconds, T1:
npm run server -- --root practice/releases
```

**Look at:** `update check failed` lines with `consecutiveFailures` 1, 2, 3 and `retryInMs` near 1000, 2000, 4000, 8000 (each within about 10 percent). After the server starts, `no update` appears.

**Where to look:** T3 (app.log tail).

### 6. Download progress

Progress is logged at 25, 50, 75 and 100 percent, never more often.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: node practice/slow-server.mjs practice/releases 200000
# T3: tail -F practice/client/logs/app.log
# T2: client
# T4:
ship_big 1.0.1 5000000
```

**Look at:** `downloading release`, four `download progress` lines about 6 seconds apart, then `download verified` with its time, then `update staged`.

**Where to look:** T3 (app.log tail).

### 7. Staged rollout

The publisher sets a percentage. Each client hashes its own ID into a bucket, so the same client always gets the same answer, and widening the percentage never un-updates anyone.

```sh
# T4
source practice/env.sh
rm -rf practice/releases practice/client* && mkdir -p practice/releases
ship 1.0.0; install_n a b c d e
# T1: npm run server -- --root practice/releases
# T2: start five clients in the background
for n in a b c d e; do run_n $n > practice/client-$n.out 2>&1 & done
# T4: publish to 40 percent
build_app 1.0.1
npm run release -- publish --artifact practice/app-1.0.1.cjs --version 1.0.1 --key keys/signing.key --root practice/releases --rollout 40
sleep 10; grep -l "update staged" practice/client-*/logs/app.log | wc -l     # about 2 of 5
# widen to everyone without publishing again
npm run release -- refresh --root practice/releases --key keys/signing.key --rollout 100
sleep 10; grep -l "update staged" practice/client-*/logs/app.log | wc -l     # 5 of 5
pkill -TERM -f 'practice/client-./nametag'
```

**Look at:** `no update` with reason `not-in-rollout` in the held-back clients, and the count only ever going up.

**Where to look:** T4 for the counts. For the held-back clients, run `grep -h not-in-rollout practice/client-*/logs/app.log | head -3`.

### 8. Release channels

Beta and stable have separate manifests, signed the same way. Promoting is publishing the same artifact to stable.

```sh
# T4
source practice/env.sh
rm -rf practice/releases practice/client* && mkdir -p practice/releases
ship 1.0.0
npm run release -- publish --artifact practice/app-1.0.0.cjs --version 1.0.0 --key keys/signing.key --root practice/releases --channel beta
install_n a b
# T1: npm run server -- --root practice/releases
# T2: stable client      T3: beta client
run_n a
NAMETAG_CHANNEL=beta run_n b
# T4: publish 1.0.1 to beta only
build_app 1.0.1
npm run release -- publish --artifact practice/app-1.0.1.cjs --version 1.0.1 --key keys/signing.key --root practice/releases --channel beta
```

**Look at:** only the beta client switches. Then promote:

```sh
npm run release -- publish --artifact practice/app-1.0.1.cjs --version 1.0.1 --key keys/signing.key --root practice/releases
ls practice/releases     # manifest.json and manifest-beta.json side by side
```

The stable client now switches too.

**Where to look:** T2 (stable client) and T3 (beta client).

### 9. Pin a version (kill switch)

A client can be held on a version. There is no downgrade; the fix for a bad release is to ship the last good code as a newer version.

```sh
# T4
source practice/env.sh
rm -rf practice/releases practice/client* && mkdir -p practice/releases
ship 1.0.0; install_n a b
# T1: npm run server -- --root practice/releases
# T2: free client       T3: pinned client
run_n a
NAMETAG_PINNED_VERSION=1.0.0 run_n b
# T4:
ship 1.0.1
```

**Look at:** client A switches to 1.0.1; client B logs `no update` with reason `pinned` every poll. Then `ship 1.0.2` as the roll-forward fix: A moves to 1.0.2, B is untouched.

**Where to look:** T2 (free client) and T3 (pinned client).

### 10. Mandatory update beats a pin

A signed minimum version overrides a pin, so a security fix cannot be blocked.

```sh
# T4
source practice/env.sh
rm -rf practice/releases practice/client* && mkdir -p practice/releases
ship 1.0.0; install_n a
# T1: npm run server -- --root practice/releases
# T2: a pinned client
NAMETAG_PINNED_VERSION=1.0.0 run_n a
# T4: an ordinary release is held back
ship 1.0.1
# now the security release
build_app 1.0.2
npm run release -- publish --artifact practice/app-1.0.2.cjs --version 1.0.2 --key keys/signing.key --root practice/releases --min-version 1.0.2
```

**Look at:** `no update` with reason `pinned` for 1.0.1, then a `mandatory update` warning, `update staged`, and the switch to 1.0.2 despite the pin.

**Where to look:** T2 (the pinned client's output).

### 11. Resume a download

An interrupted download resumes from the byte it reached, and the hash covers the whole file, so a corrupted prefix cannot slip through.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: node practice/slow-server.mjs practice/releases 200000
# T3: tail -F practice/client/logs/app.log
# T2: client
# T4:
ship_big 1.0.1 5000000
# about 10 seconds in (roughly 40 percent): Ctrl+C the server in T1, wait 3 seconds, start it again
```

**Look at:** `download interrupted; will resume` with an offset, then in T1 a second request line with `range=bytes=<offset>-` instead of `range=none`, then `update staged`. If the offset is 0, you interrupted too early.

**Where to look:** T3 for the client lines, T1 for the server request lines.

### 12. Cheap polling with ETag and 304

The manifest is the only thing polled, so the server answers 304 when it has not changed.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T4:
curl -i http://127.0.0.1:8080/manifest.json | head -12                          # note the ETag
curl -i -H 'If-None-Match: "<paste the etag>"' http://127.0.0.1:8080/manifest.json | head -8   # 304, no body
# T2: client
# T4 later:
ship 1.0.1
```

**Look at:** in T1 the first poll is a 200 and every later poll is a 304 (the client's own `no update` line looks the same either way). After `ship 1.0.1` the next request is a 200 with a new ETag and the client updates.

**Where to look:** T1 (server request lines).

## Demos 13 to 25

### 13. Spread the load with jitter

Clients that start together must not poll together, or the server sees a spike. A random first-check spread and a `Retry-After` header are both honored.

```sh
# T4
source practice/env.sh
rm -rf practice/releases practice/client* && mkdir -p practice/releases
ship 1.0.0; install_n 1 2 3 4 5 6 7 8 9 10
# T1: npm run server -- --root practice/releases
# T2: start all ten at once, polling every 20 seconds
for n in 1 2 3 4 5 6 7 8 9 10; do NAMETAG_POLL_INTERVAL_SECONDS=20 run_n $n > /dev/null 2>&1 & done
sleep 25
for n in 1 2 3 4 5 6 7 8 9 10; do
  grep -m1 'no update' practice/client-$n/logs/app.log | sed -E 's/.*"time":"([^"]+)".*/\1/'
done | sort
pkill -TERM -f 'practice/client-[0-9]*/nametag'
```

**Look at:** the ten first-check timestamps spread across about 20 seconds instead of landing within one second. Say that a 503 with `Retry-After` is honored by waiting the longer of the backoff and the header (covered by a unit test, not shown live).

**Where to look:** T4 (the sorted timestamps).

### 14. Wait until the app is idle

Staging is always safe, but restarting is not. The app holds the update while it is busy, with a maximum wait so it cannot be deferred forever.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log practice/client/logs/launcher.log
# T2: allow only 30 seconds of deferral
NAMETAG_MAX_DEFER_SECONDS=30 client
# T4: pretend the user is busy, then publish
touch practice/client/busy
ship 1.0.1
```

**Look at:** `update staged`, then `deferring update; app is busy`, with the app still ticking on 1.0.0. Then `rm practice/client/busy` and within a couple of seconds `switching version` appears. For the deadline, repeat with `fresh 1.0.0`, `touch practice/client/busy`, `ship 1.0.1` and leave the file: after 30 seconds it switches anyway.

**Where to look:** T3 (the log tail).

### 15. Different builds per platform

One release can carry a build per OS and CPU. A client with no matching build declines cleanly.

```sh
# T4
source practice/env.sh
TARGET=$(node -p 'process.platform + "-" + process.arch')     # for example darwin-arm64
echo "this machine is $TARGET"
fresh 1.0.0; build_app 1.0.1
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log
# T2: client
# T4: publish builds for OTHER platforms only
npm run release -- publish --version 1.0.1 --key keys/signing.key --root practice/releases --artifact practice/app-1.0.1.cjs --target linux-x64=practice/app-1.0.1.cjs --target win32-x64=practice/app-1.0.1.cjs
```

**Look at:** `no update` with reason `no-artifact-for-platform`. Then publish a newer version that includes your own target (on an Apple silicon Mac drop `--target linux-x64` and use `darwin-arm64`; the line below uses your own `$TARGET`):

```sh
build_app 1.0.2
npm run release -- publish --version 1.0.2 --key keys/signing.key --root practice/releases --artifact practice/app-1.0.2.cjs --target $TARGET=practice/app-1.0.2.cjs
ls practice/releases/artifacts/1.0.2/
```

**Look at:** a folder named for your target, and the `downloading release` log line showing that URL.

**Where to look:** T3 for the log line, T4 for the `ls`.

### 16. Fail clearly when the data folder is not writable

A read-only data folder used to produce a stack trace or a retry loop. Now the launcher exits with one clear message.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log
# T2: client
# T4: make the versions folder read-only, then publish
chmod a-w practice/client/versions
ship 1.0.1
```

**Look at:** one error naming `practice/client/versions` instead of a generic `update check failed`. Restore with `chmod u+w practice/client/versions` and the next poll succeeds. Then the launcher check: stop T2 with Ctrl+C, run `chmod a-w practice/client`, then `client`. It exits immediately with `data folder ... is not writable`. Finish with `chmod u+w practice/client`.

**Where to look:** T3 (app.log tail), then T2 for the launcher check.

### 17. One launcher per install

Two launchers on the same data folder would fight over `current`, so a lock file holds one.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T2: first instance
client
# T3: second instance of the same install
client
```

**Look at:** the second logs `another launcher is already running` with the other PID and exits. Then show a stale lock: `cat practice/client/nametag.lock`, `pkill -9 -f 'client/nametag'`, and run `client` again; it starts normally because that PID is dead. Finally a second install with its own folder runs alongside with no conflict:

```sh
install_n x
run_n x
```

**Where to look:** T3 for the second instance's output, T4 for the `cat`.

### 18. Offline, then back online

No network never stops the app. It logs once, keeps running and retries. A mirror is just another copy of the release folder, and the signature still protects it.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log
# T2: client
```

In T1 press Ctrl+C, wait ten seconds, and point at exactly one `offline; will keep retrying` line while the app keeps ticking. Start the server again and point at `back online`. Then the mirror:

```sh
# T4
ship 1.0.1
cp -R practice/releases practice/mirror
# T1: stop the first server, then
npm run server -- --root practice/mirror --port 8081
# T2: restart the client against the mirror
NAMETAG_MANIFEST_URL=http://127.0.0.1:8081/manifest.json client
```

**Look at:** 1.0.1 downloaded from port 8081 and verified with the same baked-in key.

**Where to look:** T3 for the offline and online lines, T1 for the mirror's port.

### 19. Keep fields a newer version added

Saving state must not erase fields this version does not know about, or rolling back would lose data. Corrupt state must never become an outage.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T2: let it tick a few times, then Ctrl+C
client
# T4: add a field the running version does not know
node -e 'const fs=require("fs");const f="practice/client/app-state.json";const s=JSON.parse(fs.readFileSync(f,"utf8"));s.addedInV2={theme:"dark"};fs.writeFileSync(f,JSON.stringify(s)+"\n")'
# T2: run again, let it tick, Ctrl+C
client
# T4:
cat practice/client/app-state.json
```

**Look at:** `addedInV2` still there next to the advancing `ticks`. Then corrupt it and restart:

```sh
echo '{"ticks": ' > practice/client/app-state.json
client
```

**Look at:** `app state is not valid JSON; starting fresh`, and the app carrying on.

**Where to look:** T4 for the `cat` of the state file, T2 for the restart output.

### 20. Clean up old versions

Disk use stays bounded to the current version plus the rollback target, and cleanup runs each time a new version is confirmed. A download is skipped if there is not room to finish it.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T2: short probation so each update confirms in 3 seconds
NAMETAG_PROBATION_MS=3000 client
# T4: three updates in a row
for v in 1.0.1 1.0.2 1.0.3; do ship $v; sleep 15; done
ls practice/client/versions
```

**Look at:** only two folders, `1.0.2` and `1.0.3`, and `cleaned up` lines in `launcher.log` right after each `new version confirmed`. For the disk check, say that a real full disk is awkward to stage on a laptop, so the injected-free-space unit test is the proof.

**Where to look:** T4 for the `ls`, T3 for the launcher log lines.

### 21. Graceful shutdown

The launcher asks the app to stop, waits for it to save, and only then switches. If an app ignores the request it is killed after a timeout.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T3: tail -F practice/client/logs/app.log practice/client/logs/launcher.log
# T2: client
# T4:
ship 1.0.1
```

**Look at:** the app's `shutting down`, then `stopped` with the final tick count, the launcher's `app starting` for 1.0.1, `handoff complete` with `downtimeMs`, and the first tick of 1.0.1 continuing from the saved count. Then the stuck app:

```sh
rm -rf practice/client
npm run build -- install --launcher dist/launcher/nametag --app practice/stuck.cjs --version 1.0.0 --out-dir practice/client
# T2:
NAMETAG_SHUTDOWN_TIMEOUT_MS=2000 client
# T4: stop only the launcher
pkill -TERM -f 'client/nametag$'
```

**Look at:** `launcher stopping`, then about 2 seconds later `app did not shut down in time; killing it`, and nothing left running.

**Where to look:** T3 for the first half. For the stuck app, T2.

### 22. A verify command for CI

Anyone can check a release folder against the public key and get a pass or fail exit code, which is what a CI gate needs.

```sh
# T4
source practice/env.sh; fresh 1.0.0; ship 1.0.1
npm run release -- verify --root practice/releases --public-key keys/signing.pub
echo "exit code: $?"                     # 0
# publishing the same version twice is refused
npm run release -- publish --artifact practice/app-1.0.1.cjs --version 1.0.1 --key keys/signing.key --root practice/releases
# corrupt the artifact after publishing
echo x >> practice/releases/artifacts/1.0.1/app.cjs
npm run release -- verify --root practice/releases --public-key keys/signing.pub
echo "exit code: $?"                     # 1
```

**Look at:** `ok: 1.0.1 (stable)` with exit 0, then `version 1.0.1 is not newer than the published 1.0.1`, then the artifact size mismatch with exit 1.

**Where to look:** T4 (the command output and exit codes).

### 23. Fleet stats

The server counts the clients that check in, by version and platform, so you can watch a rollout converge. Clients can opt out with `NAMETAG_TELEMETRY=off`.

```sh
# T4
source practice/env.sh
rm -rf practice/releases practice/client* && mkdir -p practice/releases
ship 1.0.0; install_n a b c
# T1: npm run server -- --root practice/releases
# T2: two fast clients and one slow one
for n in a b; do run_n $n > /dev/null 2>&1 & done
NAMETAG_POLL_INTERVAL_SECONDS=60 run_n c > /dev/null 2>&1 &
sleep 5; curl -s http://127.0.0.1:8080/stats          # 3 clients on 1.0.0
# T4:
ship 1.0.1
sleep 15; curl -s http://127.0.0.1:8080/stats          # 2 on 1.0.1, 1 still on 1.0.0
pkill -TERM -f 'practice/client-./nametag'
```

**Look at:** the counts moving as the rollout converges, and the slow client lagging.

**Where to look:** T4 (the two `curl` outputs).

### 24. How much load can the server take

The server is static, so it scales like any file host. Manifests are not cached by default so updates are seen quickly, and a cache lifetime is a flag.

```sh
# T4
source practice/env.sh; fresh 1.0.0
# T1: npm run server -- --root practice/releases
# T4:
node practice/load.mjs http://127.0.0.1:8080/manifest.json 50 5
curl -sI http://127.0.0.1:8080/manifest.json | grep -i -E 'cache-control|etag'     # no-cache and an ETag
# T1: restart with caching on
npm run server -- --root practice/releases --manifest-max-age 60
# T4:
curl -sI http://127.0.0.1:8080/manifest.json | grep -i cache-control              # public, max-age=60
```

**Look at:** requests per second and p95 latency (about 2,300 per second and 40 ms on a small Linux box, yours will differ), then the header change. Say that a real deployment would put a CDN in front of the static files.

**Where to look:** T4 (the load output and the header lines).

### 25. The launcher updates itself

The launcher used to be the one part that could never change after install. Now the signed manifest can list a newer launcher. The app downloads and verifies it, then tells the launcher. The launcher swaps its own file, restarts, and the new one cleans up the old one. A claim from the app is checked first: valid version, strictly newer, not tried before, and a staged file must exist.

```sh
# T4: build the "new" launcher by temporarily labeling the same code 1.2.0
source practice/env.sh; fresh 1.0.0
sed -i 's/"1.1.0"/"1.2.0"/' src/launcher/version.ts
npm run build -- launcher --out-dir dist/launcherB
git checkout src/launcher/version.ts
# publish a release that offers it (the app version stays 1.0.0)
npm run release -- publish --artifact practice/app-1.0.0.cjs --version 1.0.0 \
  --key keys/signing.key --root practice/releases \
  --launcher-target linux-x64=dist/launcherB/nametag --launcher-version 1.2.0
# T1: npm run server -- --root practice/releases
# T2: client
# T4, after about 10 seconds:
grep -E 'launcher (started|updated)|removed the previous' practice/client/logs/launcher.log | cut -c1-220
grep 'launcher staged' practice/client/logs/app.log | cut -c1-200
cat practice/client/launcher-updates.json; ls practice/client
pgrep -fa 'client/nametag'
pkill -f 'practice/client/nametag'    # stop it when you are done
```

On a Mac, use `darwin-arm64` (or `darwin-x64`) in `--launcher-target`, and build `dist/launcherB` on the Mac.

**Look at:** in `app.log`, `downloading launcher` then `launcher staged` with `launcherVersion` 1.2.0 and `running` 1.1.0. In `launcher.log`, `launcher updated; restarting` from 1.1.0 to 1.2.0, then a new `launcher started` line with version 1.2.0 and `removed the previous launcher`. `launcher-updates.json` lists 1.2.0 as tried, so a mislabeled build cannot loop. `ls` shows no `nametag.old` and an empty `launcher-staged`. The client in T2 goes quiet because the new launcher runs detached; the app keeps ticking in `app.log`. Say the honest limits: a launcher built before this feature cannot act on the message, there is no watchdog if a new launcher swaps in but will not start (the old file is kept as `nametag.old` until the new one runs), and Windows and macOS signing were not tested. The swap, claim checks and rollback paths are covered by unit tests.

**Where to look:** T4 for the grep and `ls` output.

## Not shown live

Demos 4, 10 and 11, the `Retry-After` half of 13, the low-disk branch of 20 and the telemetry-off switch in 23 are proven by unit tests, not shown live. Run `npm test` to see them pass.

// Entry point for the release tool:
//
//   release keygen  [--out <dir>]
//   release publish --artifact <app.cjs> --version <x.y.z> [--root <dir>]
//                   [--key <file> | NAMETAG_SIGNING_KEY=<base64>]
//                   [--channel stable] [--min-launcher 1.0.0] [--valid-days 30]
//                   [--layout versioned|flat]
//                   [--launcher-target <platform>=<file> ... --launcher-version <x.y.z>]
//   release refresh [--root <dir>] [--key <file> | NAMETAG_SIGNING_KEY=<base64>]
//                   [--valid-days 30]
//   release verify  [--root <dir>] --public-key <file>

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { keygen, publish, refresh, verify } from "./commands.ts";

const USAGE = `usage:
  release keygen  [--out <dir>]
  release publish --artifact <app.cjs> --version <x.y.z> [--root <dir>]
                  [--key <file> | env NAMETAG_SIGNING_KEY]
                  [--channel <name>] [--min-launcher <x.y.z>] [--valid-days <n>]
                  [--layout versioned|flat]
                  [--launcher-target <platform>=<file> ... --launcher-version <x.y.z>]
  release refresh [--root <dir>] [--key <file> | env NAMETAG_SIGNING_KEY] [--valid-days <n>]
  release verify  [--root <dir>] --public-key <file>`;

class UsageError extends Error {}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  switch (command) {
    case "keygen":
      return runKeygen(rest);
    case "publish":
      return runPublish(rest);
    case "refresh":
      return runRefresh(rest);
    case "verify":
      return runVerify(rest);
    default:
      throw new UsageError(command === undefined ? "missing command" : `unknown command "${command}"`);
  }
}

async function runKeygen(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...args], options: { out: { type: "string", default: "keys" } } });
  const result = await keygen(values.out);
  console.log(`private key: ${result.privateKeyPath}  (keep secret, never commit)`);
  console.log(`public key:  ${result.publicKeyPath}`);
  console.log(`\n${result.publicKey}`);
}

async function runRefresh(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      root: { type: "string", default: "releases" },
      key: { type: "string" },
      rollout: { type: "string" },
      channel: { type: "string", default: "stable" },
      "valid-days": { type: "string", default: "30" },
    },
  });
  const release = await refresh({
    root: values.root,
    privateKey: await loadPrivateKey(values.key),
    ...(values.rollout === undefined ? {} : { rolloutPercent: Number(values.rollout) }),
    channel: values.channel,
    validDays: Number(values["valid-days"]),
  });
  console.log(`refreshed ${release.version} in ${values.root} (now expires ${release.expiresAt})`);
}

async function runVerify(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: { root: { type: "string", default: "releases" }, "public-key": { type: "string" } },
  });
  if (!values["public-key"]) {
    throw new UsageError("verify needs --public-key <file>");
  }
  const release = await verify({ root: values.root, publicKey: (await readFile(values["public-key"], "utf8")).trim() });
  console.log(`ok: ${release.version} (${release.channel}), sha256 ${release.artifact.sha256.slice(0, 12)}, expires ${release.expiresAt}`);
}

async function runPublish(args: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      artifact: { type: "string" },
      version: { type: "string" },
      root: { type: "string", default: "releases" },
      key: { type: "string" },
      channel: { type: "string", default: "stable" },
      rollout: { type: "string" },
      "min-version": { type: "string" },
      target: { type: "string", multiple: true },
      "launcher-target": { type: "string", multiple: true },
      "launcher-version": { type: "string" },
      "min-launcher": { type: "string", default: "1.0.0" },
      "valid-days": { type: "string", default: "30" },
      layout: { type: "string", default: "versioned" },
    },
  });
  if (values.layout !== "versioned" && values.layout !== "flat") {
    throw new UsageError(`--layout must be "versioned" or "flat", got "${values.layout}"`);
  }
  if (!values.artifact || !values.version) {
    throw new UsageError("publish needs --artifact and --version");
  }

  const release = await publish({
    artifactPath: values.artifact,
    version: values.version,
    privateKey: await loadPrivateKey(values.key),
    root: values.root,
    channel: values.channel,
    minLauncherVersion: values["min-launcher"],
    ...(values["min-version"] === undefined ? {} : { minVersion: values["min-version"] }),
    ...(values.target === undefined
      ? {}
      : { targets: Object.fromEntries(values.target.map((pair) => pair.split("=", 2) as [string, string])) }),
    ...(values["launcher-target"] === undefined
      ? {}
      : { launcherTargets: Object.fromEntries(values["launcher-target"].map((pair) => pair.split("=", 2) as [string, string])) }),
    ...(values["launcher-version"] === undefined ? {} : { launcherVersion: values["launcher-version"] }),
    layout: values.layout,
    ...(values.rollout === undefined ? {} : { rolloutPercent: Number(values.rollout) }),
    validDays: Number(values["valid-days"]),
  });
  console.log(`published ${release.version} to ${values.root} (sha256 ${release.artifact.sha256}, expires ${release.expiresAt})`);
}

// The key comes from a file or the environment (for CI secrets), never from a
// command-line argument, where it would land in shell history and `ps` output.
async function loadPrivateKey(keyFile: string | undefined): Promise<string> {
  if (keyFile) {
    return readFile(keyFile, "utf8");
  }
  const fromEnv = process.env.NAMETAG_SIGNING_KEY;
  if (fromEnv) {
    return fromEnv;
  }
  throw new UsageError("no signing key: pass --key <file> or set NAMETAG_SIGNING_KEY");
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError || (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS")) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
  console.error(`release failed: ${(error as Error).message}`);
  process.exit(1);
});

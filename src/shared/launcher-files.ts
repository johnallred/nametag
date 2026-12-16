// Naming for launcher executables, shared by the app (which stages them) and
// the launcher (which swaps them in), so the two cannot disagree.

/** The file name of a staged launcher, e.g. "launcher-1.2.0" or "launcher-1.2.0.exe". */
export function stagedLauncherName(version: string, platformKey: string): string {
  return `launcher-${version}${platformKey.startsWith("win32") ? ".exe" : ""}`;
}

/** The version in a staged launcher's file name, or null if the name is not one of ours. */
export function versionOfStagedLauncher(fileName: string): string | null {
  const match = /^launcher-(\d+\.\d+\.\d+)(\.exe)?$/.exec(fileName);
  return match?.[1] ?? null;
}

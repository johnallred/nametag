import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../shared/fs.ts";
import type { DataLayout } from "../shared/paths.ts";

/** Reads this install's random ID, creating it on first use. It identifies an install, not a person; the app sends it with manifest requests unless NAMETAG_TELEMETRY=off. */
export async function loadOrCreateClientId(layout: DataLayout): Promise<string> {
  try {
    const existing = (await readFile(layout.clientId, "utf8")).trim();
    if (existing) {
      return existing;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const id = randomUUID();
  await writeFileAtomic(layout.clientId, `${id}\n`);
  return id;
}

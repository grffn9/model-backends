import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Folders in use, so an app that exits mid-run still leaves none behind. */
const inUse = new Set<string>();
let removesOnExit = false;

function removeFolder(folder: string): void {
  try {
    // A CLI being stopped can hold the file for a moment on Windows.
    rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    inUse.delete(folder);
  } catch {
    // Tried again when the app exits.
  }
}

export interface PrivateFile {
  file: string;
  /** Removes the file. Safe to call twice. */
  remove: () => void;
}

/**
 * Writes `<name>.json` for one run of a CLI, readable only by this user. It sits in a new folder
 * of its own under the temp folder, which is shared on Linux, so no one else can put another file
 * in its place.
 */
export function writePrivateJson(name: string, content: unknown): PrivateFile {
  const folder = mkdtempSync(path.join(os.tmpdir(), `model-backends-${name}-`));
  inUse.add(folder);
  if (!removesOnExit) {
    removesOnExit = true;
    process.once("exit", () => {
      for (const left of inUse) removeFolder(left);
    });
  }
  const remove = () => removeFolder(folder);
  const file = path.join(folder, `${name}.json`);
  try {
    writeFileSync(file, JSON.stringify(content), { mode: 0o600, flag: "wx" });
  } catch (error) {
    remove();
    throw error;
  }
  return { file, remove };
}

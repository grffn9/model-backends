import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendError } from "../types.ts";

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

/** A folder writePrivateJson made for one run. */
const RUN_FOLDER = /^model-backends-(?:mcp|settings|schema)-[A-Za-z0-9]{6}$/;

/**
 * Deletes files writePrivateJson made for a process that was killed before it could, since they
 * can hold secrets. One made after `cutoff` may still be in use by another process.
 */
export function removeLeftoverJson(cutoff: number): void {
  const temp = os.tmpdir();
  let names: string[];
  try {
    names = readdirSync(temp);
  } catch {
    return;
  }
  for (const name of names) {
    const folder = path.join(temp, name);
    if (!RUN_FOLDER.test(name) || inUse.has(folder) || !isPrivate(folder)) continue;
    try {
      if (lstatSync(folder).mtimeMs < cutoff) rmSync(folder, { recursive: true, force: true });
    } catch {
      // Already gone, or can't be deleted.
    }
  }
}

/**
 * Whether a folder is really there, rather than a link, and only this user can open it. Windows
 * gives Node no owner or mode to check, but there each user has a temp folder of their own.
 */
function isPrivate(folder: string): boolean {
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory()) return false;
    const uid = process.getuid?.();
    return uid === undefined || (stat.uid === uid && (stat.mode & 0o777) === 0o700);
  } catch {
    return false;
  }
}

/** The usual path of this user's own `name` folder. */
function usualFolder(name: string): string {
  const uid = process.getuid?.();
  return path.join(os.tmpdir(), `model-backends-${name}${uid === undefined ? "" : `-${uid}`}`);
}

/** The folders privateFolder made earlier because the usual path was taken, in a fixed order. */
function spareFolders(usual: string): string[] {
  const temp = path.dirname(usual);
  const prefix = `${path.basename(usual)}-`;
  let names: string[];
  try {
    names = readdirSync(temp);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix) && /^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length)))
    .sort()
    .map((name) => path.join(temp, name))
    .filter(isPrivate);
}

/** Every folder privateFolder has made for `name` that is still private. Makes none. */
export function privateFolders(name: string): string[] {
  const usual = usualFolder(name);
  return [...(isPrivate(usual) ? [usual] : []), ...spareFolders(usual)];
}

/**
 * A folder for `name` that only this user can open, shared by all their runs. The temp folder is
 * shared on Linux, so someone else may have put a folder or link at the usual path first. That is
 * left alone, and a folder with a random name is used instead: the same one each time, since CLIs
 * keep state for every path they run in. Once a folder is found private no one else can swap it,
 * because a shared temp folder lets only an entry's owner move or delete it.
 */
export function privateFolder(name: string): string {
  const usual = usualFolder(name);
  if (isPrivate(usual)) return usual;
  try {
    // Looks at the link itself, since making a folder could follow it.
    if (!lstatSync(usual, { throwIfNoEntry: false })) {
      mkdirSync(usual, { recursive: true, mode: 0o700 });
    }
  } catch {
    // Something took the path first, or no folder can be made, which mkdtemp then reports.
  }
  if (isPrivate(usual)) return usual;
  const [spare] = spareFolders(usual);
  if (spare) return spare;
  let made: string;
  try {
    made = mkdtempSync(`${usual}-`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new BackendError(
      "unavailable",
      `Could not make a private folder in ${os.tmpdir()}${code ? ` (${code})` : ""}`,
    );
  }
  if (isPrivate(made)) return made;
  // Such as a drive without file modes. Just made and empty, so it is safe to remove.
  rmdirSync(made);
  throw new BackendError("unavailable", `Folders in ${os.tmpdir()} can't be kept private`);
}

/**
 * A privateFolder that is also an empty git repository, for a CLI that looks for instructions as
 * far up as the repository root. It holds only what git needs to call it one: an empty .git is
 * passed over. Anything missing is put back, since temp cleaners delete old files one by one.
 */
export function privateRepository(name: string): string {
  const folder = privateFolder(name);
  const git = path.join(folder, ".git");
  const head = path.join(git, "HEAD");
  try {
    for (const part of ["objects", "refs"]) mkdirSync(path.join(git, part), { recursive: true });
    if (!existsSync(head)) {
      // Moved into place whole, so a run starting now never finds it half written.
      const draft = `${head}.${randomUUID()}`;
      writeFileSync(draft, "ref: refs/heads/main\n");
      try {
        renameSync(draft, head);
      } catch (error) {
        rmSync(draft, { force: true });
        // On Windows it can fail because another run has just put its own there.
        if (!existsSync(head)) throw error;
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new BackendError(
      "unavailable",
      `Could not set up a private folder in ${os.tmpdir()}${code ? ` (${code})` : ""}`,
    );
  }
  return folder;
}

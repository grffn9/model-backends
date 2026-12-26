import { statSync } from "node:fs";
import path from "node:path";
import { claudeCredential } from "./claude-auth.ts";
import { commandOf } from "./commands.ts";
import type { Backend } from "./types.ts";

type Env = Record<string, string | undefined>;

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * What to add to a command's name on Windows, in order; "" is the name as given. Windows can't run
 * a file by a name with no extension, such as the shell script npm puts beside `npm.cmd`, so a
 * runnable file comes first, and only a path is ever matched without an extension.
 */
function windowsExtensions(command: string, isPath: boolean, env: Env): string[] {
  const runnable = (env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean);
  const own = path.win32.extname(command).toLowerCase();
  if (runnable.some((extension) => extension.toLowerCase() === own)) return ["", ...runnable];
  return own || isPath ? [...runnable, ""] : runnable;
}

/** Finds a command on PATH, honoring PATHEXT on Windows. */
export function findCommand(command: string, env: Env = process.env): string | null {
  return findCommandOn(process.platform, command, env, isFile);
}

/** findCommand for a given platform and set of files, so every system can test the Windows rules. */
export function findCommandOn(
  platform: NodeJS.Platform,
  command: string,
  env: Env,
  fileExists: (file: string) => boolean,
): string | null {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const isPath = command.includes("/") || (windows && command.includes("\\"));
  const extensions = windows ? windowsExtensions(command, isPath, env) : [""];
  const pathValue = env.PATH ?? env.Path ?? "";
  const folders = isPath ? [""] : pathValue.split(paths.delimiter);
  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = paths.join(folder, command + extension);
      if (fileExists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Wraps a command lookup so each command is searched for at most once. Searching PATH is slow on
 * Windows, so make one per check rather than one per backend; never keep one for the app's
 * lifetime, so a CLI installed or removed while it runs is still noticed.
 */
export function lookupOnce(hasCommand: (command: string) => boolean): (command: string) => boolean {
  const found = new Map<string, boolean>();
  return (command) => {
    let result = found.get(command);
    if (result === undefined) {
      result = hasCommand(command);
      found.set(command, result);
    }
    return result;
  };
}

/**
 * Whether a backend is set up, or why not. Pass LocalServers' `reason` as serverReason to also
 * hold back a local backend whose server isn't running; without it, only its setup is checked.
 */
export function checkBackend(
  backend: Backend,
  env: Env = process.env,
  hasCommand: (command: string) => boolean = (command) => findCommand(command, env) !== null,
  serverReason?: (backend: Backend) => string | null,
): { available: boolean; reason?: string } {
  const bound = backend.apiKey?.trim() ? backend.apiKeyEnv : undefined;
  const missing = backend.requiresEnv.filter((name) => !env[name] && name !== bound);
  if (missing.length) return { available: false, reason: `Set ${missing.join(", ")}` };
  if (!backend.model) return { available: false, reason: "No model configured" };
  if (backend.adapter === "anthropic") {
    const credential = claudeCredential(backend, env);
    if (credential.type === "none") return { available: false, reason: credential.reason };
  }
  const command = commandOf(backend);
  if (command && !hasCommand(command)) {
    return { available: false, reason: `${command} CLI not found` };
  }
  const down = serverReason?.(backend);
  if (down) return { available: false, reason: down };
  return { available: true };
}

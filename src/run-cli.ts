import { spawn as crossSpawn } from "cross-spawn";

/** Runs a command in the given environment and resolves to its output; rejects if it fails. */
export type RunCli = (
  command: string,
  args: string[],
  signal: AbortSignal,
  env: Record<string, string>,
) => Promise<string>;

/**
 * Runs a CLI's own subcommand, such as `agy models`, in the environment it is given, which the
 * caller has already stripped of keys.
 */
export const runCli: RunCli = (command, args, signal, env) =>
  new Promise((resolve, reject) => {
    const child = crossSpawn(command, args, {
      env,
      signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.on("error", (error) => reject(new Error(`${command} failed: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else {
        const detail = err.trim().split(/\r?\n/)[0] || `exit code ${code}`;
        reject(new Error(`${command} ${args[0]} failed: ${detail}`));
      }
    });
  });

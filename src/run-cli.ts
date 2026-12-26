import { stripVTControlCharacters } from "node:util";
import { spawn as crossSpawn } from "cross-spawn";
import { TREE_OPTIONS, processTree } from "./adapters/process-tree.ts";
import { redactKeys, secretsIn } from "./redact.ts";

/** Runs a command in the given environment and resolves to its output; rejects if it fails. */
export type RunCli = (
  command: string,
  args: string[],
  signal: AbortSignal,
  env: Record<string, string>,
) => Promise<string>;

/**
 * Runs a CLI's own subcommand, such as `agy models`, in the environment it is given, which the
 * caller has already stripped of keys. Any secret left in it is removed from the errors.
 */
export const runCli: RunCli = (command, args, signal, env) =>
  new Promise((resolve, reject) => {
    const secrets = secretsIn(env);
    const fail = (message: string) => reject(new Error(redactKeys(message, secrets)));
    const child = crossSpawn(command, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      ...TREE_OPTIONS,
    });
    const tree = processTree(child);
    const stop = () => {
      tree.stop();
      fail(`${command} failed: The operation was aborted`);
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    // Something the CLI started may still hold these open, which would keep the app running.
    void tree.stopped.then(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    });
    let out = "";
    let err = "";
    // Decoded as one stream, so a character split between two chunks stays whole.
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
    child.on("error", (error) => fail(`${command} failed: ${error.message}`));
    child.on("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (code === 0) resolve(out);
      else {
        // Redacted before it is cut to one line, since a secret can span several, and after its
        // colours are gone, since one can start in the middle of a secret.
        const text = redactKeys(stripVTControlCharacters(err), secrets);
        const detail = text.trim().split(/\r?\n/)[0] || `exit code ${code}`;
        fail(`${command} ${args[0]} failed: ${detail}`);
      }
    });
  });

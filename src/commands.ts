import type { Backend } from "./types.ts";

/** The command each built-in CLI adapter runs when a backend names none. */
const DEFAULT_COMMANDS = new Map<string, string>([
  ["copilot", "copilot"],
  ["agy", "agy"],
  ["claude-cli", "claude"],
  ["codex", "codex"],
]);

/** The command a CLI backend runs, or undefined for an adapter that has none of its own. */
export function commandOf(backend: Pick<Backend, "adapter" | "command">): string | undefined {
  return backend.command || DEFAULT_COMMANDS.get(backend.adapter);
}

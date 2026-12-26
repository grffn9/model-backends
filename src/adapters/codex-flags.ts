import { stripVTControlCharacters } from "node:util";

/**
 * The settings Codex 0.180.0 gave `codex exec` flags for, by their key in its config.toml. An older
 * CLI fails on a flag it doesn't have, so each is used only when the CLI's own help lists it.
 */
const FLAGS: Readonly<Record<string, string>> = {
  model_reasoning_effort: "--effort",
  service_tier: "--service-tier",
  web_search: "--web-search",
};
/** How long Codex gets to print its help. */
const HELP_TIMEOUT_MS = 5_000;

/** The keys whose flags a CLI has. */
type CodexFlags = ReadonlySet<string>;

interface Probe {
  flags: Promise<CodexFlags>;
  /** How many runs are waiting for it. */
  waiting: number;
  controller: AbortController;
}

/** What each CLI's help said, for as long as this process runs, by what starts it. */
const probes = new WeakMap<object, Map<string, Probe>>();

/** The keys whose flags the help lists as options, not just in the text about another one. */
function flagsIn(help: string): CodexFlags {
  const text = stripVTControlCharacters(help);
  return new Set(
    Object.keys(FLAGS).filter((key) => new RegExp(`^[ \\t]+${FLAGS[key]}[ \\t]+<`, "m").test(text)),
  );
}

function startProbe(readHelp: (signal: AbortSignal) => Promise<string | null>): Probe {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HELP_TIMEOUT_MS);
  timer.unref();
  const flags = readHelp(controller.signal).then((help) => {
    clearTimeout(timer);
    return flagsIn(help ?? "");
  });
  return { flags, waiting: 0, controller };
}

/**
 * The flags a Codex CLI has, or none when its help can't be read. Its help is read once: runs that
 * start together share the one reading. `readHelp` resolves to null when it fails, and as soon as
 * its signal aborts, which also ends the CLI.
 *
 * A run that is cancelled stops waiting and is told none. When no other run is waiting either, the
 * reading is stopped and forgotten, so the next run starts its own.
 */
export async function codexFlags(
  spawn: object,
  command: string,
  env: Record<string, string>,
  signal: AbortSignal,
  readHelp: (signal: AbortSignal) => Promise<string | null>,
): Promise<CodexFlags> {
  if (signal.aborted) return new Set();
  const known = probes.get(spawn) ?? new Map<string, Probe>();
  probes.set(spawn, known);
  // The PATH decides which CLI the command is, and Windows spells its name in any case.
  const paths = Object.entries(env).filter(([name]) => /^path$/i.test(name));
  const key = JSON.stringify([command, paths]);
  const probe = known.get(key) ?? startProbe(readHelp);
  known.set(key, probe);

  let leave = () => {};
  const cancelled = new Promise<CodexFlags>((resolve) => {
    leave = () => {
      if (probe.waiting === 1) {
        known.delete(key);
        probe.controller.abort();
      }
      resolve(new Set());
    };
  });
  probe.waiting++;
  signal.addEventListener("abort", leave, { once: true });
  try {
    return await Promise.race([probe.flags, cancelled]);
  } finally {
    probe.waiting--;
    signal.removeEventListener("abort", leave);
  }
}

/**
 * Codex's arguments with a flag in place of each `-c key=value` the CLI has one for. Codex applies
 * flags after every -c, whatever their order, so a key in `kept` stays as it is: one the caller
 * sets too, whose own -c comes later and wins.
 */
export function withCodexFlags(args: string[], flags: CodexFlags, kept: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    const [key = "", ...value] = arg === "-c" ? (args[index + 1] ?? "").split("=") : [];
    if (flags.has(key) && !kept.includes(key)) {
      result.push(FLAGS[key] as string, value.join("="));
      index++;
    } else {
      result.push(arg);
    }
  }
  return result;
}

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withoutSecrets } from "../secret-env.ts";
import type { Backend, McpServer } from "../types.ts";

/** MCP servers in the form one CLI takes them, for one agent run (see prepareMcp). */
export interface McpInvocation {
  /** Claude Code and Copilot: a config file to pass by path. */
  configFile?: string;
  /** Codex: `-c` settings. */
  settings?: string[];
}

export interface PreparedMcp extends McpInvocation {
  /** Added to the CLI's environment. Codex hands each server its own variables from there. */
  env?: Record<string, string>;
  /** Removes the config file. Safe to call twice. */
  remove: () => void;
}

const NOTHING: PreparedMcp = { remove: () => {} };

/** Config folders in use, so an app that exits mid-run still leaves none behind. */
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

/**
 * Writes the servers to a config file only this user can read, since their variables can be
 * secrets. It sits in a new folder of its own under the temp folder, which is shared on Linux, so
 * no one else can put another file in its place.
 */
function writeConfig(servers: McpServer[], blank: Record<string, string>): PreparedMcp {
  const mcpServers = Object.fromEntries(
    servers.map(({ name, command, args, env }) => [
      name,
      { type: "stdio", command, args, env: { ...blank, ...env } },
    ]),
  );
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-mcp-"));
  inUse.add(folder);
  if (!removesOnExit) {
    removesOnExit = true;
    process.once("exit", () => {
      for (const left of inUse) removeFolder(left);
    });
  }
  const remove = () => removeFolder(folder);
  const configFile = path.join(folder, "mcp.json");
  try {
    writeFileSync(configFile, JSON.stringify({ mcpServers }), { mode: 0o600, flag: "wx" });
  } catch (error) {
    remove();
    throw error;
  }
  return { configFile, remove };
}

/**
 * The secrets a CLI signs in with, each set to nothing. Claude Code hands its whole environment to
 * the servers it starts, so without this they would get the key a backend with a baseUrl runs on.
 */
function blankSecrets(backend: Backend, env: Record<string, string>): Record<string, string> {
  const safe = withoutSecrets(env);
  const names = Object.keys(env).filter((name) => env[name] && !(name in safe));
  return Object.fromEntries([...names, ...Object.keys(backend.login ?? {})].map((n) => [n, ""]));
}

/** Variables Codex, or the Node it starts through, reads itself, so a server's would change it. */
const CODEX_OWN = /^(?:CODEX_|OPENAI_|RUST_|NODE_|LD_|DYLD_|SSL_CERT_|(?:HTTPS?|ALL|NO)_PROXY$)/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * What can't be passed on a command line. Codex's npm command on Windows is a batch file, which
 * reads its arguments a second time: after a double quote, these characters would run as commands.
 */
const UNSAFE_ARG = process.platform === "win32" ? /[\r\n\0]|"[^]*[&|<>^]|[&|<>^][^]*"/ : /\0/;

/** A TOML string, without double quotes where it can be, so Windows needs no escapes. */
function toml(value: string): string {
  if (/\p{Cc}|'''|'$/u.test(value)) return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
  return value.includes("'") ? `'''${value}'''` : `'${value}'`;
}

/** The names of the MCP servers a Codex config.toml sets up. */
export function codexServerNames(config: string): Set<string> {
  const names = new Set<string>();
  let table: string[] = [];
  for (const line of config.split(/\r?\n/)) {
    const header = /^\s*\[([^[\]]+)\]/.exec(line);
    const key = header ? header[1] : /^\s*([\w."' -]+?)\s*=/.exec(line)?.[1];
    if (!key) continue;
    const parts = [...key.matchAll(/"([^"]*)"|'([^']*)'|([\w-]+)/g)].map(
      (match) => match[1] ?? match[2] ?? match[3] ?? "",
    );
    if (header) table = parts;
    const [root, name] = header ? parts : [...table, ...parts];
    if (root === "mcp_servers" && name !== undefined) names.add(name);
  }
  return names;
}

function codexConfigured(env: Record<string, string>, folder: string): Set<string> {
  const home = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const names = new Set<string>();
  for (const file of [home, path.join(folder, ".codex")]) {
    try {
      for (const name of codexServerNames(readFileSync(path.join(file, "config.toml"), "utf8"))) {
        names.add(name);
      }
    } catch {
      // No config there.
    }
  }
  return names;
}

/**
 * Codex takes servers only as `-c` settings on its command line, which other users can read. So a
 * server's variables go through Codex's own environment, with just their names in the settings,
 * and are set to nothing for the commands the agent runs. A server is left out when:
 *
 * - Codex's config, the user's or the folder's, has one of that name: Codex would merge the two,
 *   and fail the whole run on a mix such as a url and a command
 * - one of its variables would change Codex itself, or clashes with one already set
 * - its command or arguments can't be passed on this system's command line
 */
function codexServers(
  servers: McpServer[],
  env: Record<string, string>,
  folder: string,
): PreparedMcp {
  const taken = codexConfigured(env, folder);
  // Upper case, since Windows doesn't tell Path from PATH.
  const set = new Map(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
  const added: Record<string, string> = {};
  const settings: string[] = [];
  for (const server of servers) {
    const name = server.name.replace(/[^\w-]/g, "_");
    const own = Object.entries(server.env ?? {});
    const key = `mcp_servers.${name}`;
    const lines = [
      `${key}.command=${toml(server.command)}`,
      `${key}.args=[${server.args.map(toml).join(",")}]`,
      ...(own.length ? [`${key}.env_vars=[${own.map(([n]) => toml(n)).join(",")}]`] : []),
    ];
    const clashes = own.some(
      ([variable, value]) =>
        !ENV_NAME.test(variable) ||
        CODEX_OWN.test(variable) ||
        (set.get(variable.toUpperCase()) ?? value) !== value,
    );
    if (!name || taken.has(name) || clashes || lines.some((line) => UNSAFE_ARG.test(line)))
      continue;
    taken.add(name);
    settings.push(...lines);
    for (const [variable, value] of own) {
      if (set.has(variable.toUpperCase())) continue;
      set.set(variable.toUpperCase(), value);
      added[variable] = value;
      settings.push(`shell_environment_policy.set.${variable}=''`);
    }
  }
  return { settings, env: added, remove: NOTHING.remove };
}

/**
 * Gets MCP servers ready for an agent run on one CLI, whose environment is `env`. Nothing is
 * written to the folder or to the CLI's own settings. Antigravity reads servers only from those
 * places, so it gets none. Call `remove` when the run ends, however it ends.
 */
export function prepareMcp(
  backend: Backend,
  servers: McpServer[],
  env: Record<string, string>,
  folder: string,
): PreparedMcp {
  if (!servers.length) return NOTHING;
  switch (backend.adapter) {
    case "claude-cli":
    case "copilot":
      return writeConfig(servers, blankSecrets(backend, env));
    case "codex":
      return codexServers(servers, env, folder);
    default:
      return NOTHING;
  }
}

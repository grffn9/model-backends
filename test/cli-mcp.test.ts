import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { buildInvocation, createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { codexServerNames } from "../src/adapters/cli-mcp.ts";
import type { AdapterName, Backend, BackendError, GenerateInput, McpServer } from "../src/types.ts";
import { olderCodex, makeBackend } from "./helpers.ts";

const ROOT = mkdtempSync(path.join(os.tmpdir(), "model-backends-mcp-test "));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const FOLDER = path.join(ROOT, "repo");
const CODEX_HOME = path.join(ROOT, "codex home");
mkdirSync(FOLDER);
mkdirSync(CODEX_HOME);

const SECRET = "server-secret-value";
const NOTES: McpServer = {
  name: "notes",
  command: path.join(ROOT, "R&D tools", "node"),
  args: [path.join(ROOT, "my server.js"), "--mode", "read only"],
  env: { NOTES_TOKEN: SECRET },
};
const PLAIN: McpServer = { name: "plain", command: "npx", args: ["-y", "some-server"] };

interface Call {
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  configFile?: string;
  config?: { mcpServers: Record<string, { command: string; args: string[]; env: object }> };
  mode?: number;
}

/** What --mcp-config or --additional-mcp-config points at, read while the CLI runs. */
function configOf(args: string[]): string | undefined {
  const flag = args.findIndex((arg) => /^--(?:additional-)?mcp-config$/.test(arg));
  if (flag < 0) return undefined;
  const files = args.slice(flag + 1);
  const end = files.findIndex((arg) => arg.startsWith("--"));
  return files[(end < 0 ? files.length : end) - 1]?.replace(/^@/, "");
}

/** Runs `script` with Node in place of the CLI, recording what the CLI would have been given. */
function fakeCli(script: string) {
  const calls: Call[] = [];
  const spawnFn: SpawnFn = (_command, args, options) => {
    const configFile = configOf(args);
    calls.push({
      args,
      env: { ...options.env },
      cwd: String(options.cwd),
      ...(configFile && {
        configFile,
        config: JSON.parse(readFileSync(configFile, "utf8")) as Call["config"],
        mode: statSync(configFile).mode & 0o777,
      }),
    });
    return spawn(process.execPath, ["-e", script], options) as ReturnType<SpawnFn>;
  };
  return { calls, spawnFn: olderCodex(spawnFn) };
}

const ANSWERS: Record<string, string> = {
  "claude-cli": `console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"ok"}))`,
  codex: `console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"ok"}}));console.log(JSON.stringify({type:"turn.completed",usage:{}}))`,
};
const HANGS = "setInterval(() => {}, 1000)";
const FAILS = `console.error("server said ${SECRET}"); process.exit(1)`;

function backendFor(adapter: AdapterName, overrides: Partial<Backend> = {}) {
  return makeBackend({ id: "c", adapter, env: { CODEX_HOME }, ...overrides });
}

async function run(
  backend: Backend,
  script: string,
  input: Partial<GenerateInput> = {},
  agentTimeoutMs?: number,
) {
  const { calls, spawnFn } = fakeCli(script);
  let error: BackendError | undefined;
  try {
    const events = createCliAdapter(
      spawnFn,
      undefined,
      agentTimeoutMs,
    )(backend, {
      messages: [{ role: "user", content: "hello" }],
      attachments: [],
      signal: new AbortController().signal,
      folder: FOLDER,
      mcpServers: [NOTES, PLAIN],
      ...input,
    });
    for await (const event of events) void event;
  } catch (caught) {
    error = caught as BackendError;
  }
  const [call] = calls;
  assert.ok(call);
  return { call, error };
}

const settings = (args: string[]) =>
  args.flatMap((arg, index) => (args[index - 1] === "-c" ? [arg] : []));
const CONFIG_CLIS = ["claude-cli", "copilot"] as const;

test("Claude Code and Copilot agents get the servers in a private file, removed after the run", async () => {
  for (const adapter of CONFIG_CLIS) {
    const { call } = await run(backendFor(adapter), ANSWERS["claude-cli"] as string);
    const notes = call.config?.mcpServers.notes;
    assert.deepEqual(
      [notes?.command, notes?.args, notes?.env],
      [NOTES.command, NOTES.args, { ...notes?.env, NOTES_TOKEN: SECRET }],
      adapter,
    );
    assert.equal(call.config?.mcpServers.plain?.command, "npx");
    // Windows has no mode bits: there the user's temp folder is private already.
    if (process.platform !== "win32") assert.equal(call.mode, 0o600);
    assert.ok(!call.configFile?.startsWith(FOLDER));
    assert.ok(!call.args.join(" ").includes(SECRET));
    assert.ok(!Object.values(call.env).includes(SECRET));
    assert.ok(!existsSync(path.dirname(call.configFile as string)), `${adapter} left its file`);
  }
  assert.deepEqual(readdirSync(FOLDER), []);
});

test("the file is removed when the run fails, is stopped or times out", async () => {
  const stop = new AbortController();
  const stopped = run(backendFor("claude-cli"), HANGS, { signal: stop.signal });
  setTimeout(() => stop.abort(), 100);
  const runs: [string, Awaited<ReturnType<typeof run>>][] = [
    ["cancelled", await stopped],
    ["timeout", await run(backendFor("claude-cli"), HANGS, {}, 100)],
    ["unavailable", await run(backendFor("claude-cli"), FAILS)],
  ];
  for (const [kind, { call, error }] of runs) {
    assert.equal(error?.kind, kind);
    assert.ok(call.configFile);
    assert.ok(!existsSync(path.dirname(call.configFile)), `${kind} left its file`);
  }
  // A server's variables are kept out of the error, like any key.
  assert.doesNotMatch(runs[2]?.[1].error?.message ?? "", new RegExp(SECRET));
});

test("a chat gets no MCP servers on any CLI", async () => {
  for (const adapter of ["claude-cli", "copilot", "codex", "agy"] as const) {
    const answer = ANSWERS[adapter] ?? `console.log("ok")`;
    const { call } = await run(backendFor(adapter), answer, { folder: undefined });
    const plain = await run(backendFor(adapter), answer, {
      folder: undefined,
      mcpServers: undefined,
    });
    const comparable = (args: string[]) =>
      args.map((arg) => (arg.endsWith(".json") ? "usage file" : arg));
    assert.deepEqual(comparable(call.args), comparable(plain.call.args), adapter);
    assert.deepEqual(call.env, plain.call.env, adapter);
    assert.equal(call.configFile, undefined);
    assert.ok(!call.args.some((arg) => arg.includes("mcp_servers")));
    // Nor when an invocation is handed some by mistake.
    const mcp = { configFile: "servers.json", settings: ["mcp_servers.a.command='x'"] };
    const { args } = buildInvocation(
      backendFor(adapter),
      "hi",
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      [],
      mcp,
    );
    assert.deepEqual(args, buildInvocation(backendFor(adapter), "hi").args, adapter);
  }
});

test("an unattended Claude Code agent gets them beside the repo's own, still strict", async () => {
  const repo = path.join(ROOT, "with-mcp");
  mkdirSync(repo);
  writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
  const { call } = await run(backendFor("claude-cli"), ANSWERS["claude-cli"] as string, {
    folder: repo,
    unattended: true,
  });
  const at = call.args.indexOf("--mcp-config");
  assert.ok(call.args.includes("--strict-mcp-config"));
  assert.deepEqual(call.args.slice(at + 1, at + 3), [
    path.join(repo, ".mcp.json"),
    call.configFile,
  ]);
  assert.ok(call.args[at + 3]?.startsWith("--"));
  assert.ok(call.config?.mcpServers.notes);
});

test("the key a Claude Code backend signs in with doesn't reach the servers", async () => {
  const backend = backendFor("claude-cli", {
    baseUrl: "https://host.test/api",
    apiKey: "sk-host-key-1234",
    login: { CLAUDE_CODE_OAUTH_TOKEN: "person-token" },
  });
  const { call } = await run(backend, ANSWERS["claude-cli"] as string);
  assert.equal(call.env.ANTHROPIC_AUTH_TOKEN, "sk-host-key-1234");
  for (const name of ["notes", "plain"]) {
    const env = call.config?.mcpServers[name]?.env as Record<string, string>;
    // Claude Code passes its environment on, so a name left out would be inherited.
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "", name);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "", name);
  }
  assert.ok(!JSON.stringify(call.config).includes("sk-host-key-1234"));
});

test("a Codex agent gets the servers as settings, with their variables in its environment", async () => {
  const { call } = await run(backendFor("codex"), ANSWERS.codex as string);
  assert.deepEqual(
    settings(call.args).filter((setting) => !setting.startsWith("service_tier")),
    [
      `mcp_servers.notes.command='${NOTES.command}'`,
      `mcp_servers.notes.args=[${NOTES.args.map((arg) => `'${arg}'`).join(",")}]`,
      "mcp_servers.notes.env_vars=['NOTES_TOKEN']",
      // Kept from the commands the agent runs.
      "shell_environment_policy.set.NOTES_TOKEN=''",
      "mcp_servers.plain.command='npx'",
      "mcp_servers.plain.args=['-y','some-server']",
    ],
  );
  assert.equal(call.env.NOTES_TOKEN, SECRET);
  assert.ok(!call.args.join(" ").includes(SECRET));
  // Settings come before the prompt's "-", and before a resumed session's id.
  assert.equal(call.args.at(-1), "-");
});

test("Codex goes without a server it can't be given safely", async () => {
  const home = path.join(ROOT, "codex-mine");
  mkdirSync(home);
  writeFileSync(path.join(home, "config.toml"), '[mcp_servers.mine]\nurl = "https://a.test"\n');
  const server = (name: string, env?: Record<string, string>, args: string[] = []) => ({
    name,
    command: "npx",
    args,
    env,
  });
  const { call } = await run(backendFor("codex", { env: { CODEX_HOME: home } }), ANSWERS.codex!, {
    mcpServers: [
      server("mine"), // Codex has its own, and would merge the two.
      server("changes-codex", { OPENAI_API_KEY: "k" }),
      server("changes-path", { PATH: "/elsewhere" }),
      server("first", { SHARED: "one" }),
      server("clash", { SHARED: "two" }),
      server("same", { SHARED: "one" }),
      server("odd.name"),
      server("odd.name"),
    ],
  });
  const names = settings(call.args).flatMap(
    (setting) => /^mcp_servers\.([^.]+)\.command/.exec(setting)?.[1] ?? [],
  );
  assert.deepEqual(names, ["first", "same", "odd_name"]);
  assert.equal(call.env.SHARED, "one");
  assert.notEqual(call.env.PATH ?? call.env.Path, "/elsewhere");
  assert.equal(call.env.OPENAI_API_KEY, undefined);
});

test("a Codex server whose arguments Windows would run as a command is left out there", async () => {
  const { call } = await run(backendFor("codex"), ANSWERS.codex as string, {
    mcpServers: [
      { name: "quoted", command: "npx", args: ['{"a":1}', "it's here", "a & b"] },
      { name: "breaks-out", command: "npx", args: ['" & calc'] },
    ],
  });
  const args = settings(call.args).filter((setting) => setting.includes(".args="));
  const quoted = `mcp_servers.quoted.args=['{"a":1}','''it's here''','a & b']`;
  if (process.platform === "win32") assert.deepEqual(args, []);
  else assert.deepEqual(args, [quoted, `mcp_servers.breaks-out.args=['" & calc']`]);
});

test("finds the MCP servers a Codex config sets up, however it spells them", () => {
  const config = `
model = "gpt"
mcp_servers.dotted.command = "a"
[mcp_servers.table]
command = "b"
[mcp_servers."quoted name".env]
KEY = "v"
[mcp_servers]
inline = { command = "c" }
[other.notes]
command = "d"
`;
  assert.deepEqual([...codexServerNames(config)].sort(), [
    "dotted",
    "inline",
    "quoted name",
    "table",
  ]);
});

test("Antigravity, which takes servers only from its own files, runs without them", async () => {
  const answer = `console.log("{}")`;
  const { call } = await run(backendFor("agy"), answer);
  const { call: plain } = await run(backendFor("agy"), answer, { mcpServers: undefined });
  assert.deepEqual(call.args, plain.args);
  assert.deepEqual(call.env, plain.env);
});

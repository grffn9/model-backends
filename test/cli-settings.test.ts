import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import type { AdapterName, GenerateInput } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const FOLDER = mkdtempSync(path.join(os.tmpdir(), "model-backends-settings-test "));
after(() => rmSync(FOLDER, { recursive: true, force: true }));

const HOOKS = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x & y" }] }] };
const SETTINGS = {
  claude: { hooks: HOOKS },
  codex: { tool_output_token_limit: 4000, hide_agent_reasoning: true },
};

const valueOf = (args: string[], flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

/** Runs a CLI's adapter on a stand-in that exits with `code`, and returns what it was given. */
async function run(adapter: AdapterName, input: Partial<GenerateInput>, code = 0) {
  let args: string[] = [];
  let file: { name: string; content: unknown; mode: number } | undefined;
  const spawnFn: SpawnFn = (_command, given, options) => {
    args = given;
    const name = valueOf(given, "--settings");
    if (name && !name.startsWith("{")) {
      file = {
        name,
        content: JSON.parse(readFileSync(name, "utf8")),
        mode: statSync(name).mode & 0o777,
      };
    }
    return spawn(process.execPath, ["-e", `process.exit(${code})`], options) as ReturnType<SpawnFn>;
  };
  const events = createCliAdapter(spawnFn)(makeBackend({ id: "c", adapter }), {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
    ...input,
  });
  // The stand-in answers nothing, so each run ends in a failure.
  await assert.rejects(async () => {
    for await (const event of events) void event;
  });
  return { args, file };
}

test("a Claude Code agent gets its run's settings in a private file, removed after the run", async () => {
  for (const code of [0, 1]) {
    const { args, file } = await run(
      "claude-cli",
      { folder: FOLDER, unattended: true, cliSettings: SETTINGS },
      code,
    );
    // Claude Code takes one --settings, so the file has the lean run's as well.
    assert.equal(args.filter((arg) => arg === "--settings").length, 1);
    assert.deepEqual(file?.content, { outputStyle: "default", hooks: HOOKS });
    if (process.platform !== "win32") assert.equal(file?.mode, 0o600);
    assert.ok(file && !existsSync(path.dirname(file.name)));
    assert.ok(!args.some((arg) => arg.includes("tool_output_token_limit")));
  }
  assert.deepEqual(readdirSync(FOLDER), []);
});

test("an attended Claude Code agent's settings leave the user's output style alone", async () => {
  const { args, file } = await run("claude-cli", { folder: FOLDER, cliSettings: SETTINGS });
  assert.deepEqual(file?.content, { hooks: HOOKS });
  assert.ok(!args.includes("--strict-mcp-config"));
});

test("a Codex agent gets its run's settings with -c, on a resumed session too", async () => {
  for (const session of [undefined, { id: "abc" }]) {
    const { args } = await run("codex", { folder: FOLDER, session, cliSettings: SETTINGS });
    for (const setting of ["tool_output_token_limit=4000", "hide_agent_reasoning=true"]) {
      assert.equal(args[args.indexOf(setting) - 1], "-c", setting);
    }
    assert.equal(args.at(-1), "-");
    assert.ok(!args.includes("--settings"));
  }
});

test("a chat, and an agent given no settings, run as before", async () => {
  const comparable = (args: string[]) =>
    args.map((arg) => (arg.endsWith(".json") ? "usage file" : arg));
  for (const adapter of ["claude-cli", "codex", "copilot", "agy"] as const) {
    const chat = await run(adapter, { cliSettings: SETTINGS });
    assert.deepEqual(comparable(chat.args), comparable((await run(adapter, {})).args), adapter);
    assert.equal(chat.file, undefined);
    const other = adapter === "codex" ? { claude: SETTINGS.claude } : { codex: SETTINGS.codex };
    const agent = await run(adapter, { folder: FOLDER, cliSettings: other });
    const plain = await run(adapter, { folder: FOLDER });
    assert.deepEqual(comparable(agent.args), comparable(plain.args), adapter);
  }
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  AgentStream,
  describeTool,
  parseCopilotUsage,
  unwrapShell,
  usageSince,
} from "../src/adapters/agent-stream.ts";
import type { StreamEvent } from "../src/adapters/agent-stream.ts";
import { buildInvocation, createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { BackendError } from "../src/types.ts";
import type { AdapterName, OutputEvent, StepEvent } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "agent-stream");
const FOLDER = path.join(os.tmpdir(), "agent-repo");

/** A recorded sample, with __FOLDER__ swapped for a real path on this OS. */
function sample(name: string, folder = FOLDER): string {
  const escape = (text: string) => JSON.stringify(text).slice(1, -1);
  return readFileSync(path.join(FIXTURES, name), "utf8")
    .replaceAll("__FOLDER__/", escape(folder + path.sep))
    .replaceAll("__FOLDER__", escape(folder));
}

/** Feeds a sample in uneven chunks, as a pipe would, so lines arrive split. */
function parse(adapter: AdapterName, text: string, folder = FOLDER) {
  const stream = new AgentStream(adapter, folder);
  const events: StreamEvent[] = [];
  for (let at = 0; at < text.length; at += 97) events.push(...stream.push(text.slice(at, at + 97)));
  const outcome = stream.finish();
  const all = [...events, ...outcome.steps];
  const steps = all.filter((event): event is StepEvent => event.type === "step");
  return { ...outcome, steps };
}

const summaries = (events: StreamEvent[]) =>
  events.flatMap((event) => (event.type === "step" ? [event.summary] : []));

test("Claude Code's stream-json shows each tool call and ends with its result", () => {
  const { steps, text, fatal } = parse("claude-cli", sample("claude.jsonl"));
  assert.deepEqual(summaries(steps), ["Wrote hello.txt", "Ran `git status --short`"]);
  assert.deepEqual(
    steps.map((step) => step.tool),
    ["Write", "Bash"],
  );
  assert.equal(
    text,
    "`git status --short` printed `?? hello.txt`, showing the new file is untracked.",
  );
  assert.equal(fatal, false);
});

test("Claude Code's structured output is the answer, over what it says around it", () => {
  const result = (extra: Record<string, unknown>) =>
    `${JSON.stringify({ type: "result", subtype: "success", result: "Here it is.", ...extra })}\n`;
  const reply = { goal: "Add stops", question: null };
  assert.deepEqual(
    JSON.parse(parse("claude-cli", result({ structured_output: reply })).text),
    reply,
  );
  // It leaves the field out when it has none, such as when Claude declined.
  assert.equal(parse("claude-cli", result({})).text, "Here it is.");
});

test("Antigravity's stream-json shows each tool once and joins the streamed answer", () => {
  const { steps, text } = parse("agy", sample("agy.jsonl"));
  assert.deepEqual(summaries(steps), ["Wrote hello.txt", "Ran `git status --short`"]);
  assert.equal(
    text,
    "The command printed `?? hello.txt`, indicating that `hello.txt` is an untracked file.\n",
  );
});

test("Codex's JSON events show what it said and ran, unwrapping the shell", () => {
  const { steps, text } = parse("codex", sample("codex.jsonl"));
  assert.deepEqual(summaries(steps), [
    "I’ll create `hello.txt`, then run the requested Git status command.",
    "Ran `Set-Content -LiteralPath hello.txt -Value hi -NoNewline; git status --short`",
  ]);
  assert.equal(steps[0]?.tool, "message");
  assert.equal(text, "`git status --short` printed `?? hello.txt`.");
});

test("Copilot's JSON events show narration, patches and commands", () => {
  const { steps, text } = parse("copilot", sample("copilot.jsonl"));
  assert.deepEqual(summaries(steps), [
    "I'll create hello.txt, then check git status.",
    "Created hello.txt",
    "Ran `git status --short`",
  ]);
  assert.equal(text, "`git status --short` printed `?? hello.txt`.");
});

test("Copilot's quota error is kept for classifying the failure", () => {
  const { text, errors, fatal } = parse("copilot", sample("copilot-quota.jsonl"));
  assert.equal(text, "");
  assert.equal(fatal, false);
  assert.match(errors[0] ?? "", /exceeded your monthly quota/);
});

test("a message is narration if the agent goes on, and the answer if it is last", () => {
  const stream = new AgentStream("codex", FOLDER);
  const line = (value: unknown) => `${JSON.stringify(value)}\n`;
  const message = (text: string) =>
    line({ type: "item.completed", item: { type: "agent_message", text } });
  assert.deepEqual(stream.push(message("Looking around first.")), []);
  assert.deepEqual(summaries(stream.push(message("Now the fix."))), ["Looking around first."]);
  assert.deepEqual(stream.push(message("Done: fixed it.")).length, 1);
  assert.equal(stream.finish().text, "Done: fixed it.");
});

test("a failed result is fatal and gives no answer, even after narration", () => {
  const stream = new AgentStream("claude-cli", FOLDER);
  stream.push(
    [
      { type: "assistant", message: { content: [{ type: "text", text: "Starting." }] } },
      {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "API Error: 529",
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n"),
  );
  const outcome = stream.finish();
  assert.equal(outcome.fatal, true);
  assert.equal(outcome.text, "");
  assert.match(outcome.errors[0] ?? "", /API Error: 529/);
});

test("output that is not JSON still comes through as the answer", () => {
  const stream = new AgentStream("copilot", FOLDER);
  stream.push("plain answer from an older CLI\n");
  assert.equal(stream.finish().text, "plain answer from an older CLI");
});

test("tool calls get short summaries, with paths relative to the folder", () => {
  const inside = path.join(FOLDER, "src", "login.ts");
  const outside = path.join(os.tmpdir(), "elsewhere", "notes.md");
  assert.equal(
    describeTool("Edit", { file_path: inside }, FOLDER),
    `Edited ${path.join("src", "login.ts")}`,
  );
  assert.equal(describeTool("Read", { file_path: outside }, FOLDER), `Read ${outside}`);
  assert.equal(describeTool("Grep", { pattern: "TODO" }), "Searched for `TODO`");
  assert.equal(
    describeTool("WebFetch", { url: "https://example.com" }),
    "Fetched https://example.com",
  );
  assert.equal(describeTool("TodoWrite", { todos: [] }), "Updated its plan");
  assert.equal(
    describeTool("Task", { description: "Find the bug" }),
    "Started a subagent: Find the bug",
  );
  assert.equal(describeTool("mcp__github__create_pr", {}), "Used github create_pr");
  assert.equal(describeTool("browser_click_element", {}), "Used browser_click_element");
  assert.equal(
    describeTool("Bash", { command: "npm test\nnpm run lint" }),
    "Ran `npm test npm run lint`",
  );
  assert.ok(describeTool("Bash", { command: "x".repeat(500) }).length <= 160);
});

test("shell wrappers are taken off commands", () => {
  assert.equal(unwrapShell("/bin/bash -lc 'npm test'"), "npm test");
  assert.equal(unwrapShell(`"C:\\pwsh.exe" -Command 'git status'`), "git status");
  assert.equal(unwrapShell("npm test"), "npm test");
  assert.equal(unwrapShell("node -c 'x'"), "node -c 'x'");
  // A here-string and a tail after the quote still lose the wrapper.
  const pwsh = `"C:\\\\WINDOWS\\\\powershell.exe" -Command "@'\nhi\n'@ | Set-Content a.txt" 2>&1`;
  assert.equal(unwrapShell(pwsh), `@'\nhi\n'@ | Set-Content a.txt" 2>&1`);
});

test("agent invocations ask each CLI for its JSON stream; Antigravity and Copilot chats stay plain text", () => {
  const args = (adapter: AdapterName, agent: boolean) =>
    buildInvocation(makeBackend({ id: "c", adapter }), "hi", undefined, agent).args.join(" ");
  assert.match(args("claude-cli", true), /--output-format stream-json --verbose/);
  assert.match(args("claude-cli", false), /--output-format json/);
  assert.match(args("agy", true), /--output-format stream-json/);
  assert.doesNotMatch(args("agy", false), /--output-format/);
  assert.match(args("codex", true), /--json/);
  assert.match(args("codex", false), /--json/);
  assert.match(args("copilot", true), /--output-format json/);
  assert.doesNotMatch(args("copilot", true), /(^| )-s( |$)/);
  assert.match(args("copilot", false), /^-s /);
});

const LEAN_FLAGS = [
  "--exclude-dynamic-system-prompt-sections",
  "--settings",
  "--strict-mcp-config",
];

test("an unattended Claude Code agent runs lean: shared cache, default style, the repo's MCP only", () => {
  const backend = makeBackend({ id: "c", adapter: "claude-cli" });
  const mcpConfig = path.join(FOLDER, ".mcp.json");
  const { args } = buildInvocation(backend, "hi", undefined, true, { mcpConfig });
  assert.ok(args.includes("--exclude-dynamic-system-prompt-sections"));
  assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}"), {
    outputStyle: "default",
  });
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--mcp-config") + 1], mcpConfig);
  // Still an agent: tools on, JSON steps, and nothing that drops the user's hooks or CLAUDE.md.
  assert.ok(args.includes("--dangerously-skip-permissions"));
  assert.match(args.join(" "), /--output-format stream-json --verbose/);
  assert.ok(!args.includes("--bare"));
  assert.ok(!args.includes("--setting-sources"));

  // A repo with no .mcp.json gets no MCP servers at all.
  const bare = buildInvocation(backend, "hi", undefined, true, {}).args;
  assert.ok(bare.includes("--strict-mcp-config"));
  assert.ok(!bare.includes("--mcp-config"));
});

test("an interactive agent keeps the user's full Claude Code setup", () => {
  const { args } = buildInvocation(
    makeBackend({ id: "c", adapter: "claude-cli" }),
    "hi",
    undefined,
    true,
  );
  for (const flag of [...LEAN_FLAGS, "--mcp-config"]) assert.ok(!args.includes(flag), flag);
});

test("an unattended Copilot agent drops the built-in MCP servers; an interactive one keeps them", () => {
  const backend = makeBackend({ id: "c", adapter: "copilot" });
  const lean = buildInvocation(backend, "hi", undefined, true, {}).args;
  assert.ok(lean.includes("--disable-builtin-mcps"));
  // Still an agent: tools on and JSON steps.
  assert.ok(lean.includes("--allow-all-tools"));
  assert.match(lean.join(" "), /--output-format json/);
  const interactive = buildInvocation(backend, "hi", undefined, true).args;
  assert.ok(!interactive.includes("--disable-builtin-mcps"));
});

test("an unattended Codex agent searches the web cache, not live pages; an interactive one doesn't change", () => {
  const backend = makeBackend({ id: "c", adapter: "codex" });
  const settings = (args: string[]) =>
    args.flatMap((arg, i) => (args[i - 1] === "-c" ? [arg] : []));
  const lean = buildInvocation(backend, "hi", undefined, true, {}).args;
  assert.ok(settings(lean).includes("web_search=cached"));
  assert.ok(lean.includes("--dangerously-bypass-approvals-and-sandbox"));
  const interactive = buildInvocation(backend, "hi", undefined, true).args;
  assert.ok(!settings(interactive).some((setting) => setting.startsWith("web_search=")));
  // A resumed run keeps the setting, since `exec resume` takes the run's options as its own.
  const resumed = buildInvocation(backend, "hi", undefined, true, {}, { id: "abc" }).args;
  assert.ok(settings(resumed).includes("web_search=cached"));
});

test("unattended changes nothing for chats or for Antigravity", () => {
  const lean = { mcpConfig: path.join(FOLDER, ".mcp.json") };
  for (const adapter of ["claude-cli", "codex", "copilot"] as const) {
    const backend = makeBackend({ id: "c", adapter });
    assert.deepEqual(
      buildInvocation(backend, "hi", undefined, false, lean),
      buildInvocation(backend, "hi", undefined, false),
      adapter,
    );
  }
  const agy = makeBackend({ id: "c", adapter: "agy" });
  assert.deepEqual(
    buildInvocation(agy, "hi", undefined, true, lean),
    buildInvocation(agy, "hi", undefined, true),
  );
});

/** Runs a Node script that prints a sample slowly, in place of the real CLI. */
function printsSample(text: string, exitCode = 0): SpawnFn {
  const script = `
    const lines = ${JSON.stringify(text.trim().split("\n"))};
    let i = 0;
    const next = () => {
      if (i === lines.length) process.exit(${exitCode});
      process.stdout.write(lines[i++] + "\\n", () => setTimeout(next, 5));
    };
    next();`;
  return ((_command, _args, options) =>
    spawn(process.execPath, ["-e", script], options)) as SpawnFn;
}

async function drainAgent(
  spawnFn: SpawnFn,
  adapter: AdapterName,
  folder: string,
  unattended?: boolean,
) {
  const events: OutputEvent[] = [];
  const run = createCliAdapter(spawnFn)(makeBackend({ id: "c", adapter }), {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
    folder,
    unattended,
  });
  for await (const event of run) events.push(event);
  return events;
}

test("the CLI adapter streams an agent's steps before its answer", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agent-"));
  try {
    const events = await drainAgent(
      printsSample(sample("claude.jsonl", folder)),
      "claude-cli",
      folder,
    );
    assert.deepEqual(
      events.map((event) => event.type),
      ["step", "step", "usage", "text"],
    );
    const last = events.at(-1);
    assert.match(last?.type === "text" ? last.text : "", /printed `\?\? hello\.txt`/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("Claude Code agents run commands in the foreground, since -p exits before background ones finish", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agent-"));
  try {
    const envs: Record<string, string | undefined>[] = [];
    const recording =
      (inner: SpawnFn): SpawnFn =>
      (command, args, options) => {
        envs.push({ ...options.env });
        return inner(command, args, options);
      };
    await drainAgent(recording(printsSample(sample("claude.jsonl", folder))), "claude-cli", folder);
    const [claude] = envs;
    assert.equal(claude?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
    // A full test suite gets an hour in the foreground, inside the agent's own two hours.
    assert.equal(claude?.BASH_DEFAULT_TIMEOUT_MS, String(60 * 60_000));
    assert.equal(claude?.BASH_MAX_TIMEOUT_MS, String(60 * 60_000));
    assert.equal(claude?.NO_COLOR, "1");

    // Chats have no tools to background, and other CLIs don't read these settings.
    const chat = buildInvocation(makeBackend({ id: "c", adapter: "claude-cli" }), "hi");
    assert.equal(chat.env, undefined);
    for (const adapter of ["agy", "codex", "copilot"] as const) {
      const agent = buildInvocation(makeBackend({ id: "c", adapter }), "hi", undefined, true);
      assert.equal(agent.env, undefined, adapter);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an unattended run loads MCP servers from the folder's own .mcp.json, when it has one", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agent-"));
  try {
    const calls: string[][] = [];
    const recording: SpawnFn = (command, args, options) => {
      calls.push(args);
      return printsSample(sample("claude.jsonl", folder))(command, args, options);
    };
    await drainAgent(recording, "claude-cli", folder, true);
    writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    await drainAgent(recording, "claude-cli", folder, true);
    await drainAgent(recording, "claude-cli", folder);

    const [without, withFile, interactive] = calls;
    assert.ok(without?.includes("--strict-mcp-config"));
    assert.ok(!without?.includes("--mcp-config"));
    assert.equal(withFile?.[withFile.indexOf("--mcp-config") + 1], path.join(folder, ".mcp.json"));
    assert.ok(!interactive?.includes("--strict-mcp-config"));
    assert.ok(!interactive?.includes("--exclude-dynamic-system-prompt-sections"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("an agent out of monthly quota is a rate limit until next month", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agent-"));
  try {
    await assert.rejects(
      drainAgent(printsSample(sample("copilot-quota.jsonl", folder), 1), "copilot", folder),
      (error: BackendError) =>
        error.kind === "rate_limit" &&
        (error.retryAfterMs ?? 0) > 0 &&
        /monthly quota/.test(error.message),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a fatal result on exit 0 still fails the run", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agent-"));
  const result = JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: "You've hit your limit",
  });
  try {
    await assert.rejects(
      drainAgent(printsSample(result), "claude-cli", folder),
      (error: BackendError) => error.kind === "rate_limit",
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("each CLI's agent stream gives the usage it reports, cache and reasoning included", () => {
  // Claude Code sums every model the run used, here a small one it calls for itself as well.
  assert.deepEqual(parse("claude-cli", sample("claude.jsonl")).usage, {
    inputTokens: 926 + 4 + 36407 + 36849,
    cachedInputTokens: 36407,
    cacheWriteTokens: 36849,
    outputTokens: 16 + 248,
    reasoningTokens: 0,
    costUsd: 0.00886427,
  });
  assert.deepEqual(parse("codex", sample("codex.jsonl")).usage, {
    inputTokens: 26663,
    cachedInputTokens: 13056,
    cacheWriteTokens: 0,
    outputTokens: 92,
    reasoningTokens: 0,
  });
  // Antigravity counts cache reads apart from input, and thinking apart from output.
  assert.deepEqual(parse("agy", sample("agy.jsonl")).usage, {
    inputTokens: 14129 + 15345,
    cachedInputTokens: 15345,
    outputTokens: 161,
    reasoningTokens: 0,
  });
  // Copilot's stream has no token counts: they come from its usage file.
  assert.equal(parse("copilot", sample("copilot.jsonl")).usage, null);
});

test("chats in JSON give the same usage: Claude Code's single result and Codex's events", () => {
  const claude = parse("claude-cli", sample("claude-chat.jsonl"));
  assert.equal(claude.text, "hi");
  assert.deepEqual(claude.usage, {
    inputTokens: 2 + 658 + 8011,
    cachedInputTokens: 658,
    cacheWriteTokens: 8011,
    outputTokens: 4,
    reasoningTokens: 0,
    costUsd: 0.0016109800000000001,
  });
  const codex = parse("codex", sample("codex-chat.jsonl"));
  assert.equal(codex.text, "hi");
  assert.deepEqual(codex.usage, {
    inputTokens: 12020,
    cachedInputTokens: 8704,
    cacheWriteTokens: 0,
    outputTokens: 5,
    reasoningTokens: 0,
  });
});

test("Codex's last turn has the session's total, and a failed Claude Code run reports usage", () => {
  const codex = new AgentStream("codex", FOLDER);
  const turn = (input: number, output: number) =>
    `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: input, output_tokens: output } })}\n`;
  codex.push(turn(100, 10) + turn(150, 15));
  assert.deepEqual(codex.finish().usage, { inputTokens: 150, outputTokens: 15 });

  const claude = new AgentStream("claude-cli", FOLDER);
  claude.push(
    JSON.stringify({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      total_cost_usd: 0.5,
      usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 9 },
    }),
  );
  const outcome = claude.finish();
  assert.equal(outcome.fatal, true);
  assert.deepEqual(outcome.usage, {
    inputTokens: 10,
    cachedInputTokens: 3,
    outputTokens: 9,
    costUsd: 0.5,
  });
});

test("usage is null when a CLI reports none, so the run stays an estimate", () => {
  const stream = new AgentStream("claude-cli", FOLDER);
  stream.push(`${JSON.stringify({ type: "result", subtype: "success", result: "hi" })}\n`);
  assert.equal(stream.finish().usage, null);
  const plain = new AgentStream("codex", FOLDER);
  plain.push("an older CLI printing text\n");
  assert.equal(plain.finish().usage, null);
});

test("Copilot's usage file gives tokens per model and its AI credits", () => {
  const read = (name: string) => readFileSync(path.join(FIXTURES, name), "utf8");
  assert.deepEqual(parseCopilotUsage(read("copilot-usage.json")), {
    inputTokens: 18591,
    cachedInputTokens: 10870,
    cacheWriteTokens: 7718,
    outputTokens: 1032,
    reasoningTokens: 64,
    credits: 3.0708,
  });
  // A run stopped by its quota used nothing, and says so.
  assert.deepEqual(parseCopilotUsage(read("copilot-usage-quota.json")), {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    credits: 0,
  });
  // Credits it couldn't price are left out rather than counted as none.
  const unpriced = JSON.parse(read("copilot-usage.json")) as Record<string, unknown>;
  unpriced.aiCreditsStatus = "unavailable";
  assert.equal(parseCopilotUsage(JSON.stringify(unpriced))?.credits, undefined);
  assert.equal(parseCopilotUsage("not json"), null);
  assert.equal(parseCopilotUsage("{}"), null);
});

test("chats ask Claude Code and Codex for JSON, and Copilot for a usage file", () => {
  const backend = (adapter: AdapterName) => makeBackend({ id: "c", adapter });
  const claude = buildInvocation(backend("claude-cli"), "hi");
  assert.match(claude.args.join(" "), /--output-format json/);
  assert.equal(claude.json, true);
  const codex = buildInvocation(backend("codex"), "hi");
  assert.ok(codex.args.includes("--json"));
  assert.equal(codex.json, true);
  for (const agent of [false, true]) {
    const copilot = buildInvocation(
      backend("copilot"),
      "hi",
      undefined,
      agent,
      undefined,
      undefined,
      "usage.json",
    );
    assert.match(copilot.args.join(" "), /--usage-output-file usage\.json/);
  }
});

/** Prints a sample like printsSample, and writes Copilot's usage file where it is asked to. */
function writesUsage(text: string, usage: string | null, exitCode = 0): SpawnFn {
  return (command, args, options) => {
    const at = args.indexOf("--usage-output-file");
    if (usage !== null && at !== -1) writeFileSync(args[at + 1] as string, usage);
    return printsSample(text, exitCode)(command, args, options);
  };
}

async function drainChat(spawnFn: SpawnFn, adapter: AdapterName) {
  const events: OutputEvent[] = [];
  const run = createCliAdapter(spawnFn)(makeBackend({ id: "c", adapter }), {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
  });
  for await (const event of run) events.push(event);
  return events;
}

const usageOf = (events: OutputEvent[]) => events.filter((event) => event.type === "usage").at(-1);

test("the CLI adapter yields the usage a chat reports with its answer", async () => {
  const claude = await drainChat(printsSample(sample("claude-chat.jsonl")), "claude-cli");
  assert.deepEqual(
    claude.filter((event) => event.type === "text"),
    [{ type: "text", text: "hi" }],
  );
  assert.equal(usageOf(claude)?.type === "usage" && usageOf(claude)?.outputTokens, 4);

  const codex = await drainChat(printsSample(sample("codex-chat.jsonl")), "codex");
  assert.deepEqual(usageOf(codex), {
    type: "usage",
    inputTokens: 12020,
    cachedInputTokens: 8704,
    cacheWriteTokens: 0,
    outputTokens: 5,
    reasoningTokens: 0,
  });

  const usage = readFileSync(path.join(FIXTURES, "copilot-usage.json"), "utf8");
  const copilot = await drainChat(writesUsage("hi there", usage), "copilot");
  assert.deepEqual(
    copilot.filter((event) => event.type === "text"),
    [{ type: "text", text: "hi there\n" }],
  );
  const reported = usageOf(copilot);
  assert.equal(reported?.type === "usage" && reported.credits, 3.0708);
});

test("a Copilot agent's usage file is read, and a failed run still reports its usage first", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agent-"));
  const quota = readFileSync(path.join(FIXTURES, "copilot-usage-quota.json"), "utf8");
  try {
    const usage = readFileSync(path.join(FIXTURES, "copilot-usage.json"), "utf8");
    const events = await drainAgent(
      writesUsage(sample("copilot.jsonl", folder), usage),
      "copilot",
      folder,
    );
    assert.deepEqual(
      events.map((event) => event.type),
      ["step", "step", "step", "usage", "text"],
    );

    const seen: OutputEvent[] = [];
    const run = createCliAdapter(writesUsage(sample("copilot-quota.jsonl", folder), quota, 1))(
      makeBackend({ id: "c", adapter: "copilot" }),
      {
        messages: [{ role: "user", content: "hello" }],
        attachments: [],
        signal: new AbortController().signal,
        folder,
      },
    );
    await assert.rejects(async () => {
      for await (const event of run) seen.push(event);
    }, BackendError);
    assert.equal(usageOf(seen)?.type, "usage");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a CLI that reports no usage yields none, so the caller can mark it estimated", async () => {
  const events = await drainChat(writesUsage("hi there", null), "copilot");
  assert.equal(usageOf(events), undefined);
  const claude = await drainChat(
    printsSample(JSON.stringify({ type: "result", subtype: "success", result: "hi" })),
    "claude-cli",
  );
  assert.equal(usageOf(claude), undefined);
});

test("a session's usage since an earlier total of it", () => {
  const earlier = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 60, costUsd: 0.25 };
  const total = {
    inputTokens: 180,
    outputTokens: 14,
    cachedInputTokens: 140,
    costUsd: 0.3,
    reasoningTokens: 3,
  };
  const since = usageSince(total, earlier);
  assert.equal(since?.inputTokens, 80);
  assert.equal(since?.outputTokens, 4);
  assert.equal(since?.cachedInputTokens, 80);
  assert.ok(Math.abs((since?.costUsd ?? 0) - 0.05) < 1e-9);
  // The earlier total had no reasoning count, so this run's share of it is unknown.
  assert.equal(since?.reasoningTokens, undefined);
  // Totals that went down aren't the same session's, so nothing is reported.
  assert.equal(usageSince(earlier, total), null);
  assert.equal(usageSince({ ...total, costUsd: 0.1 }, earlier), null);
});

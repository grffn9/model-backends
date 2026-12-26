import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { buildInvocation, createCliAdapter, forgetCliSession } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { runWithFallback } from "../src/fallback.ts";
import type { RunEvent } from "../src/fallback.ts";
import type { AdapterName, Adapter, GenerateInput, OutputEvent } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "agent-stream");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempFolder(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-sessions-"));
  folders.push(folder);
  return folder;
}

const agentArgs = (adapter: AdapterName, session?: { id?: string }) =>
  buildInvocation(makeBackend({ id: "c", adapter }), "hi", undefined, true, undefined, session);

/** The value after a flag, or undefined when the flag isn't there. */
const after = (args: string[], flag: string) => {
  const at = args.indexOf(flag);
  return at === -1 ? undefined : args[at + 1];
};

test("without a session, agent runs keep nothing, as before", () => {
  assert.ok(agentArgs("claude-cli").args.includes("--no-session-persistence"));
  assert.ok(agentArgs("codex").args.includes("--ephemeral"));
  for (const adapter of ["claude-cli", "codex", "copilot", "agy"] as const) {
    assert.equal(agentArgs(adapter).sessionId, undefined, adapter);
  }
});

test("an unattended Claude Code agent keeps its session and its lean setup together", () => {
  const { args } = buildInvocation(
    makeBackend({ id: "c", adapter: "claude-cli" }),
    "hi",
    undefined,
    true,
    {},
    { id: "abc-123" },
  );
  assert.ok(args.includes("--exclude-dynamic-system-prompt-sections"));
  assert.equal(after(args, "--resume"), "abc-123");
  assert.ok(!args.includes("--no-session-persistence"));
});

test("Claude Code starts a kept session under an id it is given, and resumes it", () => {
  const started = agentArgs("claude-cli", {});
  assert.ok(!started.args.includes("--no-session-persistence"));
  assert.match(started.sessionId ?? "", UUID);
  assert.equal(after(started.args, "--session-id"), started.sessionId);
  assert.ok(!started.args.includes("--resume"));

  const resumed = agentArgs("claude-cli", { id: "abc-123" });
  assert.equal(after(resumed.args, "--resume"), "abc-123");
  assert.ok(!resumed.args.includes("--session-id"));
  assert.ok(!resumed.args.includes("--no-session-persistence"));
  assert.equal(resumed.sessionId, "abc-123");
  assert.equal(resumed.stdin, "hi");
});

test("Copilot names a new session and carries it on by the same id", () => {
  const started = agentArgs("copilot", {});
  assert.match(started.sessionId ?? "", UUID);
  assert.equal(after(started.args, "--session-id"), started.sessionId);
  const resumed = agentArgs("copilot", { id: "abc-123" });
  assert.equal(after(resumed.args, "--session-id"), "abc-123");
  assert.equal(resumed.sessionId, "abc-123");
});

test("Codex keeps a session it names itself, and resumes it with exec resume", () => {
  const started = agentArgs("codex", {});
  assert.ok(!started.args.includes("--ephemeral"));
  assert.ok(!started.args.includes("resume"));
  assert.equal(started.sessionId, undefined);

  const resumed = agentArgs("codex", { id: "abc-123" });
  const { args } = resumed;
  // --color belongs to exec, so it comes before the resume subcommand; the rest are resume's own.
  assert.deepEqual(args.slice(0, 4), ["exec", "--color", "never", "resume"]);
  assert.deepEqual(args.slice(-2), ["abc-123", "-"]);
  for (const flag of ["--json", "--dangerously-bypass-approvals-and-sandbox", "--model"]) {
    assert.ok(args.indexOf(flag) > args.indexOf("resume"), flag);
  }
  assert.ok(!args.includes("--ephemeral"));
  assert.equal(resumed.sessionId, "abc-123");
});

test("Antigravity resumes a conversation by its id", () => {
  assert.equal(agentArgs("agy", {}).sessionId, undefined);
  assert.ok(!agentArgs("agy", {}).args.includes("--conversation"));
  const resumed = agentArgs("agy", { id: "abc-123" });
  assert.equal(after(resumed.args, "--conversation"), "abc-123");
  assert.equal(resumed.args.at(-1), "hi");
});

test("chats never keep a session, even when asked", () => {
  const chat = buildInvocation(
    makeBackend({ id: "c", adapter: "claude-cli" }),
    "hi",
    undefined,
    false,
    undefined,
    { id: "abc-123" },
  );
  assert.ok(chat.args.includes("--no-session-persistence"));
  assert.ok(!chat.args.includes("--resume"));
  assert.equal(chat.sessionId, undefined);
});

/** Records what the CLI was run with, then prints a recorded sample as its output. */
function recordingCli(sample: string) {
  const runs: { args: string[]; stdin: string }[] = [];
  const spawnFn: SpawnFn = (_command, args, options) => {
    const run = { args, stdin: "" };
    runs.push(run);
    const script = `
      let input = "";
      process.stdin.on("data", (chunk) => (input += chunk));
      process.stdin.on("end", () => {
        process.stdout.write(${JSON.stringify(sample)});
      });`;
    const child = spawn(process.execPath, ["-e", script], options);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = ((chunk: unknown) => {
      run.stdin = String(chunk ?? "");
      return end(chunk as string);
    }) as typeof child.stdin.end;
    return child;
  };
  return { spawnFn, runs };
}

function sample(name: string, folder: string): string {
  const escape = (text: string) => JSON.stringify(text).slice(1, -1);
  return readFileSync(path.join(FIXTURES, name), "utf8").replaceAll("__FOLDER__", escape(folder));
}

async function drain(adapter: Adapter, name: AdapterName, input: Partial<GenerateInput>) {
  const events: OutputEvent[] = [];
  for await (const event of adapter(makeBackend({ id: "c", adapter: name }), {
    messages: [
      { role: "user", content: "first prompt" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "fix the tests" },
    ],
    attachments: [],
    signal: new AbortController().signal,
    instructions: "Be brief.",
    ...input,
  })) {
    events.push(event);
  }
  return events;
}

const sessionsOf = (events: OutputEvent[]) =>
  events.flatMap((event) => (event.type === "session" ? [event.id] : []));

test("a kept Codex or Antigravity session reports the id from the CLI's own output", async () => {
  const folder = tempFolder();
  const cases = [
    ["codex", "codex.jsonl", "01a21309-1850-70e3-bc7d-d4479e0633eb"],
    ["agy", "agy.jsonl", "34b39d1b-08ae-40ee-953a-4ec3c6988ce7"],
  ] as const;
  for (const [name, file, id] of cases) {
    const { spawnFn } = recordingCli(sample(file, folder));
    const events = await drain(createCliAdapter(spawnFn), name, { folder, session: {} });
    assert.deepEqual(sessionsOf(events), [id], name);
    // Reported before the answer, so a caller has it even if the turn fails later on.
    assert.ok(
      events.findIndex((event) => event.type === "session") <
        events.findIndex((event) => event.type === "text"),
      name,
    );
  }
});

test("a run that keeps no session reports none", async () => {
  const folder = tempFolder();
  const { spawnFn } = recordingCli(sample("codex.jsonl", folder));
  const events = await drain(createCliAdapter(spawnFn), "codex", { folder });
  assert.deepEqual(sessionsOf(events), []);
});

test("a new Claude Code session is reported under the id it was started with", async () => {
  const folder = tempFolder();
  const { spawnFn, runs } = recordingCli(sample("claude.jsonl", folder));
  const events = await drain(createCliAdapter(spawnFn), "claude-cli", { folder, session: {} });
  const [id] = sessionsOf(events);
  assert.match(id ?? "", UUID);
  assert.equal(after(runs[0]?.args ?? [], "--session-id"), id);
  assert.equal(events[0]?.type, "session");
  // A new session is told everything, as an ephemeral run is.
  assert.match(runs[0]?.stdin ?? "", /first prompt[\s\S]*first answer[\s\S]*fix the tests/);
  assert.match(runs[0]?.stdin ?? "", /Be brief\./);
});

test("carrying on a session sends only the new prompt", async () => {
  const folder = tempFolder();
  const { spawnFn, runs } = recordingCli(sample("claude.jsonl", folder));
  const events = await drain(createCliAdapter(spawnFn), "claude-cli", {
    folder,
    session: { id: "abc-123" },
  });
  assert.equal(runs[0]?.stdin, "fix the tests");
  assert.equal(after(runs[0]?.args ?? [], "--resume"), "abc-123");
  assert.deepEqual(sessionsOf(events), ["abc-123"]);
});

test("a carried-on Codex session reports its id once, not again from the output", async () => {
  const folder = tempFolder();
  const { spawnFn } = recordingCli(sample("codex.jsonl", folder));
  const events = await drain(createCliAdapter(spawnFn), "codex", {
    folder,
    session: { id: "01a21309-1850-70e3-bc7d-d4479e0633eb" },
  });
  assert.deepEqual(sessionsOf(events), ["01a21309-1850-70e3-bc7d-d4479e0633eb"]);
});

test("fallback carries on a session only on the backend it belongs to", async () => {
  const seen: (GenerateInput["session"] | undefined)[] = [];
  const adapter: Adapter = async function* (backend, input) {
    seen.push(input.session);
    if (backend.id === "first") {
      const { BackendError } = await import("../src/types.ts");
      throw new BackendError("rate_limit", "limit reached");
    }
    yield { type: "text", text: "ok" };
  };
  const events: RunEvent[] = [];
  for await (const event of runWithFallback({
    backends: [makeBackend({ id: "first" }), makeBackend({ id: "second" })],
    adapters: { openai: adapter },
    input: { messages: [{ role: "user", content: "hi" }], attachments: [], session: { id: "s1" } },
    env: {},
    hasCommand: () => true,
  })) {
    events.push(event);
  }
  assert.deepEqual(seen, [{ id: "s1" }, {}]);
});

test("forgetting a Claude Code session deletes its files from every project folder", async () => {
  const config = tempFolder();
  const project = path.join(config, "projects", "C--work-repo");
  mkdirSync(path.join(project, "abc-123", "subagents"), { recursive: true });
  writeFileSync(path.join(project, "abc-123.jsonl"), "{}\n");
  writeFileSync(path.join(project, "other.jsonl"), "{}\n");
  const backend = makeBackend({
    id: "c",
    adapter: "claude-cli",
    env: { CLAUDE_CONFIG_DIR: config },
  });
  await forgetCliSession(backend, "abc-123");
  assert.ok(!existsSync(path.join(project, "abc-123.jsonl")));
  assert.ok(!existsSync(path.join(project, "abc-123")));
  assert.ok(existsSync(path.join(project, "other.jsonl")));
});

test("forgetting a Claude Code session with no config folder looks in the home folder", async () => {
  const home = tempFolder();
  const project = path.join(home, ".claude", "projects", "repo");
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, "abc-123.jsonl"), "{}\n");
  await forgetCliSession(makeBackend({ id: "c", adapter: "claude-cli" }), "abc-123", {
    home,
    env: {},
  });
  assert.ok(!existsSync(path.join(project, "abc-123.jsonl")));
});

test("forgetting a Copilot session deletes its session-state folder", async () => {
  const copilotHome = tempFolder();
  const state = path.join(copilotHome, "session-state", "abc-123");
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, "events.jsonl"), "{}\n");
  await forgetCliSession(makeBackend({ id: "c", adapter: "copilot" }), "abc-123", {
    env: { COPILOT_HOME: copilotHome },
  });
  assert.ok(!existsSync(state));
  assert.ok(existsSync(path.join(copilotHome, "session-state")));
});

test("a hand-built Claude Code backend with no command runs claude", async () => {
  const commands: string[] = [];
  const spawnFn: SpawnFn = (command, _args, options) => {
    commands.push(command);
    return spawn(process.execPath, ["-e", ""], options);
  };
  await drain(createCliAdapter(spawnFn), "claude-cli", { folder: tempFolder() }).catch(() => {});
  assert.deepEqual(commands, ["claude"]);
});

test("forgetting a Codex or Antigravity session asks the CLI to delete it", async () => {
  const runs: { command: string; args: string[] }[] = [];
  const spawnFn: SpawnFn = (command, args, options) => {
    runs.push({ command, args });
    return spawn(process.execPath, ["-e", ""], options);
  };
  await forgetCliSession(makeBackend({ id: "c", adapter: "codex" }), "abc-123", { spawn: spawnFn });
  await forgetCliSession(makeBackend({ id: "a", adapter: "agy", command: "agy-beta" }), "abc-123", {
    spawn: spawnFn,
  });
  assert.deepEqual(runs, [
    { command: "codex", args: ["delete", "--force", "abc-123"] },
    { command: "agy-beta", args: ["conversations", "clean", "--yes", "abc-123"] },
  ]);
});

test("forgetting a session never touches a path outside the CLI's own folders", async () => {
  const config = tempFolder();
  const project = path.join(config, "projects", "repo");
  mkdirSync(project, { recursive: true });
  const outside = path.join(config, "keep.jsonl");
  writeFileSync(outside, "{}\n");
  const backend = makeBackend({
    id: "c",
    adapter: "claude-cli",
    env: { CLAUDE_CONFIG_DIR: config },
  });
  await forgetCliSession(backend, "../../keep");
  assert.ok(existsSync(outside));
});

test("forgetting a session that's already gone, or a CLI that fails, is not an error", async () => {
  const failing: SpawnFn = (_command, _args, options) =>
    spawn(process.execPath, ["-e", "process.exit(3)"], options);
  await forgetCliSession(makeBackend({ id: "c", adapter: "codex" }), "abc-123", { spawn: failing });
  const missing: SpawnFn = () => {
    throw new Error("spawn ENOENT");
  };
  await forgetCliSession(makeBackend({ id: "c", adapter: "agy" }), "abc-123", { spawn: missing });
  await forgetCliSession(makeBackend({ id: "c", adapter: "claude-cli" }), "abc-123", {
    home: tempFolder(),
    env: {},
  });
});

/** A Claude Code agent run whose result reports a session's usage so far. */
const claudeResult = (input: number, output: number, cost: number) =>
  `${JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "Done.",
    total_cost_usd: cost,
    modelUsage: { "claude-x": { inputTokens: input, outputTokens: output } },
  })}\n`;

const usageOf = (events: OutputEvent[]) =>
  events.flatMap((event) =>
    event.type === "usage" ? [{ input: event.inputTokens, output: event.outputTokens }] : [],
  );

test("a session carried on reports what each run added, not the session's running total", async () => {
  const folder = tempFolder();
  const first = recordingCli(claudeResult(100, 10, 0.5));
  const started = await drain(createCliAdapter(first.spawnFn), "claude-cli", {
    folder,
    session: {},
  });
  const [id] = sessionsOf(started);
  assert.match(id ?? "", UUID);
  assert.deepEqual(usageOf(started), [{ input: 100, output: 10 }]);

  // Claude Code, Codex and Copilot report the whole session's usage when they carry it on.
  const second = recordingCli(claudeResult(250, 14, 0.75));
  const resumed = await drain(createCliAdapter(second.spawnFn), "claude-cli", {
    folder,
    session: { id },
  });
  assert.deepEqual(usageOf(resumed), [{ input: 150, output: 4 }]);
  const cost = resumed.find((event) => event.type === "usage");
  assert.equal(cost?.type === "usage" && cost.costUsd, 0.25);
});

test("a session carried on with no earlier total known reports no usage", async () => {
  const folder = tempFolder();
  const { spawnFn } = recordingCli(claudeResult(250, 14, 0.75));
  const events = await drain(createCliAdapter(spawnFn), "claude-cli", {
    folder,
    session: { id: "d7c0e0aa-0000-4000-8000-000000000001" },
  });
  assert.deepEqual(usageOf(events), []);
  // Its total is kept, so the run after it can report its own share.
  const next = recordingCli(claudeResult(300, 20, 1));
  const after = await drain(createCliAdapter(next.spawnFn), "claude-cli", {
    folder,
    session: { id: "d7c0e0aa-0000-4000-8000-000000000001" },
  });
  assert.deepEqual(usageOf(after), [{ input: 50, output: 6 }]);
});

/** A Copilot from before --usage-output-file: it refuses the flag, as its argument parser does. */
function oldCopilot(answer = "Done.") {
  const runs: { args: string[]; stdin: string }[] = [];
  const spawnFn: SpawnFn = (_command, args, options) => {
    const run = { args, stdin: "" };
    runs.push(run);
    const script = `
      if (process.argv.includes("--usage-output-file")) {
        process.stderr.write("error: unknown option '--usage-output-file'\\n");
        process.exitCode = 1;
      } else {
        const data = { content: ${JSON.stringify(answer)}, phase: "final_answer" };
        process.stdout.write(process.argv.includes("json")
          ? JSON.stringify({ type: "assistant.message", data }) + "\\n"
          : data.content);
      }`;
    const child = spawn(process.execPath, ["-e", script, "--", ...args], options);
    const end = child.stdin.end.bind(child.stdin);
    child.stdin.end = ((chunk: unknown) => {
      run.stdin = String(chunk ?? "");
      return end(chunk as string);
    }) as typeof child.stdin.end;
    return child;
  };
  return { spawnFn, runs };
}

async function askCopilot(spawnFn: SpawnFn, command: string, input: Partial<GenerateInput> = {}) {
  const backend = makeBackend({ id: "c", adapter: "copilot", command });
  const events: OutputEvent[] = [];
  const request = {
    messages: [{ role: "user" as const, content: "hi" }],
    attachments: [],
    signal: new AbortController().signal,
    ...input,
  };
  for await (const event of createCliAdapter(spawnFn)(backend, request)) events.push(event);
  return events;
}

const answerOf = (events: OutputEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");

test("a Copilot CLI that refuses the usage flag runs without it, and isn't asked again", async () => {
  const { spawnFn, runs } = oldCopilot();
  const flagged = () => runs.map((run) => run.args.includes("--usage-output-file"));
  const events = await askCopilot(spawnFn, "copilot-old-chat");
  assert.equal(answerOf(events), "Done.");
  assert.deepEqual(usageOf(events), []);
  assert.deepEqual(flagged(), [true, false]);

  assert.equal(answerOf(await askCopilot(spawnFn, "copilot-old-chat")), "Done.");
  assert.deepEqual(flagged(), [true, false, false]);
  // Another Copilot on this computer may be newer.
  await askCopilot(spawnFn, "copilot-other");
  assert.deepEqual(flagged().slice(3), [true, false]);
});

test("a kept Copilot session keeps its id when it starts again without the usage flag", async () => {
  const { spawnFn, runs } = oldCopilot();
  const events = await askCopilot(spawnFn, "copilot-old-agent", {
    folder: tempFolder(),
    session: {},
    messages: [
      { role: "user", content: "first prompt" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "fix the tests" },
    ],
  });
  const [id] = sessionsOf(events);
  assert.match(id ?? "", UUID);
  assert.deepEqual(sessionsOf(events), [id]);
  assert.deepEqual(
    runs.map((run) => after(run.args, "--session-id")),
    [id, id],
  );
  // The session is still new, so it is told everything.
  assert.match(runs[1]?.stdin ?? "", /first prompt[\s\S]*fix the tests/);
  assert.equal(answerOf(events), "Done.");
});

test("another Copilot failure is not tried again", async () => {
  let starts = 0;
  const failing: SpawnFn = (_command, _args, options) => {
    starts += 1;
    const script = "process.stderr.write('boom'); process.exitCode = 1;";
    return spawn(process.execPath, ["-e", script], options);
  };
  await assert.rejects(askCopilot(failing, "copilot-broken"), /boom/);
  assert.equal(starts, 1);
});

test("usage a caller stopped at isn't counted again by the session's next run", async () => {
  const folder = tempFolder();
  const run = async (total: number, session: { id?: string }, stop = false) => {
    const { spawnFn } = recordingCli(claudeResult(total, 0, 0));
    const events: OutputEvent[] = [];
    const input: GenerateInput = {
      messages: [{ role: "user", content: "hi" }],
      attachments: [],
      signal: new AbortController().signal,
      folder,
      session,
    };
    const backend = makeBackend({ id: "c", adapter: "claude-cli" });
    for await (const event of createCliAdapter(spawnFn)(backend, input)) {
      events.push(event);
      if (stop && event.type === "usage") break;
    }
    return events;
  };
  const [id] = sessionsOf(await run(100, {}));
  assert.deepEqual(usageOf(await run(250, { id }, true)), [{ input: 150, output: 0 }]);
  assert.deepEqual(usageOf(await run(300, { id })), [{ input: 50, output: 0 }]);
});

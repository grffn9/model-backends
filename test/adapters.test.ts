import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import {
  buildInvocation,
  childEnv,
  classifyFailure,
  createCliAdapter,
  flatten,
} from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { anthropicAdapter } from "../src/adapters/anthropic.ts";
import { geminiAdapter } from "../src/adapters/gemini.ts";
import { errorFromStatus, parseRetryAfter, readSse } from "../src/adapters/http.ts";
import { defaultAdapters } from "../src/adapters/index.ts";
import { openaiAdapter } from "../src/adapters/openai.ts";
import { BackendError, BUILTIN_ADAPTERS } from "../src/types.ts";
import type {
  Adapter,
  Backend,
  Effort,
  FailureKind,
  GenerateInput,
  OutputEvent,
} from "../src/types.ts";
import { antFolder, makeBackend, olderCodex, ownTempFolder, removeAntFolders } from "./helpers.ts";

/** The sandbox folder's name: each user's own, where the system has user ids. */
const SANDBOX = ["model-backends-sandbox", process.getuid?.()]
  .filter((part) => part !== undefined)
  .join("-");

const realFetch = globalThis.fetch;
// The Anthropic SDK reads these from process.env, so tests point them at a temporary sign-in.
const SIGN_IN_ENV = ["ANTHROPIC_CONFIG_DIR", "ANTHROPIC_PROFILE"] as const;
const savedSignInEnv = SIGN_IN_ENV.map((name) => process.env[name]);
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.TEST_KEY;
  SIGN_IN_ENV.forEach((name, index) => {
    if (savedSignInEnv[index] === undefined) delete process.env[name];
    else process.env[name] = savedSignInEnv[index];
  });
  removeAntFolders();
});

const input = (overrides: Partial<GenerateInput> = {}): GenerateInput => ({
  messages: [{ role: "user", content: "hello" }],
  attachments: [],
  signal: new AbortController().signal,
  ...overrides,
});

async function drain(adapter: Adapter, backend: Backend, request = input()) {
  const events: OutputEvent[] = [];
  for await (const event of adapter(backend, request)) events.push(event);
  return events;
}

/** Runs an adapter that fails, and returns what it sent before it did. */
async function drainFailing(
  adapter: Adapter,
  backend: Backend,
  kind: FailureKind,
  request = input(),
  message = /./,
) {
  const events: OutputEvent[] = [];
  await assert.rejects(
    async () => {
      for await (const event of adapter(backend, request)) events.push(event);
    },
    (error: BackendError) => error.kind === kind && message.test(error.message),
  );
  return events;
}

/** Runs an adapter and cancels it at the first usage it reports. */
async function cancelAtUsage(adapter: Adapter, backend: Backend) {
  const controller = new AbortController();
  const events: OutputEvent[] = [];
  await assert.rejects(
    async () => {
      for await (const event of adapter(backend, input({ signal: controller.signal }))) {
        events.push(event);
        if (event.type === "usage") controller.abort();
      }
    },
    (error: BackendError) => error.kind === "cancelled",
  );
  return events;
}

/** Stands in for an API that sends the start of a reply, then nothing until it is cancelled. */
function fakeHangingApi(start: string): void {
  globalThis.fetch = (async (_url: string, init: RequestInit) =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode(start));
          init.signal?.addEventListener("abort", () =>
            stream.error(new DOMException("This operation was aborted", "AbortError")),
          );
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )) as typeof fetch;
}

const usageOf = (events: OutputEvent[]) => events.filter((event) => event.type === "usage");

const textOf = (events: OutputEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");

function sseResponse(lines: string[]): Response {
  return new Response(lines.map((line) => `data: ${line}\n\n`).join(""), { status: 200 });
}

/** Runs a tiny Node script in place of the real CLI. */
function fakeCli(script: string): SpawnFn {
  return ((_command, _args, options) =>
    spawn(process.execPath, ["-e", script], options)) as SpawnFn;
}

test("CLI environment drops API keys so subscriptions are not billed as API", () => {
  const env = childEnv(
    makeBackend({ id: "c", adapter: "claude-cli", env: { CLAUDE_CONFIG_DIR: "/profile" } }),
    {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "secret",
      GEMINI_API_KEY: "secret",
      DEEPSEEK_API_KEY: "secret",
      CLAUDECODE: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "secret",
      CLAUDE_CONFIG_DIR: "/wrong",
      GH_TOKEN: "secret",
    },
  );
  assert.equal(env.PATH, "/bin");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/profile");
  for (const key of [
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "DEEPSEEK_API_KEY",
    "CLAUDECODE",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "GH_TOKEN",
  ]) {
    assert.equal(env[key], undefined, key);
  }
});

test("Codex uses its ChatGPT sign-in, never an API key or another account's token", () => {
  const env = childEnv(makeBackend({ id: "x", adapter: "codex" }), {
    PATH: "/bin",
    CODEX_HOME: "/codex",
    CODEX_API_KEY: "secret",
    OPENAI_API_KEY: "secret",
    CODEX_ACCESS_TOKEN: "secret",
  });
  assert.deepEqual(env, { NO_COLOR: "1", PATH: "/bin", CODEX_HOME: "/codex" });
});

test("Copilot keeps its GitHub token", () => {
  const env = childEnv(makeBackend({ id: "c", adapter: "copilot" }), { GH_TOKEN: "token" });
  assert.equal(env.GH_TOKEN, "token");
});

test("CLI invocations disable tools", () => {
  const copilot = buildInvocation(makeBackend({ id: "c", adapter: "copilot" }), "hi");
  assert.ok(copilot.args.includes("--available-tools="));
  assert.equal(copilot.stdin, "hi");

  const claude = buildInvocation(makeBackend({ id: "c", adapter: "claude-cli" }), "hi");
  assert.equal(claude.args[claude.args.indexOf("--tools") + 1], "");
  assert.equal(claude.stdin, "hi");

  const agy = buildInvocation(makeBackend({ id: "c", adapter: "agy" }), "hi");
  assert.equal(agy.args.at(-1), "hi");
  const agySettings = JSON.parse(agy.args[agy.args.indexOf("--settings") + 1] ?? "{}") as {
    permissions: { deny: string[] };
  };
  for (const rule of ["command(*)", "write_file(*)", "read_file(*)"]) {
    assert.ok(agySettings.permissions.deny.includes(rule), rule);
  }
});

test("agy takes a prompt too long for its command line on stdin, on every OS", () => {
  const prompt = "x".repeat(40_000);
  const agy = buildInvocation(makeBackend({ id: "c", adapter: "agy" }), prompt);
  assert.ok(!agy.args.includes(prompt));
  assert.deepEqual(agy.args.slice(-2), ["-p", ""]);
  assert.equal(agy.args[agy.args.indexOf("--input-format") + 1], "stream-json");
  assert.equal(agy.args[agy.args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(agy.json, true);
  assert.deepEqual(JSON.parse(agy.stdin ?? ""), { event: "user", message: { content: prompt } });
  assert.ok(agy.stdin?.endsWith("\n"));
  // Still tool-free.
  assert.ok(agy.args.includes("--settings"));
  assert.ok(!agy.args.includes("--dangerously-skip-permissions"));

  const short = buildInvocation(makeBackend({ id: "c", adapter: "agy" }), "hi");
  assert.equal(short.stdin, undefined);
  assert.deepEqual(short.args.slice(-2), ["-p", "hi"]);
  assert.ok(!short.args.includes("--input-format"));
  // JSON too, since agy reports its usage nowhere else.
  assert.equal(short.args[short.args.indexOf("--output-format") + 1], "stream-json");
  assert.equal(short.json, true);
});

/** The longest repeat of `unit` that agy is given as an argument, and the arguments it comes in. */
function longestArgument(unit: string, overrides: Partial<Backend> = {}) {
  const backend = makeBackend({ id: "c", adapter: "agy", command: process.execPath, ...overrides });
  const build = (count: number) => buildInvocation(backend, unit.repeat(count));
  let fits = 1;
  let tooLong = 40_000;
  while (tooLong - fits > 1) {
    const middle = Math.floor((fits + tooLong) / 2);
    if (build(middle).stdin === undefined) fits = middle;
    else tooLong = middle;
  }
  return { length: fits * unit.length, args: build(fits).args, over: build(fits + 1) };
}

for (const [name, unit] of [
  ["prose", "x"],
  ["quotes", '"'],
  ["half quotes", 'x"'],
  ["backslashes", "\\"],
  ["backslashes before quotes", '\\\\"'],
  ["three-byte text", "語"],
  ["emoji", "😀"],
] as const) {
  test(`the longest agy prompt of ${name} passed as an argument can be started`, () => {
    const { args, over } = longestArgument(unit);
    // Node refuses agy's flags, but only once it has started.
    const { error, status } = spawnSync(process.execPath, args, { windowsHide: true });
    assert.equal(error, undefined);
    assert.notEqual(status, null);
    // Linux's limit for one argument, with the zero byte that ends it.
    assert.ok(args.every((arg) => Buffer.byteLength(arg) < 128 * 1024));
    const sent = JSON.parse(over.stdin ?? "") as { message: { content: string } };
    assert.equal(sent.message.content, args.at(-1) + unit);
  });
}

test("agy's prompt is measured as escaped, along with the rest of the command line", () => {
  const prose = longestArgument("x").length;
  assert.ok(prose > 30_000, String(prose));
  assert.ok(longestArgument('"').length <= prose / 2);
  assert.ok(longestArgument("\\").length <= prose / 2);
  // Backslashes with no quote after them aren't escaped.
  assert.ok(longestArgument("\\x").length >= prose - 1);
  assert.equal(longestArgument("x", { model: `test-model${"m".repeat(500)}` }).length, prose - 500);
  assert.equal(
    longestArgument("x", { command: process.execPath + "c".repeat(500) }).length,
    prose - 500,
  );
});

test("agy takes a prompt with a zero byte on stdin, since no argument can hold one", () => {
  const { args, stdin } = buildInvocation(makeBackend({ id: "c", adapter: "agy" }), "a\0b");
  assert.deepEqual(args.slice(-2), ["-p", ""]);
  assert.deepEqual(JSON.parse(stdin ?? ""), { event: "user", message: { content: "a\0b" } });
});

test("Codex runs one tool-free turn that reads the prompt from stdin", () => {
  const { args, stdin } = buildInvocation(
    makeBackend({ id: "x", adapter: "codex", model: "gpt-6.2-sol" }),
    "hi",
  );
  const configs = args.flatMap((arg, index) => (args[index - 1] === "-c" ? [arg] : []));
  assert.equal(args[0], "exec");
  assert.equal(args.at(-1), "-");
  assert.equal(stdin, "hi");
  assert.equal(args[args.indexOf("--model") + 1], "gpt-6.2-sol");
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  for (const flag of ["--skip-git-repo-check", "--ephemeral", "--ignore-user-config"]) {
    assert.ok(args.includes(flag), flag);
  }
  // The whole list, so a tool can't come back on unnoticed.
  assert.deepEqual(configs, [
    "features.shell_tool=false",
    "features.unified_exec=false",
    "features.view_image=false",
    "features.sleep_tool=false",
    "features.code_mode_host=false",
    "features.multi_agent=false",
    "features.apps=false",
    "features.plugins=false",
    "features.browser_use=false",
    "features.computer_use=false",
    "features.image_generation=false",
    "features.tool_suggest=false",
    "features.skill_search=false",
    "features.hooks=false",
    "web_search=disabled",
    // Turning features.multi_agent off leaves the tools that start subagents; this removes them.
    "agents.enabled=false",
    "project_root_markers=[]",
    // Some models default to the Fast tier, which spends credits twice as fast.
    "service_tier=default",
  ]);
});

test("Codex settings avoid flags that older CLIs, or a dropped feature name, would fail on", () => {
  const backend = makeBackend({ id: "x", adapter: "codex" });
  const runs = [
    buildInvocation(backend, "hi", "high"),
    buildInvocation(backend, "hi", "high", true),
    buildInvocation(backend, "hi", "high", true, {}),
    buildInvocation(backend, "hi", "high", true, {}, { id: "abc" }),
  ];
  for (const { args } of runs) {
    const newer = /^--(?:enable|disable|effort|service-tier|web-search|no-subagents)(?:=|$)/;
    assert.deepEqual(
      args.filter((arg) => newer.test(arg)),
      [],
    );
    for (const setting of ["model_reasoning_effort=high", "service_tier=default"]) {
      assert.equal(args[args.indexOf(setting) - 1], "-c", setting);
    }
  }
});

test("Codex gets each image as its own --image=path, so the flag can't take the prompt too", () => {
  const images = ["/tmp/1.png", "/tmp/2.png"];
  for (const session of [undefined, { id: "abc-123" }]) {
    const { args } = buildInvocation(
      makeBackend({ id: "x", adapter: "codex" }),
      "hi",
      undefined,
      session !== undefined,
      undefined,
      session,
      undefined,
      images,
    );
    assert.deepEqual(
      args.filter((arg) => arg.startsWith("--image")),
      ["--image=/tmp/1.png", "--image=/tmp/2.png"],
    );
    assert.ok(args.indexOf("--image=/tmp/1.png") > args.indexOf("resume"));
    assert.equal(args.at(-1), "-");
  }
});

test("agent invocations turn tools on and skip approvals", () => {
  const agent = (adapter: Backend["adapter"]) =>
    buildInvocation(makeBackend({ id: "c", adapter }), "hi", undefined, true).args;

  const copilot = agent("copilot");
  assert.ok(copilot.includes("--allow-all-tools"));
  assert.ok(!copilot.some((arg) => arg.startsWith("--available-tools")));

  const claude = agent("claude-cli");
  assert.ok(claude.includes("--dangerously-skip-permissions"));
  assert.ok(!claude.includes("--tools"));
  assert.ok(claude.includes("--no-session-persistence"));

  const agy = agent("agy");
  assert.ok(agy.includes("--dangerously-skip-permissions"));
  assert.ok(!agy.includes("--settings"));
  assert.equal(agy.at(-1), "hi");

  // Codex uses its own config and rules, as by hand, but still spends credits at standard speed.
  const codex = agent("codex");
  assert.ok(codex.includes("--dangerously-bypass-approvals-and-sandbox"));
  for (const flag of ["--sandbox", "--ignore-user-config", "--ignore-rules"]) {
    assert.ok(!codex.includes(flag), flag);
  }
  assert.ok(!codex.some((arg) => /^(?:features|agents)\.|^web_search/.test(arg)));
  assert.ok(codex.includes("service_tier=default"));
  assert.ok(codex.includes("--ephemeral"));
  assert.equal(codex.at(-1), "-");
});

test("CLI invocations pass effort in each CLI's own flag", () => {
  const flagValue = (args: string[], flag: string) =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const effortOf = (adapter: Backend["adapter"], effort?: Effort) =>
    buildInvocation(makeBackend({ id: "c", adapter }), "hi", effort).args;

  assert.equal(flagValue(effortOf("copilot", "xhigh"), "--reasoning-effort"), "xhigh");
  assert.equal(flagValue(effortOf("claude-cli", "max"), "--effort"), "max");
  assert.equal(flagValue(effortOf("agy", "low"), "--effort"), "low");
  assert.ok(effortOf("codex", "max").includes("model_reasoning_effort=max"));
  for (const adapter of ["copilot", "claude-cli", "agy", "codex"] as const) {
    const args = effortOf(adapter);
    assert.ok(!args.includes("--effort") && !args.includes("--reasoning-effort"), adapter);
    assert.ok(!args.some((arg) => arg.startsWith("model_reasoning_effort")), adapter);
  }

  const agy = makeBackend({
    id: "a",
    adapter: "agy",
    model: "gemini-3.8-flash-{effort}",
    efforts: ["low", "medium", "high"],
  });
  const args = buildInvocation(agy, "hi", "medium").args;
  assert.equal(flagValue(args, "--model"), "gemini-3.8-flash-medium");
  assert.ok(!args.includes("--effort"));
});

test("multi-turn history is flattened for CLIs", () => {
  const text = flatten([
    { role: "user", content: "one" },
    { role: "assistant", content: "two" },
    { role: "user", content: "three" },
  ]);
  assert.match(text, /User:\none\n\nAssistant:\ntwo\n\nUser:\nthree/);
});

test("CLI failures are classified", () => {
  assert.equal(classifyFailure("You've hit your limit", "x", 1).kind, "rate_limit");
  assert.equal(classifyFailure("Not logged in", "x", 1).kind, "auth");
  assert.equal(classifyFailure("segfault", "x", 1).kind, "unavailable");
});

test("Codex limit, credit and sign-in errors are classified", () => {
  const kind = (stderr: string) => classifyFailure(stderr, "codex", 1).kind;
  assert.equal(kind("ERROR: You’ve hit your usage limit. Try again at 3:04 PM."), "rate_limit");
  assert.equal(
    kind("ERROR: Your workspace is out of credits. Add credits to continue."),
    "rate_limit",
  );
  assert.equal(
    kind(
      "ERROR: You hit your spend cap set in your workspace. Increase your spend cap to continue.",
    ),
    "rate_limit",
  );
  assert.equal(
    kind(
      "ERROR: Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.",
    ),
    "auth",
  );
});

test("Antigravity's quota error is a rate limit that lasts until the reset it reports", () => {
  const stderr =
    "error: Individual quota reached. Please upgrade your subscription to increase your limits. " +
    'Resets in 4h48m33s. AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached."}';
  const error = classifyFailure(stderr, "agy", 3);
  assert.equal(error.kind, "rate_limit");
  assert.equal(error.retryAfterMs, (4 * 3600 + 48 * 60 + 33) * 1000);
  assert.equal(classifyFailure("RESOURCE_EXHAUSTED", "agy", 3).kind, "rate_limit");
  assert.equal(classifyFailure("Quota reached. Resets in 45s.", "agy", 3).retryAfterMs, 45_000);
  assert.equal(classifyFailure("Quota reached. Resets in 2m.", "agy", 3).retryAfterMs, 120_000);
});

test('Codex\'s "try again at" time sets the pause, in local time', () => {
  const now = new Date(2026, 11, 16, 10, 30).getTime();
  const retryAt = (stderr: string) => {
    const error = classifyFailure(stderr, "codex", 1, now);
    assert.equal(error.kind, "rate_limit");
    return error.retryAfterMs === undefined ? undefined : now + error.retryAfterMs;
  };
  assert.equal(
    retryAt(
      "ERROR: You’ve hit your usage limit for gpt-5.3-codex-spark. Switch to another model now, or try again at 3:04 PM.",
    ),
    new Date(2026, 11, 16, 15, 4).getTime(),
  );
  assert.equal(
    retryAt("ERROR: You’ve hit your usage limit. Try again at 11:15 AM."),
    new Date(2026, 11, 16, 11, 15).getTime(),
  );
  assert.equal(
    retryAt("You’ve hit your usage limit. Try again at 12:05 PM."),
    new Date(2026, 11, 16, 12, 5).getTime(),
  );
});

test("a Codex time already past today rolls to the next day", () => {
  const now = new Date(2026, 11, 31, 23, 50).getTime();
  const error = classifyFailure(
    "You’ve hit your usage limit. Try again at 12:10 AM.",
    "codex",
    1,
    now,
  );
  assert.equal(now + (error.retryAfterMs ?? 0), new Date(2027, 0, 1, 0, 10).getTime());
});

test("a Codex reset on another day pauses until that date and time", () => {
  const now = new Date(2026, 11, 16, 10, 30).getTime();
  const at = (when: string) =>
    classifyFailure(`You’ve hit your usage limit. Try again at ${when}.`, "codex", 1, now)
      .retryAfterMs;
  assert.equal(now + (at("Dec 22nd, 2026 9:41 PM") ?? 0), new Date(2026, 11, 22, 21, 41).getTime());
  assert.equal(now + (at("Jan 1st, 2027 12:00 AM") ?? 0), new Date(2027, 0, 1, 0, 0).getTime());
  // Read as a whole date, never as "9:41 PM" today.
  assert.equal(at("Dec 1st, 2026 9:41 PM"), undefined);
  assert.equal(at("Feb 30th, 2027 9:41 PM"), undefined);
});

test("an unknown Codex reset form is left to the default cooldown", () => {
  const now = new Date(2026, 11, 16, 10, 30).getTime();
  const at = (when: string) =>
    classifyFailure(`You’ve hit your usage limit. Try again at ${when}.`, "codex", 1, now)
      .retryAfterMs;
  assert.equal(at("Monday 3:04 PM"), undefined);
  assert.equal(at("15:04"), undefined);
  assert.equal(at("13:04 PM"), undefined);
  assert.equal(
    classifyFailure("You’ve hit your usage limit. Try again later.", "codex", 1, now).retryAfterMs,
    undefined,
  );
});

test("every Claude Code limit message is a rate limit", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("fixtures/claude-limit-errors.json", import.meta.url), "utf8"),
  ) as { modelScoped: { text: string }[]; accountWide: string[] };
  const messages = [...fixture.modelScoped.map((entry) => entry.text), ...fixture.accountWide];
  assert.ok(messages.length > 0);
  for (const message of messages) {
    assert.equal(classifyFailure(message, "claude", 1).kind, "rate_limit", message);
  }
});

test("a Claude Code monthly spend limit pauses until the next month", () => {
  const now = Date.UTC(2026, 11, 16, 22);
  const error = classifyFailure("You've hit your monthly spend limit", "claude", 1, now);
  assert.equal(error.kind, "rate_limit");
  assert.equal(now + (error.retryAfterMs ?? 0), Date.UTC(2027, 0, 1));
});

test("a session limit with no reset time leaves the wait to the caller", () => {
  const error = classifyFailure("You've hit your session limit", "claude", 1);
  assert.equal(error.kind, "rate_limit");
  assert.equal(error.retryAfterMs, undefined);
});

test("a monthly quota error pauses until the next month", () => {
  const now = Date.UTC(2026, 10, 23, 12);
  const error = classifyFailure("You have exceeded your monthly quota", "copilot", 1, now);
  assert.equal(error.kind, "rate_limit");
  assert.equal(now + (error.retryAfterMs ?? 0), Date.UTC(2026, 11, 1));
});

test("CLI adapter streams stdout", async () => {
  const adapter = createCliAdapter(fakeCli("process.stdout.write('hello from cli')"));
  const events = await drain(adapter, makeBackend({ id: "c", adapter: "copilot" }));
  assert.equal(textOf(events), "hello from cli");
});

test("a CLI whose spawn throws fails as unavailable and leaves no timer or listener", async (t) => {
  const throwing = (() => {
    throw Object.assign(new Error("spawn ENAMETOOLONG hello"), { code: "ENAMETOOLONG" });
  }) as SpawnFn;
  const { signal } = new AbortController();
  const timers = t.mock.method(globalThis, "setTimeout");
  await assert.rejects(
    drain(createCliAdapter(throwing), makeBackend({ id: "c", adapter: "agy" }), input({ signal })),
    (error) => {
      assert.ok(error instanceof BackendError);
      assert.equal(error.kind, "unavailable");
      assert.equal(error.message, "Could not start agy (ENAMETOOLONG)");
      return true;
    },
  );
  assert.equal(timers.mock.callCount(), 0);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("CLI adapter answers a long agy chat from agy's JSON output", async () => {
  // Reads the stream-json message on stdin and answers with the prompt's length, as agy would.
  const script = `
    let input = "";
    process.stdin.on("data", (chunk) => (input += chunk));
    process.stdin.on("end", () => {
      const { event, message } = JSON.parse(input);
      const answer = event + " " + message.content.length;
      const step = { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: answer };
      process.stdout.write(JSON.stringify({ event: "step_update", step_update: step }) + "\\n");
      const result = { status: "SUCCESS", response: answer };
      process.stdout.write(JSON.stringify({ event: "result", result }) + "\\n");
    });`;
  const content = "y".repeat(40_000);
  const events = await drain(
    createCliAdapter(fakeCli(script)),
    makeBackend({ id: "c", adapter: "agy" }),
    input({ messages: [{ role: "user", content }] }),
  );
  assert.equal(textOf(events), "user 40000");
  assert.ok(events.every((event) => event.type === "text"));
});

test("CLI adapter treats a limit message on exit 0 as a rate limit", async () => {
  const adapter = createCliAdapter(fakeCli("process.stdout.write('Usage limit reached')"));
  await assert.rejects(
    drain(adapter, makeBackend({ id: "c", adapter: "claude-cli" })),
    (error: BackendError) => error.kind === "rate_limit",
  );
});

test("CLI adapter reports a non-zero exit", async () => {
  const adapter = createCliAdapter(
    fakeCli("process.stderr.write('Not logged in'); process.exit(1)"),
  );
  await assert.rejects(
    drain(adapter, makeBackend({ id: "c", adapter: "copilot" })),
    (error: BackendError) => error.kind === "auth",
  );
});

test("CLI adapter stops on timeout", async () => {
  const adapter = createCliAdapter(fakeCli("setInterval(() => {}, 1000)"), 150);
  await assert.rejects(
    drain(adapter, makeBackend({ id: "c", adapter: "copilot" })),
    (error: BackendError) => error.kind === "timeout",
  );
});

test("CLI adapter runs chats in the empty sandbox and agents in their folder", async (t) => {
  ownTempFolder(t);
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-folder-"));
  try {
    const adapter = createCliAdapter(fakeCli("process.stdout.write(process.cwd())"));
    const backend = makeBackend({ id: "c", adapter: "claude-cli" });
    const chat = textOf(await drain(adapter, backend));
    assert.equal(path.basename(chat), SANDBOX);
    const agent = textOf(await drain(adapter, backend, input({ folder })));
    assert.equal(realpathSync(agent), realpathSync(folder));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

const PNG = {
  name: "shot.png",
  mime: "image/png",
  data: Buffer.from("png bytes").toString("base64"),
};
const JPG = {
  name: "a, b.jpg",
  mime: "image/jpeg",
  data: Buffer.from("jpg bytes").toString("base64"),
};

/**
 * Stands in for Codex: answers with each --image file's path and contents and the prompt it read,
 * as JSON in a Codex reply, then runs `after`. `images` collects the paths it was given.
 */
function fakeCodex(after = "") {
  const images: string[] = [];
  const script = `
    const { readFileSync } = require("node:fs");
    const paths = process.argv.filter((arg) => arg.startsWith("--image=")).map((arg) => arg.slice(8));
    let prompt = "";
    process.stdin.on("data", (chunk) => (prompt += chunk));
    process.stdin.on("end", () => {
      const files = paths.map((path) => ({ path, text: readFileSync(path, "utf8") }));
      const item = { type: "agent_message", text: JSON.stringify({ files, prompt }) };
      const usage = { input_tokens: 1, output_tokens: 1 };
      process.stdout.write(JSON.stringify({ type: "item.completed", item }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn.completed", usage }) + "\\n");
      ${after}
    });`;
  const spawnFn = olderCodex(((_command, args, options) => {
    images.push(...args.filter((arg) => arg.startsWith("--image=")).map((arg) => arg.slice(8)));
    return spawn(process.execPath, ["-e", script, "--", ...args], options);
  }) as SpawnFn);
  return { spawnFn, images };
}

const codex = makeBackend({ id: "c", label: "Codex", adapter: "codex" });

test("Codex reads attached images from files in the sandbox, gone after the run", async (t) => {
  ownTempFolder(t);
  const { spawnFn, images } = fakeCodex();
  const events = await drain(createCliAdapter(spawnFn), codex, input({ attachments: [PNG, JPG] }));
  const seen = JSON.parse(textOf(events)) as { files: { path: string; text: string }[] };
  assert.deepEqual(
    seen.files.map((file) => [path.extname(file.path), file.text]),
    [
      [".png", "png bytes"],
      [".jpg", "jpg bytes"],
    ],
  );
  assert.equal(images.length, 2);
  for (const image of images) {
    assert.equal(path.basename(path.dirname(image)), SANDBOX);
    assert.ok(!existsSync(image), image);
  }
});

test("Codex's image files are deleted when the run fails, is cancelled or can't start", async () => {
  const failing = fakeCodex("process.exitCode = 1;");
  await assert.rejects(
    drain(createCliAdapter(failing.spawnFn), codex, input({ attachments: [PNG] })),
    (error: BackendError) => error.kind === "unavailable",
  );

  const hanging = fakeCodex("setInterval(() => {}, 1000);");
  const controller = new AbortController();
  await assert.rejects(
    async () => {
      const request = input({ attachments: [PNG], signal: controller.signal });
      for await (const event of createCliAdapter(hanging.spawnFn)(codex, request)) {
        if (event.type === "usage") controller.abort();
      }
    },
    (error: BackendError) => error.kind === "cancelled",
  );

  const unstartable: string[] = [];
  const throwing = ((_command, args) => {
    unstartable.push(
      ...args.filter((arg) => arg.startsWith("--image=")).map((arg) => arg.slice(8)),
    );
    assert.ok(unstartable.every((image) => existsSync(image)));
    throw new Error("spawn EPERM");
  }) as SpawnFn;
  await assert.rejects(
    drain(createCliAdapter(throwing), codex, input({ attachments: [PNG] })),
    (error: BackendError) => error.kind === "unavailable",
  );

  for (const images of [failing.images, hanging.images, unstartable]) {
    assert.equal(images.length, 1);
    assert.ok(!existsSync(images[0] as string));
  }
});

test("image files a killed process left are deleted by the next CLI run, and no others", async (t) => {
  const sandbox = path.join(ownTempFolder(t), SANDBOX);
  mkdirSync(sandbox, { mode: 0o700 });
  const HOUR = 60 * 60_000;
  const place = (name: string, ageMs: number) => {
    const file = path.join(sandbox, name);
    writeFileSync(file, "image");
    const then = new Date(Date.now() - ageMs);
    utimesSync(file, then, then);
    return file;
  };
  const leftover = place(`${randomUUID()}.png`, 4 * HOUR);
  // An agent may run for 2 hours, so another process could still be using this one.
  const running = place(`${randomUUID()}.jpg`, 2 * HOUR);
  const notOurs = [place("holiday.png", 48 * HOUR), place(`${randomUUID()}.txt`, 48 * HOUR)];

  await drain(
    createCliAdapter(fakeCli("process.stdout.write('hi')")),
    makeBackend({ id: "c", adapter: "copilot" }),
  );
  assert.ok(!existsSync(leftover));
  for (const file of [running, ...notOurs]) assert.ok(existsSync(file), file);
});

test("settings files a killed process left are deleted by the next CLI run", async (t) => {
  const temp = ownTempFolder(t);
  const HOUR = 60 * 60_000;
  const place = (name: string, ageMs: number) => {
    const folder = path.join(temp, name);
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(path.join(folder, "mcp.json"), "{}");
    const then = new Date(Date.now() - ageMs);
    utimesSync(folder, then, then);
    return folder;
  };
  const left = ["mcp-aB3dE6", "settings-aB3dE6", "schema-aB3dE6"].map((name) =>
    place(`model-backends-${name}`, 4 * HOUR),
  );
  const kept = [
    place("model-backends-mcp-zZ9yY8", 2 * HOUR),
    place("model-backends-mcp-notes", 48 * HOUR),
    place("model-backends-other-aB3dE6", 48 * HOUR),
  ];
  await drain(
    createCliAdapter(fakeCli("process.stdout.write('hi')")),
    makeBackend({ id: "c", adapter: "copilot" }),
  );
  for (const folder of left) assert.ok(!existsSync(folder), folder);
  for (const folder of kept) assert.ok(existsSync(folder), folder);
});

test("an image this process is still using is kept, however old it is", async (t) => {
  ownTempFolder(t);
  const { spawnFn, images } = fakeCodex("setInterval(() => {}, 1000);");
  const controller = new AbortController();
  const request = input({ attachments: [PNG], signal: controller.signal });
  await assert.rejects(
    async () => {
      for await (const event of createCliAdapter(spawnFn)(codex, request)) {
        if (event.type !== "usage") continue;
        const image = images[0] as string;
        utimesSync(image, new Date(0), new Date(0));
        await drain(
          createCliAdapter(fakeCli("process.stdout.write('hi')")),
          makeBackend({ id: "c", adapter: "copilot" }),
        );
        assert.ok(existsSync(image));
        controller.abort();
      }
    },
    (error: BackendError) => error.kind === "cancelled",
  );
  assert.ok(!existsSync(images[0] as string));
});

const REPLY_SCHEMA = {
  type: "object",
  properties: { goal: { type: "string", description: 'What "done" means' } },
  required: ["goal"],
  additionalProperties: false,
};

test("a chat's reply schema goes to Claude Code inline, and to no CLI that can't take one", () => {
  const args = (adapter: string, agent = false) =>
    buildInvocation(
      makeBackend({ id: "c", adapter }),
      "hi",
      undefined,
      agent,
      undefined,
      undefined,
      undefined,
      [],
      {},
      {},
      { schema: REPLY_SCHEMA, file: "/tmp/schema.json" },
    ).args;
  const claude = args("claude-cli");
  assert.deepEqual(JSON.parse(claude[claude.indexOf("--json-schema") + 1] as string), REPLY_SCHEMA);
  const codex = args("codex");
  assert.equal(codex[codex.indexOf("--output-schema") + 1], "/tmp/schema.json");
  assert.equal(codex.at(-1), "-");
  for (const other of [
    args("copilot"),
    args("agy"),
    args("claude-cli", true),
    args("codex", true),
  ]) {
    assert.ok(!other.some((arg) => /schema/.test(arg)));
  }
  const plain = buildInvocation(makeBackend({ id: "c", adapter: "claude-cli" }), "hi").args;
  assert.ok(!plain.includes("--json-schema"));
});

/** Stands in for Codex: answers with the schema file it was given, and records the file's path. */
function schemaCodex(then = "") {
  const files: string[] = [];
  const script = `const fs = require("node:fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
    ${then}`;
  const spawnFn = olderCodex(((_command, args, options) => {
    files.push(args[args.indexOf("--output-schema") + 1] as string);
    return spawn(process.execPath, ["-e", script, files.at(-1) as string], options);
  }) as SpawnFn);
  return { spawnFn, files };
}

test("Codex reads a reply schema from a file of its own, gone however the run ends", async () => {
  const request = input({ replySchema: REPLY_SCHEMA });
  const answering = schemaCodex();
  const events = await drain(createCliAdapter(answering.spawnFn), codex, request);
  assert.deepEqual(JSON.parse(textOf(events)), REPLY_SCHEMA);

  const failing = schemaCodex("process.exitCode = 1;");
  await assert.rejects(drain(createCliAdapter(failing.spawnFn), codex, request));

  const hanging = schemaCodex("setInterval(() => {}, 1000);");
  const controller = new AbortController();
  await assert.rejects(async () => {
    const cancelled = { ...request, signal: controller.signal };
    for await (const event of createCliAdapter(hanging.spawnFn)(codex, cancelled)) {
      if (event.type === "usage") controller.abort();
    }
  });

  for (const { files } of [answering, failing, hanging]) {
    assert.equal(files.length, 1);
    assert.ok(!existsSync(path.dirname(files[0] as string)));
  }
});

test("an image sent to Codex with no text still has a prompt, since Codex refuses an empty one", async () => {
  const request = input({ messages: [{ role: "user", content: " " }], attachments: [PNG] });
  const events = await drain(createCliAdapter(fakeCodex().spawnFn), codex, request);
  const { prompt } = JSON.parse(textOf(events)) as { prompt: string };
  assert.equal(prompt, "See the attached image.");
});

test("a CLI is never started with an attachment it can't read, so another backend takes it", async () => {
  const pdf = { name: "a.pdf", mime: "application/pdf", data: "AA==" };
  // Codex would drop an image it can't decode and answer as if nothing had been attached.
  const heic = { name: "a.heic", mime: "image/heic", data: "AA==" };
  const cases = [
    ["codex", [pdf], /cannot read application\/pdf/],
    ["codex", [PNG, heic], /cannot read image\/heic/],
    ["claude-cli", [PNG], /cannot read image\/png/],
    ["copilot", [PNG], /cannot read image\/png/],
    ["agy", [PNG], /cannot read image\/png/],
  ] as const;
  const never = (() => assert.fail("started the CLI")) as SpawnFn;
  for (const [adapter, attachments, message] of cases) {
    await assert.rejects(
      drain(
        createCliAdapter(never),
        makeBackend({ id: "c", adapter }),
        input({ attachments: [...attachments] }),
      ),
      (error: BackendError) => error.kind === "unavailable" && message.test(error.message),
    );
  }
});

test("agent runs get their own, longer timeout", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-folder-"));
  try {
    const slow = "setTimeout(() => process.stdout.write('done'), 400)";
    const adapter = createCliAdapter(fakeCli(slow), 150, 10_000);
    const backend = makeBackend({ id: "c", adapter: "copilot" });
    await assert.rejects(
      drain(adapter, backend),
      (error: BackendError) => error.kind === "timeout",
    );
    assert.equal(textOf(await drain(adapter, backend, input({ folder }))), "done");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("HTTP statuses map to failure kinds", () => {
  assert.equal(errorFromStatus(401, "").kind, "auth");
  assert.equal(errorFromStatus(402, "").kind, "rate_limit");
  assert.equal(errorFromStatus(429, "", "30").retryAfterMs, 30_000);
  assert.equal(errorFromStatus(404, "").kind, "unavailable");
  assert.equal(errorFromStatus(503, "").kind, "unavailable");
  assert.equal(errorFromStatus(400, "").kind, "bad_request");
  assert.equal(parseRetryAfter("nonsense"), undefined);
});

/** Groq's reply to a prompt over its tokens-per-minute limit, with a made-up organization. */
const TOO_LARGE = {
  message:
    "Request too large for model `m` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 6000, Requested 7000, please reduce your message size and try again.",
  type: "tokens",
  code: "rate_limit_exceeded",
};

test("a 413 that names a rate limit is a limit that pauses nothing", () => {
  const of = (error: unknown, retryAfter?: string) => {
    const failure = errorFromStatus(413, JSON.stringify({ error }), retryAfter);
    return [failure.kind, failure.retryAfterMs];
  };
  assert.deepEqual(of(TOO_LARGE), ["rate_limit", 0]);
  assert.deepEqual(of(TOO_LARGE, "7200"), ["rate_limit", 0]);
  assert.deepEqual(of({ type: "rate_limit_error" }), ["rate_limit", 0]);
  // The code counts, not a prompt or message that happens to hold its name.
  for (const error of [
    { message: "rate_limit_exceeded", type: "invalid_request_error" },
    { code: "context_length_exceeded" },
    "rate_limit_exceeded",
    null,
  ]) {
    assert.deepEqual(of(error, "7"), ["bad_request", undefined], JSON.stringify(error));
  }
  for (const body of ["", "null", "<h1>413 Request Entity Too Large</h1>"]) {
    assert.equal(errorFromStatus(413, body).kind, "bad_request", body);
  }
  // Another status keeps its kind.
  const body = JSON.stringify({ error: TOO_LARGE });
  assert.equal(errorFromStatus(400, body).kind, "bad_request");
  assert.equal(errorFromStatus(429, body).retryAfterMs, undefined);
});

test("the OpenAI-compatible adapter reports a 413 limit, also inside a stream", async () => {
  process.env.TEST_KEY = "key";
  const openai = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const unnamed = { ...TOO_LARGE, code: undefined };
  const cases: [Response, FailureKind, number | undefined][] = [
    [Response.json({ error: TOO_LARGE }, { status: 413 }), "rate_limit", 0],
    [Response.json({ error: unnamed }, { status: 413 }), "bad_request", undefined],
    [sseResponse([JSON.stringify({ error: { ...TOO_LARGE, status: 413 } })]), "rate_limit", 0],
    [sseResponse([JSON.stringify({ error: { ...unnamed, code: 413 } })]), "bad_request", undefined],
  ];
  for (const [response, kind, retryAfterMs] of cases) {
    globalThis.fetch = (async () => response) as unknown as typeof fetch;
    await assert.rejects(drain(openaiAdapter, openai), (thrown: BackendError) => {
      assert.deepEqual([thrown.kind, thrown.retryAfterMs], [kind, retryAfterMs]);
      return true;
    });
  }
});

test("SSE parser handles events split across chunks", async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: one\n"));
      controller.enqueue(encoder.encode("\ndata: t"));
      controller.enqueue(encoder.encode("wo\r\n\r\n"));
      controller.close();
    },
  });
  const seen: string[] = [];
  for await (const payload of readSse(body)) seen.push(payload);
  assert.deepEqual(seen, ["one", "two"]);
});

/** A body that stays open, as a host's does while it generates, and notes when it is cancelled. */
function openBody(start: string, onCancel: () => void | Promise<void>) {
  return new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(new TextEncoder().encode(start)),
    cancel: onCancel,
  });
}

test("a caller that stops reading cancels the response, on both adapters", async () => {
  process.env.TEST_KEY = "key";
  const openai = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const cases: [Adapter, Backend, string][] = [
    [openaiAdapter, openai, '{"choices":[{"delta":{"content":"Hi"}}]}'],
    [geminiAdapter, geminiBackend, geminiChunk("Hi")],
  ];
  for (const [adapter, backend, chunk] of cases) {
    let cancelled = false;
    const body = openBody(`data: ${chunk}\n\n`, () => void (cancelled = true));
    globalThis.fetch = (async () => new Response(body)) as unknown as typeof fetch;
    for await (const event of adapter(backend, input())) {
      assert.equal(event.type, "text");
      break;
    }
    assert.ok(cancelled, backend.adapter);
  }
});

test("cancelling the response neither hides the error that stopped it nor holds it up", async () => {
  const endings = [
    () => Promise.reject(new Error("cancel failed")),
    () => new Promise<void>(() => {}),
  ];
  for (const ending of endings) {
    let cancelled = false;
    const body = openBody("data: one\n\n", () => {
      cancelled = true;
      return ending();
    });
    await assert.rejects(async () => {
      for await (const payload of readSse(body)) throw new Error(`stopped at ${payload}`);
    }, /^Error: stopped at one$/);
    assert.ok(cancelled);
  }
  const broken = new ReadableStream<Uint8Array>({
    start: (controller) => controller.error(new Error("connection lost")),
  });
  await assert.rejects(async () => {
    await readSse(broken).next();
  }, /^Error: connection lost$/);
});

test("an error event in a stream has the kind its status would have", async () => {
  process.env.TEST_KEY = "sk-stream-secret";
  const openai = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const kindOf = async (adapter: Adapter, backend: Backend, error: unknown) => {
    globalThis.fetch = (async () =>
      sseResponse([JSON.stringify({ error })])) as unknown as typeof fetch;
    let kind: FailureKind | undefined;
    await assert.rejects(drain(adapter, backend), (thrown: BackendError) => {
      assert.doesNotMatch(thrown.message, /sk-s/);
      kind = thrown.kind;
      return true;
    });
    return kind;
  };
  // The key straddles the 300 characters an error keeps, so it must go before the cut.
  const message = `${"x".repeat(295)}sk-stream-secret`;
  for (const [adapter, backend] of [
    [openaiAdapter, openai],
    [geminiAdapter, geminiBackend],
  ] as const) {
    const cases: [unknown, FailureKind][] = [
      [{ code: 429, message }, "rate_limit"],
      [{ code: "429", message }, "rate_limit"],
      [{ status: 402, message }, "rate_limit"],
      [{ code: 401, message }, "auth"],
      [{ code: 400, message }, "bad_request"],
      [{ code: 503, message }, "unavailable"],
      [{ code: 429 }, "rate_limit"],
      // A host's own numbering is not an HTTP status.
      [{ code: 1302, message }, "unavailable"],
      [{ message }, "unavailable"],
    ];
    for (const [error, kind] of cases) {
      assert.equal(await kindOf(adapter, backend, error), kind, JSON.stringify(error));
    }
  }
  // OpenAI names its limits, and OpenRouter sends a content filter's stop as a 403.
  for (const error of [
    { code: "rate_limit_exceeded" },
    { code: "credit_balance_exhausted", type: "insufficient_quota" },
    { code: null, type: "insufficient_quota" },
  ]) {
    assert.equal(await kindOf(openaiAdapter, openai, error), "rate_limit", JSON.stringify(error));
  }
  assert.equal(
    await kindOf(openaiAdapter, openai, { code: "context_length_exceeded" }),
    "unavailable",
  );
  for (const error_type of ["content_policy_violation", "refusal"]) {
    for (const code of [403, undefined]) {
      const error = { code, message, metadata: { error_type } };
      assert.equal(await kindOf(openaiAdapter, openai, error), "refused", error_type);
    }
  }
});

test("an OpenAI-compatible content filter stop is a refusal, after the usage it reports", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const usage = { type: "usage", inputTokens: 3, outputTokens: 2 };
  for (const content of ["", "Hel"]) {
    globalThis.fetch = (async () =>
      sseResponse([
        JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }),
        '{"choices":[{"delta":{},"finish_reason":"content_filter"}]}',
        '{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
        "[DONE]",
      ])) as unknown as typeof fetch;
    const events = await drainFailing(openaiAdapter, backend, "refused");
    assert.equal(textOf(events), content);
    assert.deepEqual(usageOf(events), [usage]);
  }
});

/** An OpenAI-compatible reply with this text and finish reason, then its usage. */
const openaiReply = (content: string, finishReason: string) => [
  JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] }),
  JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] }),
  '{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
  "[DONE]",
];

test("an OpenAI-compatible finish reason that is a failure is unavailable, after its usage", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  for (const reason of ["insufficient_system_resource", "aborted", "error"]) {
    for (const content of ["", "Hel"]) {
      globalThis.fetch = (async () =>
        sseResponse(openaiReply(content, reason))) as unknown as typeof fetch;
      const events = await drainFailing(openaiAdapter, backend, "unavailable");
      assert.equal(textOf(events), content, reason);
      assert.deepEqual(usageOf(events), [{ type: "usage", inputTokens: 3, outputTokens: 2 }]);
    }
  }
});

test("an OpenAI-compatible stop, length limit or unknown finish reason ends an answer", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  for (const reason of ["stop", "length", "model_length", "tool_calls", "eos", "brand_new"]) {
    globalThis.fetch = (async () =>
      sseResponse(openaiReply("Hello", reason))) as unknown as typeof fetch;
    const events = await drain(openaiAdapter, backend);
    assert.equal(textOf(events), "Hello", reason);
    assert.deepEqual(usageOf(events), [{ type: "usage", inputTokens: 3, outputTokens: 2 }]);
  }
});

test("a stream that ends before its end marker is unavailable, not a finished answer", async () => {
  process.env.TEST_KEY = "key";
  const openai = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const openaiChunk = (finish_reason?: string | null) =>
    JSON.stringify({ choices: [{ delta: { content: "Hel" }, finish_reason }] });
  const cutOff: [Adapter, Backend, string[], string][] = [
    [openaiAdapter, openai, [openaiChunk()], "Hel"],
    [openaiAdapter, openai, [openaiChunk(null), openaiChunk("")], "HelHel"],
    [openaiAdapter, openai, [], ""],
    [geminiAdapter, geminiBackend, [geminiChunk("Hel")], "Hel"],
    [geminiAdapter, geminiBackend, [], ""],
  ];
  for (const [adapter, backend, lines, text] of cutOff) {
    globalThis.fetch = (async () => sseResponse(lines)) as unknown as typeof fetch;
    const events = await drainFailing(
      adapter,
      backend,
      "unavailable",
      input(),
      /before it was done/,
    );
    assert.equal(textOf(events), text);
  }
  // Either marker is enough on an OpenAI-compatible host.
  for (const lines of [[openaiChunk("stop")], [openaiChunk(), "[DONE]"]]) {
    globalThis.fetch = (async () => sseResponse(lines)) as unknown as typeof fetch;
    assert.equal(textOf(await drain(openaiAdapter, openai)), "Hel");
  }
  // A refusal stays one, though the stream was cut off after it.
  globalThis.fetch = (async () =>
    sseResponse(['{"choices":[{"delta":{"refusal":"No."}}]}'])) as unknown as typeof fetch;
  await drainFailing(openaiAdapter, openai, "refused");
});

test("an OpenAI-compatible JSON error sent with a 200 fails as its own status would", async () => {
  process.env.TEST_KEY = "sk-json-secret";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const answer = (body: string, type = "application/json; charset=utf-8") => {
    globalThis.fetch = (async () =>
      new Response(body, { headers: { "content-type": type } })) as unknown as typeof fetch;
  };
  const cases: [unknown, FailureKind, RegExp][] = [
    [{ code: 429, message: "slow down" }, "rate_limit", /slow down/],
    [{ code: 401, message: "no user for sk-json-secret" }, "auth", /no user for \[key\]/],
    [{ message: "overloaded" }, "unavailable", /^overloaded$/],
    ["model is loading for sk-json-secret", "unavailable", /^model is loading for \[key\]$/],
  ];
  for (const [error, kind, message] of cases) {
    for (const indent of [0, 2]) {
      answer(JSON.stringify({ error }, null, indent));
      assert.deepEqual(await drainFailing(openaiAdapter, backend, kind, input(), message), []);
    }
  }
  // A stream's own error event may be a plain string too.
  answer('data: {"error":"model crashed"}\n\n', "text/event-stream");
  await drainFailing(openaiAdapter, backend, "unavailable", input(), /^model crashed$/);
  // JSON with no error isn't an answer either.
  for (const body of ["", "{", "null", "{}", '{"error":null}']) {
    answer(body);
    await drainFailing(openaiAdapter, backend, "unavailable", input(), /before it was done/);
  }
  // A stream sent under the wrong type is still read as one.
  answer(
    openaiReply("Hello", "stop")
      .map((line) => `data: ${line}\n\n`)
      .join(""),
  );
  assert.equal(textOf(await drain(openaiAdapter, backend)), "Hello");
});

test("a reply sent in parts streams its text and leaves out its thinking", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const chunk = (content: unknown) => JSON.stringify({ choices: [{ delta: { content } }] });
  const thinking = { type: "thinking", thinking: [{ type: "text", text: "Hmm" }] };
  const text = (value: unknown) => ({ type: "text", text: value });
  // As Mistral's reasoning models send it: thinking, then both, then plain strings.
  globalThis.fetch = (async () =>
    sseResponse([
      chunk([thinking]),
      chunk([thinking, text("Hel"), text("lo")]),
      chunk([]),
      chunk([null, text(null), { type: "reference", text: "[1]" }]),
      chunk(" there"),
      "[DONE]",
    ])) as unknown as typeof fetch;
  assert.deepEqual(await drain(openaiAdapter, backend), [
    { type: "text", text: "Hello" },
    { type: "text", text: " there" },
  ]);
});

test("OpenAI-compatible adapter streams text and usage", async () => {
  process.env.TEST_KEY = "key";
  let sent: { url: string; auth: string | null; body: Record<string, unknown> } | undefined;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = {
      url,
      auth: new Headers(init.headers).get("authorization"),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    };
    return sseResponse([
      '{"choices":[{"delta":{"content":"Hel"}}]}',
      '{"choices":[{"delta":{"content":"lo"}}]}',
      '{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
      "[DONE]",
    ]);
  }) as typeof fetch;

  const backend = makeBackend({
    id: "d",
    model: "deepseek-flash",
    baseUrl: "https://example.test",
    apiKeyEnv: "TEST_KEY",
  });
  const events = await drain(openaiAdapter, backend);
  assert.equal(textOf(events), "Hello");
  assert.deepEqual(events.at(-1), { type: "usage", inputTokens: 3, outputTokens: 2 });
  assert.equal(sent?.url, "https://example.test/chat/completions");
  assert.equal(sent?.auth, "Bearer key");
  assert.equal(sent?.body.model, "deepseek-flash");
});

/** Stands in for an HTTP API and records each request body. */
function recordBodies(reply: () => Response): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return reply();
  }) as typeof fetch;
  return bodies;
}

test("OpenAI-compatible usage has the cached input its host reports, out of the input tokens", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const usageFor = async (details: unknown) => {
    const usage = { prompt_tokens: 1000, completion_tokens: 5, prompt_tokens_details: details };
    recordBodies(() => sseResponse([JSON.stringify({ choices: [], usage }), "[DONE]"]));
    return usageOf(await drain(openaiAdapter, backend));
  };
  const counts = { type: "usage", inputTokens: 1000, outputTokens: 5 };
  // prompt_tokens includes cached tokens, so they are never added to it.
  assert.deepEqual(await usageFor({ cached_tokens: 800, cache_write_tokens: 150 }), [
    { ...counts, cachedInputTokens: 800, cacheWriteTokens: 150 },
  ]);
  // A reported 0 is a count, while a missing one is unknown.
  assert.deepEqual(await usageFor({ cached_tokens: 0 }), [{ ...counts, cachedInputTokens: 0 }]);
  for (const none of [undefined, null, {}, { cached_tokens: null }]) {
    assert.deepEqual(await usageFor(none), [counts]);
  }
});

test("OpenAI-compatible usage has the reasoning its host reports, counted once in the output", async () => {
  process.env.TEST_KEY = "key";
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const usageFor = async (completion: number, total: number | undefined, details: unknown) => {
    const usage = {
      prompt_tokens: 32,
      completion_tokens: completion,
      total_tokens: total,
      completion_tokens_details: details,
    };
    recordBodies(() => sseResponse([JSON.stringify({ choices: [], usage }), "[DONE]"]));
    return usageOf(await drain(openaiAdapter, backend));
  };
  const counts = { type: "usage", inputTokens: 32, outputTokens: 119 };
  const withReasoning = [{ ...counts, reasoningTokens: 110 }];
  // completion_tokens includes reasoning, so it is never added to it.
  assert.deepEqual(await usageFor(119, 151, { reasoning_tokens: 110 }), withReasoning);
  assert.deepEqual(await usageFor(119, undefined, { reasoning_tokens: 110 }), withReasoning);
  // xAI leaves it out of completion_tokens, which its total shows.
  assert.deepEqual(await usageFor(9, 151, { reasoning_tokens: 110 }), withReasoning);
  // A reported 0 is a count, while a missing one is unknown.
  assert.deepEqual(await usageFor(119, 151, { reasoning_tokens: 0 }), [
    { ...counts, reasoningTokens: 0 },
  ]);
  for (const none of [undefined, null, {}, { reasoning_tokens: null }]) {
    assert.deepEqual(await usageFor(119, 151, none), [counts]);
  }
});

test("OpenRouter usage has the cost it charged, and no other host's does", async () => {
  process.env.TEST_KEY = "key";
  const usageFor = async (baseUrl: string, extra: Record<string, unknown>) => {
    const usage = { prompt_tokens: 3, completion_tokens: 2, ...extra };
    recordBodies(() => sseResponse([JSON.stringify({ choices: [], usage }), "[DONE]"]));
    const backend = makeBackend({ id: "r", baseUrl, apiKeyEnv: "TEST_KEY" });
    return usageOf(await drain(openaiAdapter, backend));
  };
  const counts = { type: "usage", inputTokens: 3, outputTokens: 2 };
  const openrouter = "https://openrouter.ai/api/v1";
  assert.deepEqual(await usageFor(openrouter, { cost: 0.0125 }), [{ ...counts, costUsd: 0.0125 }]);
  // A reported 0 is a cost, while a missing one is unknown.
  assert.deepEqual(await usageFor(openrouter, { cost: 0 }), [{ ...counts, costUsd: 0 }]);
  for (const cost of [undefined, null, -1, "0.5"]) {
    assert.deepEqual(await usageFor(openrouter, { cost }), [counts], String(cost));
  }
  // On a person's own provider key the cost is OpenRouter's fee, without what the provider charges.
  const byok = { cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.02 } };
  assert.deepEqual(await usageFor(openrouter, byok), [{ ...counts, costUsd: 0.001 }]);
  // Another host's cost may be in any unit.
  for (const url of [
    "https://example.test/v1",
    "https://openrouter.ai.example.test/v1",
    "https://example.test/openrouter.ai",
  ]) {
    assert.deepEqual(await usageFor(url, { cost: 0.0125 }), [counts], url);
  }
});

test("OpenAI-compatible adapter sends reasoning_effort only when there is one", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() =>
    sseResponse(['{"choices":[{"delta":{"content":"ok"}}]}', "[DONE]"]),
  );
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  await drain(openaiAdapter, backend, input({ effort: "max" }));
  await drain(openaiAdapter, backend);
  assert.equal(bodies[0]?.reasoning_effort, "max");
  assert.equal("reasoning_effort" in (bodies[1] ?? {}), false);
});

test("OpenAI-compatible adapter sends images and text files with the last message, in order", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() =>
    sseResponse(['{"choices":[{"delta":{"content":"ok"}}]}', "[DONE]"]),
  );
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const earlier = [
    { role: "user" as const, content: "hi" },
    { role: "assistant" as const, content: "hello" },
  ];
  const messages = [...earlier, { role: "user" as const, content: "Compare these" }];
  const data = Buffer.from("naïve, 1").toString("base64");
  const csv = { name: "a.csv", mime: "text/csv", data };
  await drain(openaiAdapter, backend, input({ messages, attachments: [PNG, csv, JPG] }));
  const image = (file: typeof PNG) => ({
    type: "image_url",
    image_url: { url: `data:${file.mime};base64,${file.data}` },
  });
  assert.deepEqual(bodies[0]?.messages, [
    ...earlier,
    {
      role: "user",
      content: [
        image(PNG),
        { type: "text", text: "File a.csv:\nnaïve, 1" },
        image(JPG),
        { type: "text", text: "Compare these" },
      ],
    },
  ]);

  // Without an image the content stays a plain string.
  await drain(openaiAdapter, backend, input({ attachments: [csv] }));
  assert.deepEqual(bodies[1]?.messages, [
    { role: "user", content: "File a.csv:\nnaïve, 1\n\nhello" },
  ]);
});

test("OpenAI-compatible adapter makes no request with an attachment it can't send", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (() => assert.fail("made a request")) as typeof fetch;
  const backend = makeBackend({
    id: "d",
    label: "DeepSeek",
    baseUrl: "https://example.test",
    apiKeyEnv: "TEST_KEY",
  });
  for (const mime of ["application/pdf", "application/zip"]) {
    const file = { name: "a", mime, data: "AA==" };
    await assert.rejects(drain(openaiAdapter, backend, input({ attachments: [PNG, file] })), {
      name: "BackendError",
      kind: "unavailable",
      message: `DeepSeek cannot read ${mime} files`,
    });
  }
});

test("OpenAI-compatible adapter asks for a strict JSON schema only when given one", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() =>
    sseResponse(['{"choices":[{"delta":{"content":"{}"}}]}', "[DONE]"]),
  );
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  await drain(openaiAdapter, backend, input({ replySchema: REPLY_SCHEMA }));
  await drain(openaiAdapter, backend);
  assert.deepEqual(bodies[0]?.response_format, {
    type: "json_schema",
    json_schema: { name: "reply", strict: true, schema: REPLY_SCHEMA },
  });
  assert.equal("response_format" in (bodies[1] ?? {}), false);
});

test("a refusal in place of a structured reply is a refusal, not an empty answer", async () => {
  process.env.TEST_KEY = "key";
  recordBodies(() =>
    sseResponse([
      '{"choices":[{"delta":{"refusal":"I can\'t"}}]}',
      '{"choices":[{"delta":{"refusal":" help."}}]}',
      '{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}',
      "[DONE]",
    ]),
  );
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  const events = await drainFailing(openaiAdapter, backend, "refused");
  assert.deepEqual(events, [{ type: "usage", inputTokens: 3, outputTokens: 2 }]);
});

test("Gemini adapter sends the effort as a thinking level", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() => sseResponse([geminiChunk("ok", undefined, "STOP")]));
  const backend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });
  await drain(geminiAdapter, backend, input({ effort: "minimal" }));
  await drain(geminiAdapter, backend);
  const config = (index: number) => bodies[index]?.generationConfig as Record<string, unknown>;
  assert.deepEqual(config(0).thinkingConfig, { thinkingLevel: "minimal" });
  assert.equal(config(1).thinkingConfig, undefined);
});

test("OpenAI-compatible adapter adds extraBody without overriding core fields", async () => {
  process.env.TEST_KEY = "key";
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as Record<string, unknown>;
    return sseResponse(["[DONE]"]);
  }) as typeof fetch;

  const backend = makeBackend({
    id: "r",
    model: "real-model",
    baseUrl: "https://example.test",
    apiKeyEnv: "TEST_KEY",
    extraBody: { reasoning: { enabled: false }, model: "sneaky", stream: false },
  });
  await drain(openaiAdapter, backend);
  assert.deepEqual(body?.reasoning, { enabled: false });
  assert.equal(body?.model, "real-model");
  assert.equal(body?.stream, true);
});

test("OpenAI gets the output limit as max_completion_tokens, and other hosts as max_tokens", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() => sseResponse(["[DONE]"]));
  // Extras can neither replace the limit nor add the other field, which OpenAI refuses.
  const extraBody = { max_tokens: 1, max_completion_tokens: 2 };
  const limits = async (baseUrl: string, overrides: Partial<Backend>, maxOutputTokens?: number) => {
    const backend = makeBackend({ id: "o", baseUrl, apiKeyEnv: "TEST_KEY", ...overrides });
    await drain(openaiAdapter, backend, input({ maxOutputTokens }));
    const { max_tokens, max_completion_tokens } = bodies.at(-1) ?? {};
    return { max_tokens, max_completion_tokens };
  };

  for (const url of ["https://api.openai.com/v1", "https://eu.api.openai.com/v1"]) {
    const expected = { max_tokens: undefined, max_completion_tokens: 500 };
    assert.deepEqual(await limits(url, {}, 500), expected, url);
    assert.deepEqual(await limits(url, { extraBody }, 500), expected, url);
  }
  for (const url of [
    "https://api.deepseek.com",
    "http://localhost:11434/v1",
    "https://api.openai.com.example.test/v1",
    "https://example.test/api.openai.com/v1",
  ]) {
    const expected = { max_tokens: 500, max_completion_tokens: undefined };
    assert.deepEqual(await limits(url, {}, 500), expected, url);
    assert.equal((await limits(url, { extraBody }, 500)).max_tokens, 500, url);
  }

  // With no limit asked for, none is added and the extras are left as they are.
  const none = { max_tokens: undefined, max_completion_tokens: undefined };
  assert.deepEqual(await limits("https://api.openai.com/v1", {}), none);
  assert.deepEqual(await limits("https://api.openai.com/v1", { extraBody }), extraBody);
});

test("OpenAI-compatible adapter sends no key to a local server without one, and no redirect leaves it", async () => {
  const sent: RequestInit[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(init);
    return sseResponse(['{"choices":[{"delta":{"content":"ok"}}]}', "[DONE]"]);
  }) as typeof fetch;
  const local = makeBackend({ id: "l", baseUrl: "http://localhost:11434/v1" });
  assert.equal(textOf(await drain(openaiAdapter, local)), "ok");
  assert.equal(new Headers(sent[0]?.headers).has("authorization"), false);
  assert.equal(sent[0]?.redirect, "error");

  // A local server that does have a key still needs it, and a remote host always does.
  await drainFailing(openaiAdapter, { ...local, apiKeyEnv: "TEST_KEY" }, "auth");
  await drainFailing(openaiAdapter, { ...local, baseUrl: "https://example.test" }, "auth");
  assert.equal(sent.length, 1);
});

test("an OpenRouter 403 is a rejected key only when nothing else explains it", async () => {
  process.env.TEST_KEY = "sk-router-secret";
  const backend = makeBackend({ id: "r", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  // The key straddles the 300 characters an error keeps, so it must go before the cut.
  const message = `Not allowed. ${"x".repeat(282)}sk-router-secret`;
  const flagged = { flagged_input: "my private prompt", provider_name: "P", model_slug: "m" };
  const failureOf = async (metadata: unknown, inStream: boolean) => {
    const body = JSON.stringify({ error: { code: 403, message, metadata } });
    globalThis.fetch = (async () =>
      inStream
        ? sseResponse([body])
        : new Response(body, { status: 403 })) as unknown as typeof fetch;
    let failure: BackendError | undefined;
    await assert.rejects(drain(openaiAdapter, backend), (error: BackendError) => {
      failure = error;
      return true;
    });
    assert.ok(failure);
    assert.doesNotMatch(failure.message, /sk-r/);
    return failure;
  };
  for (const inStream of [false, true]) {
    for (const metadata of [
      { reasons: ["violence"], ...flagged },
      { patterns: ["ssn"], ...flagged },
      { error_type: "content_policy_violation", raw: "my private prompt" },
      { error_type: "refusal", raw: "my private prompt" },
    ]) {
      const failure = await failureOf(metadata, inStream);
      assert.equal(failure.kind, "refused", JSON.stringify(metadata));
      assert.match(failure.message, /Not allowed/);
      assert.doesNotMatch(failure.message, /private/);
    }
    for (const limit_source of [
      "openrouter_guardrail_budget",
      "openrouter_workspace_budget",
      "openrouter_key_limit",
    ]) {
      const resets_at = new Date(Date.now() + 3_600_000).toISOString();
      const failure = await failureOf({ limit_source, resets_at }, inStream);
      assert.equal(failure.kind, "rate_limit", limit_source);
      const pause = failure.retryAfterMs ?? 0;
      assert.ok(pause > 3_500_000 && pause <= 3_600_000, String(pause));
      // A lifetime budget never resets.
      const lifetime = await failureOf({ limit_source, resets_at: null }, inStream);
      assert.equal(lifetime.kind, "rate_limit");
      assert.equal(lifetime.retryAfterMs, undefined);
    }
    for (const metadata of [
      undefined,
      null,
      {},
      { error_type: "permission_denied" },
      { reasons: "none", limit_source: "something_else" },
    ]) {
      const failure = await failureOf(metadata, inStream);
      assert.equal(failure.kind, "auth", JSON.stringify(metadata));
    }
  }
});

test("OpenAI-compatible adapter maps an auth failure", async () => {
  process.env.TEST_KEY = "bad";
  globalThis.fetch = (async () =>
    new Response('{"error":"invalid key"}', { status: 401 })) as unknown as typeof fetch;
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  await assert.rejects(
    drain(openaiAdapter, backend),
    (error: BackendError) => error.kind === "auth",
  );
});

test("Gemini adapter sends attachments and returns images", async () => {
  process.env.TEST_KEY = "key";
  let body: { contents: { parts: Record<string, unknown>[] }[] } | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body)) as typeof body;
    return sseResponse([
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { text: "thinking", thought: true },
                { text: "Here" },
                { inlineData: { mimeType: "image/png", data: "AAAA" } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 5, thoughtsTokenCount: 6 },
      }),
    ]);
  }) as typeof fetch;

  const backend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });
  const events = await drain(
    geminiAdapter,
    backend,
    input({ attachments: [{ name: "a.png", mime: "image/png", data: "BBBB" }] }),
  );
  assert.equal(textOf(events), "Here");
  assert.ok(events.some((event) => event.type === "image" && event.data === "AAAA"));
  // Thinking is billed as output, which candidatesTokenCount leaves it out of.
  assert.deepEqual(usageOf(events), [
    { type: "usage", inputTokens: 4, outputTokens: 11, reasoningTokens: 6 },
  ]);
  assert.deepEqual(body?.contents[0]?.parts[0], {
    inlineData: { mimeType: "image/png", data: "BBBB" },
  });
});

test("Gemini safety blocks are refusals", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }),
    ])) as unknown as typeof fetch;
  const backend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });
  await assert.rejects(
    drain(geminiAdapter, backend),
    (error: BackendError) => error.kind === "refused",
  );
});

const geminiBackend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });

/** One chunk of a Gemini reply. */
const geminiChunk = (
  text: string,
  usageMetadata?: Record<string, number>,
  finishReason?: string,
): string =>
  JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason }], usageMetadata });

test(
  "a cancelled Gemini call keeps the usage its chunks had reported",
  { timeout: 5_000 },
  async () => {
    process.env.TEST_KEY = "key";
    const chunk = geminiChunk("Hel", {
      promptTokenCount: 4,
      candidatesTokenCount: 1,
      thoughtsTokenCount: 30,
    });
    fakeHangingApi(`data: ${chunk}\n\n`);
    const events = await cancelAtUsage(geminiAdapter, geminiBackend);
    assert.deepEqual(usageOf(events), [
      { type: "usage", inputTokens: 4, outputTokens: 31, reasoningTokens: 30 },
    ]);
  },
);

test("Gemini usage is a running total, kept when a chunk leaves a count out", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      geminiChunk("Hel", { promptTokenCount: 4, thoughtsTokenCount: 30 }),
      geminiChunk("lo"),
      geminiChunk("!", { promptTokenCount: 4, candidatesTokenCount: 3 }, "STOP"),
    ])) as unknown as typeof fetch;
  const events = await drain(geminiAdapter, geminiBackend);
  assert.equal(textOf(events), "Hello!");
  assert.deepEqual(usageOf(events), [
    { type: "usage", inputTokens: 4, outputTokens: 30, reasoningTokens: 30 },
    { type: "usage", inputTokens: 4, outputTokens: 33, reasoningTokens: 30 },
  ]);
});

test("Gemini usage keeps a reported 0 for thinking", async () => {
  process.env.TEST_KEY = "key";
  const reported = { promptTokenCount: 4, candidatesTokenCount: 3, thoughtsTokenCount: 0 };
  globalThis.fetch = (async () =>
    sseResponse([geminiChunk("Hi", reported, "STOP")])) as unknown as typeof fetch;
  assert.deepEqual(usageOf(await drain(geminiAdapter, geminiBackend)), [
    { type: "usage", inputTokens: 4, outputTokens: 3, reasoningTokens: 0 },
  ]);
});

test("Gemini usage has the cached input it reports, out of the input tokens", async () => {
  process.env.TEST_KEY = "key";
  const usageFor = async (...chunks: string[]) => {
    globalThis.fetch = (async () => sseResponse(chunks)) as unknown as typeof fetch;
    return usageOf(await drain(geminiAdapter, geminiBackend));
  };
  const counts = { type: "usage", inputTokens: 1000, outputTokens: 5 };
  const reported = { promptTokenCount: 1000, candidatesTokenCount: 5 };
  // promptTokenCount includes cached tokens, so they are never added to it. A later chunk that
  // leaves the count out keeps it.
  assert.deepEqual(
    await usageFor(
      geminiChunk("Hel", { ...reported, cachedContentTokenCount: 800 }),
      geminiChunk("lo", reported, "STOP"),
    ),
    [
      { ...counts, cachedInputTokens: 800 },
      { ...counts, cachedInputTokens: 800 },
    ],
  );
  // A reported 0 is a count, while a missing one is unknown.
  assert.deepEqual(
    await usageFor(geminiChunk("Hi", { ...reported, cachedContentTokenCount: 0 }, "STOP")),
    [{ ...counts, cachedInputTokens: 0 }],
  );
  assert.deepEqual(await usageFor(geminiChunk("Hi", reported, "STOP")), [counts]);
});

test("a Gemini safety stop reports the cached part of the prompt it is billed for", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      geminiChunk(
        "",
        { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 9 },
        "SAFETY",
      ),
    ])) as unknown as typeof fetch;
  assert.deepEqual(await drainFailing(geminiAdapter, geminiBackend, "refused"), [
    { type: "usage", inputTokens: 1000, outputTokens: 0, cachedInputTokens: 800 },
  ]);
});

test("a Gemini safety stop reports the prompt and the output before it", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      geminiChunk("Hel", { promptTokenCount: 4, candidatesTokenCount: 1 }),
      geminiChunk("lo", { promptTokenCount: 4, candidatesTokenCount: 9 }, "SAFETY"),
    ])) as unknown as typeof fetch;
  const events = await drainFailing(geminiAdapter, geminiBackend, "refused");
  assert.deepEqual(usageOf(events).at(-1), { type: "usage", inputTokens: 4, outputTokens: 1 });
});

test("a Gemini safety stop in the first chunk reports the prompt alone", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      geminiChunk("", { promptTokenCount: 4, candidatesTokenCount: 9 }, "SAFETY"),
    ])) as unknown as typeof fetch;
  const events = await drainFailing(geminiAdapter, geminiBackend, "refused");
  assert.deepEqual(events, [{ type: "usage", inputTokens: 4, outputTokens: 0 }]);
});

/** Checks that each reason ends a Gemini call as this failure, counting only the tokens billed. */
async function assertGeminiStops(reasons: string[], kind: "refused" | "unavailable") {
  process.env.TEST_KEY = "key";
  const counts = { promptTokenCount: 4, candidatesTokenCount: 9 };
  for (const reason of reasons) {
    globalThis.fetch = (async () =>
      sseResponse([geminiChunk("", counts, reason)])) as unknown as typeof fetch;
    // Unlike a safety stop, one of these in the first chunk bills nothing, not even the prompt.
    assert.deepEqual(await drainFailing(geminiAdapter, geminiBackend, kind), [], reason);

    globalThis.fetch = (async () =>
      sseResponse([
        geminiChunk("Hel", { promptTokenCount: 4, candidatesTokenCount: 1 }),
        geminiChunk("", counts, reason),
      ])) as unknown as typeof fetch;
    const events = await drainFailing(geminiAdapter, geminiBackend, kind);
    const billed = { type: "usage", inputTokens: 4, outputTokens: 1 };
    assert.deepEqual(usageOf(events).at(-1), billed, reason);
  }
}

test("every Gemini finish reason that blocks an answer is a refusal", () =>
  assertGeminiStops(
    [
      "RECITATION",
      "LANGUAGE",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "SPII",
      "IMAGE_SAFETY",
      "IMAGE_PROHIBITED_CONTENT",
      "IMAGE_RECITATION",
      "ESCALATION",
      "PUP_LIMITED_DISABLED",
    ],
    "refused",
  ));

test("every Gemini finish reason that is a failure is unavailable", () =>
  assertGeminiStops(
    [
      "OTHER",
      "MALFORMED_FUNCTION_CALL",
      "IMAGE_OTHER",
      "NO_IMAGE",
      "UNEXPECTED_TOOL_CALL",
      "TOO_MANY_TOOL_CALLS",
      "MISSING_THOUGHT_SIGNATURE",
      "MALFORMED_RESPONSE",
    ],
    "unavailable",
  ));

test("a Gemini stop, token limit or unknown finish reason ends an answer", async () => {
  process.env.TEST_KEY = "key";
  const counts = { promptTokenCount: 4, candidatesTokenCount: 9 };
  for (const reason of ["STOP", "MAX_TOKENS", "CONTINUATION", "BRAND_NEW"]) {
    globalThis.fetch = (async () =>
      sseResponse([geminiChunk("Hello", counts, reason)])) as unknown as typeof fetch;
    const events = await drain(geminiAdapter, geminiBackend);
    assert.equal(textOf(events), "Hello", reason);
    assert.deepEqual(usageOf(events), [{ type: "usage", inputTokens: 4, outputTokens: 9 }]);
  }
});

test("a prompt Gemini blocks is not billed, so its token counts are not usage", async () => {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    sseResponse([
      JSON.stringify({
        promptFeedback: { blockReason: "SAFETY" },
        usageMetadata: { promptTokenCount: 4 },
      }),
    ])) as unknown as typeof fetch;
  assert.deepEqual(await drainFailing(geminiAdapter, geminiBackend, "refused"), []);
});

/** The error Gemini answers a call with, or sends in a stream. */
const geminiError = (code: number, message: string, details: unknown[]) =>
  JSON.stringify({ error: { code, message, status: "RESOURCE_EXHAUSTED", details } }, null, 2);

const retryInfo = (retryDelay: unknown) => ({
  "@type": "type.googleapis.com/google.rpc.RetryInfo",
  retryDelay,
});

const quotaFailure = (...quotaIds: string[]) => ({
  "@type": "type.googleapis.com/google.rpc.QuotaFailure",
  violations: quotaIds.map((quotaId) => ({ quotaId })),
});

/** Runs Gemini against this error, and returns the failure. */
async function geminiFailure(status: number, body: string, headers: Record<string, string> = {}) {
  process.env.TEST_KEY = "key";
  globalThis.fetch = (async () =>
    new Response(body, { status, headers })) as unknown as typeof fetch;
  let failure: BackendError | undefined;
  await assert.rejects(drain(geminiAdapter, geminiBackend), (error: BackendError) => {
    failure = error;
    return true;
  });
  assert.ok(failure);
  return failure;
}

test("a Gemini 429 pauses for the retry delay in its body", async () => {
  // Long enough that the details come after the part of the body an error keeps.
  const message = `You exceeded your current quota. ${"x".repeat(400)}`;
  const perMinute = quotaFailure("GenerateRequestsPerMinutePerProjectPerModel-FreeTier");
  const pause = async (text: string, details: unknown[], headers?: Record<string, string>) => {
    const failure = await geminiFailure(429, geminiError(429, text, details), headers);
    assert.equal(failure.kind, "rate_limit");
    return failure.retryAfterMs;
  };
  assert.equal(await pause(message, [perMinute, retryInfo("36s")]), 36_000);
  assert.equal(await pause(message, [retryInfo("34.07s")]), 34_070);
  assert.equal(await pause("limit: 0.5, limit: 05", [retryInfo("36s")]), 36_000);
  // The header wins.
  assert.equal(await pause(message, [retryInfo("36s")], { "retry-after": "5" }), 5000);
  // A limit that lasts longer than its delay says is left to the caller's own pause.
  for (const quotaId of ["GenerateRequestsPerDayPerProjectPerModel-FreeTier", "DailyTokens"]) {
    const details = [quotaFailure("PerMinute", quotaId), retryInfo("36s")];
    assert.equal(await pause(message, details), undefined, quotaId);
  }
  for (const text of [
    `${message}\n* Quota exceeded for metric: requests, limit: 0, model: x`,
    "Your project has exceeded its monthly spending cap.",
  ]) {
    assert.equal(await pause(text, [perMinute, retryInfo("36s")]), undefined, text);
  }
  for (const bad of [retryInfo("soon"), retryInfo(36), retryInfo(undefined), null, "36s"]) {
    assert.equal(await pause(message, [bad]), undefined, JSON.stringify(bad));
  }
  for (const body of ["", "not JSON", "null", '{"error":"x"}', '{"error":{"details":{}}}']) {
    assert.equal((await geminiFailure(429, body)).retryAfterMs, undefined, body);
  }

  // The same error can come in a stream.
  const event = JSON.stringify(JSON.parse(geminiError(429, message, [retryInfo("36s")])));
  const failure = await geminiFailure(200, `data: ${event}\n\n`);
  assert.equal(failure.kind, "rate_limit");
  assert.equal(failure.retryAfterMs, 36_000);
});

test("a Gemini 400 is a rejected key only when its details say so", async () => {
  const reason = (name: string) => ({
    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
    reason: name,
    domain: "googleapis.com",
  });
  const kindOf = async (status: number, message: string, details: unknown[]) =>
    (await geminiFailure(status, geminiError(status, message, details))).kind;
  const message = "API key not valid. Please pass a valid API key.";
  assert.equal(await kindOf(400, message, [null, reason("API_KEY_INVALID")]), "auth");
  assert.equal(await kindOf(400, message, []), "bad_request");
  assert.equal(await kindOf(400, "API_KEY_INVALID", [reason("OTHER")]), "bad_request");
  assert.equal(await kindOf(503, message, [reason("API_KEY_INVALID")]), "unavailable");
});

test("a key Gemini rejects isn't in the error, however the reply quotes it", async () => {
  process.env.TEST_KEY = "AIza-made-up-key-123";
  // The key straddles the 300 characters an error keeps.
  for (const lead of ["", "x".repeat(240)]) {
    const body = geminiError(400, `${lead} API key not valid: AIza-made-up-key-123`, [
      { reason: "API_KEY_INVALID", metadata: { key: "AIza-made-up-key-123" } },
    ]);
    globalThis.fetch = (async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
    await assert.rejects(drain(geminiAdapter, geminiBackend), (error: BackendError) => {
      assert.equal(error.kind, "auth");
      assert.doesNotMatch(error.message, /AIza/);
      return true;
    });
  }
});

const claudeSse = (events: ({ type: string } & Record<string, unknown>)[]): string =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const claudeStart = (usage: Record<string, number>) => ({
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage,
  },
});

const claudeText = (text: string) => [
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
];

const claudeRefusal = (category: string | null, usage: Record<string, number>) => [
  {
    type: "message_delta",
    delta: {
      stop_reason: "refusal",
      stop_sequence: null,
      stop_details: { type: "refusal", category, explanation: null },
    },
    usage,
  },
  { type: "message_stop" },
];

const CLAUDE_STREAM = claudeSse([
  claudeStart({ input_tokens: 3, output_tokens: 1 }),
  ...claudeText("Hi"),
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 2 },
  },
  { type: "message_stop" },
]);

/** Stands in for the Claude API and records the headers and body of each request. */
function fakeClaudeApi(
  status = 200,
  bodies: Record<string, unknown>[] = [],
  reply = CLAUDE_STREAM,
): Headers[] {
  const seen: Headers[] = [];
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push(url instanceof Request ? url.headers : new Headers(init?.headers));
    const body = url instanceof Request ? await url.clone().text() : String(init?.body ?? "{}");
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    if (status !== 200) {
      return new Response(
        '{"type":"error","error":{"type":"authentication_error","message":"invalid token"}}',
        { status, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(reply, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return seen;
}

const claudeBackend = makeBackend({
  id: "claude",
  adapter: "anthropic",
  model: "claude-haiku-5-5",
  apiKeyEnv: "TEST_KEY",
});

test("Claude adapter sends the API key when one is set, even if signed in", async () => {
  process.env.TEST_KEY = "sk-test";
  process.env.ANTHROPIC_CONFIG_DIR = antFolder();
  delete process.env.ANTHROPIC_PROFILE;
  const seen = fakeClaudeApi();

  const events = await drain(anthropicAdapter, claudeBackend);
  assert.equal(textOf(events), "Hi");
  assert.deepEqual(events.at(-1), { type: "usage", inputTokens: 3, outputTokens: 2 });
  // SDK 1.x sends API keys as a bearer token; only the sign-in adds the OAuth beta.
  assert.equal(seen[0]?.get("authorization"), "Bearer sk-test");
  assert.doesNotMatch(seen[0]?.get("anthropic-beta") ?? "", /oauth/);
});

test("Claude adapter thinks at the chosen effort, and at the model default without one", async () => {
  process.env.TEST_KEY = "sk-test";
  const bodies: Record<string, unknown>[] = [];
  fakeClaudeApi(200, bodies);

  await drain(anthropicAdapter, claudeBackend, input({ effort: "xhigh" }));
  await drain(anthropicAdapter, claudeBackend);
  assert.deepEqual(bodies[0]?.output_config, { effort: "xhigh" });
  assert.deepEqual(bodies[0]?.thinking, { type: "adaptive" });
  // Models without effort levels, such as Haiku 4.5, take neither setting.
  assert.equal(bodies[1]?.output_config, undefined);
  assert.equal(bodies[1]?.thinking, undefined);
});

test("Claude adapter sends a reply schema as its output format, with or without an effort", async () => {
  process.env.TEST_KEY = "sk-test";
  const bodies: Record<string, unknown>[] = [];
  fakeClaudeApi(200, bodies);
  const format = { type: "json_schema", schema: REPLY_SCHEMA };

  await drain(
    anthropicAdapter,
    claudeBackend,
    input({ effort: "medium", replySchema: REPLY_SCHEMA }),
  );
  await drain(anthropicAdapter, claudeBackend, input({ replySchema: REPLY_SCHEMA }));
  assert.deepEqual(bodies[0]?.output_config, { effort: "medium", format });
  assert.deepEqual(bodies[1]?.output_config, { format });
  assert.equal(bodies[1]?.thinking, undefined);
});

test("Claude adapter uses the ant sign-in when no key is set", async () => {
  process.env.ANTHROPIC_CONFIG_DIR = antFolder(["default"], { token: "signed-in" });
  delete process.env.ANTHROPIC_PROFILE;
  const seen = fakeClaudeApi();

  const events = await drain(anthropicAdapter, claudeBackend);
  assert.equal(textOf(events), "Hi");
  assert.equal(seen[0]?.get("authorization"), "Bearer signed-in");
  assert.match(seen[0]?.get("anthropic-beta") ?? "", /oauth-2025-04-20/);
});

test(
  "a cancelled Claude call keeps the usage reported when it started",
  { timeout: 5_000 },
  async () => {
    process.env.TEST_KEY = "sk-test";
    fakeHangingApi(
      claudeSse([
        claudeStart({
          input_tokens: 3,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 100,
          output_tokens: 1,
        }),
      ]),
    );
    const events = await cancelAtUsage(anthropicAdapter, claudeBackend);
    assert.deepEqual(events, [
      {
        type: "usage",
        inputTokens: 123,
        outputTokens: 1,
        cachedInputTokens: 20,
        cacheWriteTokens: 100,
      },
    ]);
  },
);

test("Claude usage is a running total, kept when a message_delta leaves a count out", async () => {
  process.env.TEST_KEY = "sk-test";
  const delta = (usage: Record<string, number | null>) => ({
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage,
  });
  fakeClaudeApi(
    200,
    [],
    claudeSse([
      claudeStart({ input_tokens: 3, cache_read_input_tokens: 20, output_tokens: 1 }),
      ...claudeText("Hi"),
      delta({ input_tokens: null, output_tokens: 5 }),
      delta({ input_tokens: 10, output_tokens: 8 }),
      { type: "message_stop" },
    ]),
  );
  const events = await drain(anthropicAdapter, claudeBackend);
  assert.deepEqual(usageOf(events), [
    { type: "usage", inputTokens: 23, outputTokens: 1, cachedInputTokens: 20 },
    { type: "usage", inputTokens: 23, outputTokens: 5, cachedInputTokens: 20 },
    { type: "usage", inputTokens: 30, outputTokens: 8, cachedInputTokens: 20 },
  ]);
});

test("Claude usage has the cache reads and writes it reports, out of the input tokens", async () => {
  process.env.TEST_KEY = "sk-test";
  const usageFor = async (cache: Record<string, number | null>) => {
    fakeClaudeApi(
      200,
      [],
      claudeSse([
        claudeStart({ input_tokens: 50, output_tokens: 1 }),
        ...claudeText("Hi"),
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 5, ...cache },
        },
        { type: "message_stop" },
      ]),
    );
    return usageOf(await drain(anthropicAdapter, claudeBackend)).at(-1);
  };
  // input_tokens leaves both out, so they are added to it.
  assert.deepEqual(
    await usageFor({ cache_read_input_tokens: 800, cache_creation_input_tokens: 150 }),
    {
      type: "usage",
      inputTokens: 1000,
      outputTokens: 5,
      cachedInputTokens: 800,
      cacheWriteTokens: 150,
    },
  );
  // A reported 0 is a count, while a missing one is unknown.
  assert.deepEqual(
    await usageFor({ cache_read_input_tokens: 0, cache_creation_input_tokens: null }),
    { type: "usage", inputTokens: 50, outputTokens: 5, cachedInputTokens: 0 },
  );
  assert.deepEqual(await usageFor({}), { type: "usage", inputTokens: 50, outputTokens: 5 });
});

test("Claude usage has the thinking it reports, out of the output tokens", async () => {
  process.env.TEST_KEY = "sk-test";
  const usageFor = async (...details: unknown[]) => {
    const deltas = details.map((output_tokens_details) => ({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 505, output_tokens_details },
    }));
    fakeClaudeApi(
      200,
      [],
      claudeSse([
        claudeStart({ input_tokens: 64, output_tokens: 1 }),
        ...claudeText("Hi"),
        ...deltas,
        { type: "message_stop" },
      ]),
    );
    return usageOf(await drain(anthropicAdapter, claudeBackend)).at(-1);
  };
  const counts = { type: "usage", inputTokens: 64, outputTokens: 505 };
  // output_tokens includes thinking, so it is never added to it.
  assert.deepEqual(await usageFor({ thinking_tokens: 163 }), { ...counts, reasoningTokens: 163 });
  // A later message_delta that leaves the count out keeps it.
  assert.deepEqual(await usageFor({ thinking_tokens: 163 }, null), {
    ...counts,
    reasoningTokens: 163,
  });
  // A reported 0 is a count, while a missing one is unknown.
  assert.deepEqual(await usageFor({ thinking_tokens: 0 }), { ...counts, reasoningTokens: 0 });
  for (const none of [undefined, null, {}]) assert.deepEqual(await usageFor(none), counts);
});

test("a Claude refusal reports the tokens it is billed for", async () => {
  process.env.TEST_KEY = "sk-test";
  const refuse = async (category: string | null, text: string) => {
    fakeClaudeApi(
      200,
      [],
      claudeSse([
        claudeStart({ input_tokens: 412, output_tokens: 0 }),
        ...(text ? claudeText(text) : []),
        ...claudeRefusal(category, { output_tokens: text ? 7 : 0 }),
      ]),
    );
    return usageOf(await drainFailing(anthropicAdapter, claudeBackend, "refused")).at(-1);
  };
  // Partway through, every refusal is billed. Before any output, only some categories are.
  assert.deepEqual(await refuse("cyber", "Hi"), {
    type: "usage",
    inputTokens: 412,
    outputTokens: 7,
  });
  assert.deepEqual(await refuse("bio", ""), { type: "usage", inputTokens: 412, outputTokens: 0 });
  assert.deepEqual(await refuse("cyber", ""), { type: "usage", inputTokens: 0, outputTokens: 0 });
  assert.deepEqual(await refuse(null, ""), { type: "usage", inputTokens: 0, outputTokens: 0 });
});

/** One attempt in a Claude reply's usage.iterations. */
const claudeAttempt = (type: string, input: number, output: number, read = 0, write = 0) => ({
  type,
  model: "m",
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
});

/** The block that marks where a model declined and the next took over. */
const claudeHandover = (category: string | null) => [
  {
    type: "content_block_start",
    index: 0,
    content_block: {
      type: "fallback",
      from: { model: "a" },
      to: { model: "b" },
      trigger: { type: "refusal", category },
    },
  },
  { type: "content_block_stop", index: 0 },
];

/** Numbers the blocks of a Claude stream in order. */
function claudeBlocks(...blocks: Record<string, unknown>[][]) {
  return blocks.flatMap((events, index) =>
    events.map((event) => ({ ...event, type: String(event.type), index })),
  );
}

test("Claude usage counts each attempt that is billed after a refusal fallback", async () => {
  process.env.TEST_KEY = "sk-test";
  const usageFor = async (
    blocks: Record<string, unknown>[][],
    iterations: unknown,
    details?: unknown,
  ) => {
    fakeClaudeApi(
      200,
      [],
      claudeSse([
        claudeStart({ input_tokens: 412, output_tokens: 1 }),
        ...claudeBlocks(...blocks),
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 264, iterations, output_tokens_details: details },
        },
        { type: "message_stop" },
      ]),
    );
    return usageOf(await drain(anthropicAdapter, claudeBackend)).at(-1);
  };
  const usage = (inputTokens: number, outputTokens: number, cached = 0, written = 0) => ({
    type: "usage",
    inputTokens,
    outputTokens,
    cachedInputTokens: cached,
    cacheWriteTokens: written,
  });
  const answer = claudeText("Hi");
  const served = claudeAttempt("fallback_message", 412, 264, 10, 5);
  const declined = claudeAttempt("message", 535, 0, 20, 7);

  // Declined before any output: billed in some categories only.
  assert.deepEqual(
    await usageFor([claudeHandover("bio"), answer], [declined, served]),
    usage(535 + 27 + 412 + 15, 264, 30, 12),
  );
  for (const category of ["cyber", null]) {
    assert.deepEqual(
      await usageFor([claudeHandover(category), answer], [declined, served]),
      usage(412 + 15, 264, 10, 5),
    );
  }
  // Declined partway: billed in any category, output included.
  const partway = [claudeAttempt("message", 535, 40), served];
  const cutOff = [claudeText("Par"), claudeHandover("cyber"), answer];
  assert.deepEqual(await usageFor(cutOff, partway), usage(535 + 412 + 15, 304, 10, 5));
  // Each attempt goes by its own category.
  assert.deepEqual(
    await usageFor(
      [claudeHandover("cyber"), claudeHandover("bio"), answer],
      [claudeAttempt("message", 1000, 0), declined, served],
    ),
    usage(535 + 27 + 412 + 15, 264, 30, 12),
  );
  // Thinking is reported for the last attempt alone, so with output from another it isn't known.
  const thinking = { thinking_tokens: 100 };
  assert.deepEqual(await usageFor([claudeHandover("bio"), answer], [declined, served], thinking), {
    ...usage(535 + 27 + 412 + 15, 264, 30, 12),
    reasoningTokens: 100,
  });
  assert.deepEqual(await usageFor(cutOff, partway, thinking), usage(962, 304, 10, 5));
  // Without the attempts, or with ones that can't be matched to the refusals, the reply's own
  // counts stand.
  const own = { type: "usage", inputTokens: 412, outputTokens: 264 };
  for (const iterations of [null, undefined, [], [served]]) {
    assert.deepEqual(await usageFor([claudeHandover("bio"), answer], iterations), own);
  }
  assert.deepEqual(await usageFor([answer], [served]), own);
});

test("Claude usage leaves out unbilled refusals when every model declines", async () => {
  process.env.TEST_KEY = "sk-test";
  const refuse = async (first: string, last: string, text: string, iterations: unknown) => {
    const [delta, stop] = claudeRefusal(last, { output_tokens: text ? 7 : 0 });
    fakeClaudeApi(
      200,
      [],
      claudeSse([
        claudeStart({ input_tokens: 412, output_tokens: 0 }),
        ...claudeBlocks(claudeHandover(first), ...(text ? [claudeText(text)] : [])),
        { ...delta!, usage: { output_tokens: text ? 7 : 0, iterations } },
        stop!,
      ]),
    );
    const usage = usageOf(await drainFailing(anthropicAdapter, claudeBackend, "refused")).at(-1);
    return usage && [usage.inputTokens, usage.outputTokens];
  };
  const attempts = (output: number) => [
    claudeAttempt("message", 535, 0),
    claudeAttempt("fallback_message", 412, output),
  ];
  assert.deepEqual(await refuse("cyber", "cyber", "", null), [0, 0]);
  assert.deepEqual(await refuse("cyber", "bio", "", null), [412, 0]);
  assert.deepEqual(await refuse("cyber", "cyber", "Hi", null), [412, 7]);
  assert.deepEqual(await refuse("cyber", "cyber", "", attempts(0)), [0, 0]);
  assert.deepEqual(await refuse("bio", "cyber", "", attempts(0)), [535, 0]);
  assert.deepEqual(await refuse("cyber", "bio", "", attempts(0)), [412, 0]);
  assert.deepEqual(await refuse("bio", "cyber", "Hi", attempts(7)), [947, 7]);
});

test("Claude adapter asks for a refusal fallback on the models that have one", async () => {
  process.env.TEST_KEY = "sk-test";
  const sent = async (model: string) => {
    const bodies: Record<string, unknown>[] = [];
    const seen = fakeClaudeApi(200, bodies);
    await drain(anthropicAdapter, { ...claudeBackend, model });
    return {
      fallbacks: bodies[0]?.fallbacks,
      beta: /server-side-fallback-2026-07-01/.test(seen[0]?.get("anthropic-beta") ?? ""),
    };
  };
  for (const model of [
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-opus-5-6",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-sonnet-5-6",
    "claude-sonnet-5-5",
  ]) {
    assert.deepEqual(await sent(model), { fallbacks: "default", beta: true }, model);
  }
  for (const model of ["claude-haiku-5-5", "claude-sonnet-5", "claude-opus-4-8"]) {
    assert.deepEqual(await sent(model), { fallbacks: undefined, beta: false }, model);
  }
});

test("a Claude reply that doesn't match its schema fails, after the usage it is billed for", async () => {
  process.env.TEST_KEY = "sk-test";
  // The JSON can be cut short, or missing.
  for (const text of ['{"answer":', ""]) {
    fakeClaudeApi(
      200,
      [],
      claudeSse([
        claudeStart({ input_tokens: 412, output_tokens: 0 }),
        ...(text ? claudeText(text) : []),
        {
          type: "message_delta",
          delta: { stop_reason: "schema_enforcement_failed", stop_sequence: null },
          usage: { output_tokens: 7 },
        },
        { type: "message_stop" },
      ]),
    );
    const events = await drainFailing(
      anthropicAdapter,
      { ...claudeBackend, model: "claude-opus-5-6" },
      "unavailable",
      input({ replySchema: REPLY_SCHEMA }),
      /didn't match the reply schema/,
    );
    assert.deepEqual(usageOf(events).at(-1), { type: "usage", inputTokens: 412, outputTokens: 7 });
  }
});

test("Claude adapter asks for a fresh ant login when the sign-in is rejected", async () => {
  process.env.ANTHROPIC_CONFIG_DIR = antFolder();
  delete process.env.ANTHROPIC_PROFILE;
  fakeClaudeApi(401);

  await assert.rejects(
    drain(anthropicAdapter, claudeBackend),
    (error: BackendError) => error.kind === "auth" && /ant auth login/.test(error.message),
  );
});

test("Claude adapter refuses to run with no key and no sign-in", async () => {
  process.env.ANTHROPIC_CONFIG_DIR = antFolder([]);
  delete process.env.ANTHROPIC_PROFILE;
  const seen = fakeClaudeApi();

  await assert.rejects(
    drain(anthropicAdapter, claudeBackend),
    (error: BackendError) =>
      error.kind === "auth" && error.message === 'Set TEST_KEY or run "ant auth login"',
  );
  assert.equal(seen.length, 0);
});

test("Claude adapter sends each attachment type with the last message only, in order", async () => {
  process.env.TEST_KEY = "sk-test";
  const bodies: Record<string, unknown>[] = [];
  fakeClaudeApi(200, bodies);
  const earlier = [
    { role: "user" as const, content: "hi" },
    { role: "assistant" as const, content: "hello" },
  ];
  const messages = [...earlier, { role: "user" as const, content: "Compare these" }];
  const gif = { name: "a.gif", mime: "image/gif", data: "R0lG" };
  const webp = { name: "a.webp", mime: "image/webp", data: "UklG" };
  const pdf = { name: "a.pdf", mime: "application/pdf", data: "JVBERg==" };
  const data = Buffer.from("naïve, 1").toString("base64");
  const csv = { name: "a.csv", mime: "text/csv", data };
  const attachments = [PNG, pdf, JPG, csv, gif, webp];
  await drain(anthropicAdapter, claudeBackend, input({ messages, attachments }));
  const source = (file: typeof PNG) => ({
    type: "base64",
    media_type: file.mime,
    data: file.data,
  });
  assert.deepEqual(bodies[0]?.messages, [
    ...earlier,
    {
      role: "user",
      content: [
        { type: "image", source: source(PNG) },
        { type: "document", title: "a.pdf", source: source(pdf) },
        { type: "image", source: source(JPG) },
        { type: "text", text: "File a.csv:\nnaïve, 1" },
        { type: "image", source: source(gif) },
        { type: "image", source: source(webp) },
        { type: "text", text: "Compare these" },
      ],
    },
  ]);
});

test("Claude adapter makes no request with an attachment it can't send", async () => {
  process.env.TEST_KEY = "sk-test";
  const seen = fakeClaudeApi();
  for (const mime of ["image/heic", "application/zip"]) {
    const file = { name: "a", mime, data: "AA==" };
    await assert.rejects(
      drain(anthropicAdapter, claudeBackend, input({ attachments: [PNG, file] })),
      { name: "BackendError", kind: "unavailable", message: `Claude cannot read ${mime} files` },
    );
  }
  assert.equal(seen.length, 0);
});

test("Claude adapter makes no request at an effort Claude doesn't take", async () => {
  process.env.TEST_KEY = "sk-test";
  const seen = fakeClaudeApi();
  for (const effort of ["none", "minimal"] as const) {
    await assert.rejects(drain(anthropicAdapter, claudeBackend, input({ effort })), {
      name: "BackendError",
      kind: "bad_request",
      message: `Claude does not accept ${effort} effort`,
    });
  }
  assert.equal(seen.length, 0);
});

/** Stands in for a Claude API that refuses every request, and tells the SDK not to try again. */
function failingClaudeApi(status: number, type: string, headers: Record<string, string> = {}) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ type: "error", error: { type, message: "No luck" } }), {
      status,
      headers: { "content-type": "application/json", "x-should-retry": "false", ...headers },
    })) as unknown as typeof fetch;
}

// https://platform.claude.com/docs/en/api/errors#http-errors
for (const [status, type, kind] of [
  [400, "invalid_request_error", "bad_request"],
  [401, "authentication_error", "auth"],
  [402, "billing_error", "rate_limit"],
  [403, "permission_error", "auth"],
  [404, "not_found_error", "unavailable"],
  [409, "conflict_error", "unavailable"],
  [413, "request_too_large", "bad_request"],
  [422, "invalid_request_error", "bad_request"],
  [429, "rate_limit_error", "rate_limit"],
  [500, "api_error", "unavailable"],
  [500, "timeout_error", "unavailable"],
  [504, "timeout_error", "unavailable"],
  [529, "overloaded_error", "unavailable"],
] as const) {
  test(`a Claude API ${status} ${type} fails as ${kind}, with Claude's message`, async () => {
    process.env.TEST_KEY = "sk-test";
    failingClaudeApi(status, type);
    await assert.rejects(drain(anthropicAdapter, claudeBackend), (error: BackendError) => {
      assert.ok(error instanceof BackendError);
      assert.equal(error.kind, kind);
      assert.match(error.message, new RegExp(`^${status} No luck`));
      assert.equal(error.retryAfterMs, undefined);
      return true;
    });
  });
}

// https://platform.claude.com/docs/en/api/handle-errors#handle-an-error-in-a-stream
for (const [type, kind] of [
  ["invalid_request_error", "bad_request"],
  ["authentication_error", "auth"],
  ["billing_error", "rate_limit"],
  ["permission_error", "auth"],
  ["not_found_error", "unavailable"],
  ["request_too_large", "bad_request"],
  ["rate_limit_error", "rate_limit"],
  ["api_error", "unavailable"],
  ["timeout_error", "unavailable"],
  ["overloaded_error", "unavailable"],
  ["an_error_added_later", "unavailable"],
] as const) {
  test(`a Claude ${type} in a stream fails as ${kind}, after what came before it`, async () => {
    process.env.TEST_KEY = "sk-test";
    const reply = claudeSse([
      claudeStart({ input_tokens: 3, output_tokens: 1 }),
      ...claudeText("Hi"),
      { type: "error", error: { type, message: "No luck" } },
    ]);
    const seen = fakeClaudeApi(200, [], reply);
    const events: OutputEvent[] = [];
    await assert.rejects(
      async () => {
        for await (const event of anthropicAdapter(claudeBackend, input())) events.push(event);
      },
      (error: BackendError) => {
        assert.ok(error instanceof BackendError);
        assert.equal(error.kind, kind);
        assert.match(error.message, /^No luck/);
        assert.equal(error.retryAfterMs, undefined);
        return true;
      },
    );
    assert.equal(textOf(events), "Hi");
    assert.deepEqual(usageOf(events), [{ type: "usage", inputTokens: 3, outputTokens: 1 }]);
    assert.equal(seen.length, 1);
  });
}

test("a Claude 429 carries its retry-after", async () => {
  process.env.TEST_KEY = "sk-test";
  failingClaudeApi(429, "rate_limit_error", { "retry-after": "30" });
  await assert.rejects(drain(anthropicAdapter, claudeBackend), {
    kind: "rate_limit",
    retryAfterMs: 30_000,
  });
});

/** Stands in for a Claude API that fails the first request and answers the next, counting them. */
function onceFailingClaudeApi(first: () => Response): { requests: number } {
  const seen = { requests: 0 };
  globalThis.fetch = (async () => {
    seen.requests += 1;
    if (seen.requests === 1) return first();
    return new Response(CLAUDE_STREAM, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return seen;
}

const claudeFailure = (status: number, headers: Record<string, string> = {}) =>
  new Response('{"type":"error","error":{"type":"api_error","message":"No luck"}}', {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

for (const [name, status, headers, kind, retryAfterMs] of [
  ["429 with a long retry-after", 429, { "retry-after": "3600" }, "rate_limit", 3_600_000],
  ["429 with a short retry-after", 429, { "retry-after": "1" }, "rate_limit", 1000],
  ["429 with no retry-after", 429, {}, "rate_limit", undefined],
  ["429 that says to retry", 429, { "x-should-retry": "true" }, "rate_limit", undefined],
  ["529 with a long retry-after", 529, { "retry-after": "3600" }, "unavailable", undefined],
  ["529 with a long retry-after-ms", 529, { "retry-after-ms": "60000" }, "unavailable", undefined],
  [
    "503 with a retry-after date",
    503,
    { "retry-after": "Fri, 01 Jan 2100 00:00:00 GMT" },
    "unavailable",
    undefined,
  ],
] as const) {
  test(`a Claude ${name} fails without a retry`, { timeout: 30_000 }, async (t) => {
    process.env.TEST_KEY = "sk-test";
    // The clock stands still, so a wait would never end.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const seen = onceFailingClaudeApi(() => claudeFailure(status, headers));
    await assert.rejects(drain(anthropicAdapter, claudeBackend), (error: BackendError) => {
      assert.equal(error.kind, kind);
      assert.match(error.message, new RegExp(`^${status} No luck`));
      assert.equal(error.retryAfterMs, retryAfterMs);
      return true;
    });
    assert.equal(seen.requests, 1);
  });
}

for (const [name, first] of [
  ["529", () => claudeFailure(529)],
  ["529 with a short retry-after", () => claudeFailure(529, { "retry-after": "1" })],
  [
    "dropped connection",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
] as const) {
  test(`a Claude ${name} is retried once`, async () => {
    process.env.TEST_KEY = "sk-test";
    const seen = onceFailingClaudeApi(first);
    assert.equal(textOf(await drain(anthropicAdapter, claudeBackend)), "Hi");
    assert.equal(seen.requests, 2);
  });
}

test(
  "cancelling while Claude's retry waits ends the run at once",
  { timeout: 30_000 },
  async (t) => {
    process.env.TEST_KEY = "sk-test";
    const controller = new AbortController();
    // The clock stands still, so only the abort can end the wait.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const seen = onceFailingClaudeApi(() => {
      setImmediate(() => setImmediate(() => controller.abort()));
      return claudeFailure(529, { "retry-after": "1" });
    });
    await assert.rejects(
      drain(anthropicAdapter, claudeBackend, input({ signal: controller.signal })),
      { name: "BackendError", kind: "cancelled" },
    );
    assert.equal(seen.requests, 1);
  },
);

test("a Claude API that can't be reached fails as unavailable", async () => {
  process.env.TEST_KEY = "sk-test";
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(drain(anthropicAdapter, claudeBackend), {
    name: "BackendError",
    kind: "unavailable",
  });
});

test("a Claude sign-in that has expired and can't be refreshed asks for a fresh ant login", async () => {
  const dir = antFolder();
  process.env.ANTHROPIC_CONFIG_DIR = dir;
  delete process.env.ANTHROPIC_PROFILE;
  const file = path.join(dir, "credentials", "default.json");
  const credentials = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...credentials, expires_at: 1 }));
  const seen = fakeClaudeApi();
  await assert.rejects(
    drain(anthropicAdapter, claudeBackend),
    (error: BackendError) => error.kind === "auth" && /ant auth login/.test(error.message),
  );
  assert.equal(seen.length, 0);
});

test("defaultAdapters has every built-in adapter under its own name", async () => {
  const adapters = defaultAdapters();
  assert.deepEqual(Object.keys(adapters).sort(), [...BUILTIN_ADAPTERS].sort());
  assert.equal(adapters.anthropic, anthropicAdapter);
  assert.equal(adapters.gemini, geminiAdapter);
  assert.equal(adapters.openai, openaiAdapter);
  // Only the CLI adapter names the CLI that can't take a file, and it starts none to say so.
  const zip = { name: "a.zip", mime: "application/zip", data: "AA==" };
  for (const adapter of ["copilot", "agy", "claude-cli", "codex"] as const) {
    const backend = makeBackend({ id: "c", label: "The CLI", adapter });
    await assert.rejects(drain(adapters[adapter], backend, input({ attachments: [zip] })), {
      name: "BackendError",
      kind: "unavailable",
      message: /cannot read application\/zip/,
    });
  }
});

test("defaultAdapters takes an app's own adapter, to add or to replace one", () => {
  const own: Adapter = async function* () {
    yield { type: "text", text: "own" };
  };
  const adapters = defaultAdapters({ mine: own, openai: own });
  assert.equal(adapters.mine, own);
  assert.equal(adapters.openai, own);
  assert.equal(adapters.gemini, geminiAdapter);
  assert.deepEqual(Object.keys(adapters).sort(), [...BUILTIN_ADAPTERS, "mine"].sort());
  // The built-in one is still there for the next caller.
  assert.equal(defaultAdapters().openai, openaiAdapter);
});

test("custom instructions go to OpenAI-compatible APIs as a system message", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() =>
    sseResponse(['{"choices":[{"delta":{"content":"ok"}}]}', "[DONE]"]),
  );
  const backend = makeBackend({ id: "d", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" });
  await drain(openaiAdapter, backend, input({ instructions: "Answer in French." }));
  await drain(openaiAdapter, backend);
  assert.deepEqual((bodies[0]?.messages as unknown[])[0], {
    role: "system",
    content: "Answer in French.",
  });
  assert.equal((bodies[0]?.messages as unknown[]).length, 2);
  assert.deepEqual(bodies[1]?.messages, [{ role: "user", content: "hello" }]);
});

test("custom instructions go to Gemini as its system instruction", async () => {
  process.env.TEST_KEY = "key";
  const bodies = recordBodies(() => sseResponse([geminiChunk("ok", undefined, "STOP")]));
  const backend = makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" });
  await drain(geminiAdapter, backend, input({ instructions: "Answer in French." }));
  await drain(geminiAdapter, backend);
  assert.deepEqual(bodies[0]?.systemInstruction, { parts: [{ text: "Answer in French." }] });
  assert.equal(bodies[1]?.systemInstruction, undefined);
});

test("custom instructions go to Claude as the system prompt", async () => {
  process.env.TEST_KEY = "sk-test";
  const bodies: Record<string, unknown>[] = [];
  fakeClaudeApi(200, bodies);
  await drain(anthropicAdapter, claudeBackend, input({ instructions: "Answer in French." }));
  await drain(anthropicAdapter, claudeBackend);
  assert.equal(bodies[0]?.system, "Answer in French.");
  assert.equal(bodies[1]?.system, undefined);
});

test("custom instructions lead the prompt a CLI reads", () => {
  const text = flatten([{ role: "user", content: "hello" }], "Answer in French.");
  assert.equal(text, "Follow these instructions from the user:\nAnswer in French.\n\nhello");
  assert.equal(flatten([{ role: "user", content: "hello" }], "  "), "hello");
});

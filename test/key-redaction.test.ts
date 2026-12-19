import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, mock, test } from "node:test";
import { anthropicAdapter } from "../src/adapters/anthropic.ts";
import { createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { geminiAdapter } from "../src/adapters/gemini.ts";
import { openaiAdapter } from "../src/adapters/openai.ts";
import { runWithFallback } from "../src/fallback.ts";
import type { RunEvent } from "../src/fallback.ts";
// From the package's entry point, since an app's own adapter needs them.
import {
  errorFromFetch,
  errorFromStatus,
  keysInUse,
  redactError,
  redactKeys,
} from "../src/index.ts";
import { secretsOf } from "../src/redact.ts";
import { withoutSecrets } from "../src/secret-env.ts";
import { BackendError } from "../src/types.ts";
import type {
  Adapter,
  AdapterName,
  Backend,
  FailureKind,
  GenerateInput,
  McpServer,
} from "../src/types.ts";
import { copilotCliLogin } from "../src/user-logins.ts";
import { UsageLedger } from "../src/usage.ts";
import {
  antFolder,
  fails,
  makeAccount,
  makeBackend,
  removeAntFolders,
  replies,
} from "./helpers.ts";

/** Made up, and nothing like a real key in any part a test looks for. */
const KEY = "made-up-Key_0123456789abcdefghijklmnopqrstuv";
/** Enough of the key to be worth hiding: no error may hold any run of it this long. */
const FRAGMENT = 8;

const realFetch = globalThis.fetch;
const ENV = [
  "TEST_KEY",
  "ANTHROPIC_CONFIG_DIR",
  "ANTHROPIC_PROFILE",
  "AWS_SECRET_ACCESS_KEY",
  "GH_TOKEN",
] as const;
const savedEnv = ENV.map((name) => process.env[name]);
const folders: string[] = [];
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
  ENV.forEach((name, index) => {
    if (savedEnv[index] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[index];
  });
  removeAntFolders();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function assertNoKey(text: string, where: string, key = KEY): void {
  for (let at = 0; at + FRAGMENT <= key.length; at += 1) {
    const piece = key.slice(at, at + FRAGMENT);
    assert.ok(!text.includes(piece), `${where} holds part of the key (${piece}): ${text}`);
  }
}

/** Everything the ledger wrote, whichever of SQLite's files it is in. */
function ledgerBytes(folder: string): string {
  return readdirSync(folder)
    .map((name) => readFileSync(path.join(folder, name), "latin1"))
    .join("\n");
}

interface Outcome {
  error: BackendError;
  events: RunEvent[];
  cooldown: string | null;
  stored: string;
}

/** Runs one backend that fails, with the usage database on disk, as an app would. */
async function failing(
  backend: Backend,
  adapter: Adapter,
  limitScope: "account" | "model" = "account",
): Promise<Outcome> {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-key-"));
  folders.push(folder);
  const ledger = new UsageLedger(path.join(folder, "usage.db"));
  const account = makeAccount(backend.account, { limitScope });
  const events: RunEvent[] = [];
  try {
    for await (const event of runWithFallback({
      backends: [backend],
      adapters: { [backend.adapter]: adapter },
      accounts: new Map([[account.id, account]]),
      ledger,
      input: { messages: [{ role: "user", content: "hi" }], attachments: [] },
      hasCommand: () => true,
    })) {
      events.push(event);
    }
  } catch (error) {
    assert.ok(error instanceof BackendError);
    const cooldown =
      ledger.headroom(account).cooldownReason ?? ledger.modelCooldown(backend.id)?.reason ?? null;
    ledger.close();
    return { error, events, cooldown, stored: ledgerBytes(folder) };
  }
  assert.fail("the backend was expected to fail");
}

/** What an adapter throws when it is called on its own, without runWithFallback. */
async function failure(
  adapter: Adapter,
  backend: Backend,
  input: Partial<GenerateInput> = {},
): Promise<BackendError> {
  try {
    for await (const event of adapter(backend, {
      messages: [{ role: "user", content: "hi" }],
      attachments: [],
      signal: new AbortController().signal,
      ...input,
    })) {
      void event;
    }
  } catch (error) {
    assert.ok(error instanceof BackendError);
    return error;
  }
  assert.fail("the adapter was expected to fail");
}

/** Checks every place a failure's text ends up. */
function assertClean({ error, events, cooldown, stored }: Outcome, key = KEY): void {
  assertNoKey(error.message, "the thrown message", key);
  assertNoKey(error.stack ?? "", "the stack", key);
  assertNoKey(JSON.stringify(events), "an event", key);
  assertNoKey(cooldown ?? "", "the cooldown", key);
  assertNoKey(stored, "the usage database", key);
}

interface Provider {
  name: string;
  backend: Backend;
  adapter: Adapter;
  /** A stream that says something, then fails with the message given. */
  stream: (message: string) => string;
  /** A stream that says something, then sends text that isn't JSON. */
  garbled?: (text: string) => string;
  kinds: Record<number, FailureKind>;
}

const sse = (data: string[]) => data.map((line) => `data: ${line}\n\n`).join("");
const claudeStart = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-haiku-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 3, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } },
]
  .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  .join("");

const KINDS: Record<number, FailureKind> = {
  400: "bad_request",
  401: "auth",
  402: "rate_limit",
  403: "auth",
  429: "rate_limit",
  500: "unavailable",
};

const PROVIDERS: Provider[] = [
  {
    name: "openai",
    backend: makeBackend({ id: "o", baseUrl: "https://example.test", apiKeyEnv: "TEST_KEY" }),
    adapter: openaiAdapter,
    stream: (message) =>
      sse([
        JSON.stringify({ choices: [{ delta: { content: "Hi" } }] }),
        JSON.stringify({ error: { message } }),
      ]),
    // Text that isn't JSON is skipped, since hosts send keep-alive comments as data.
    kinds: KINDS,
  },
  {
    name: "gemini",
    backend: makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "TEST_KEY" }),
    adapter: geminiAdapter,
    stream: (message) =>
      sse([
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "Hi" }] } }] }),
        JSON.stringify({ error: { message } }),
      ]),
    garbled: (text) => sse([text]),
    kinds: KINDS,
  },
  {
    name: "anthropic",
    backend: makeBackend({
      id: "a",
      adapter: "anthropic",
      model: "claude-haiku-5-5",
      apiKeyEnv: "TEST_KEY",
    }),
    adapter: anthropicAdapter,
    stream: (message) =>
      `${claudeStart}event: error\ndata: ${JSON.stringify({
        type: "error",
        error: { type: "api_error", message },
      })}\n\n`,
    garbled: (text) => `${claudeStart}event: content_block_delta\ndata: ${text}\n\n`,
    kinds: { ...KINDS, 402: "unavailable" },
  },
];

/** Google's words for a suspended key, which quote the key. */
const suspended = (key: string) =>
  `Permission denied: Consumer 'api_key:${key}' has been suspended.`;
const refusal = (message: string) => JSON.stringify({ type: "error", error: { message } });

function answerWith(body: string, status = 200): void {
  globalThis.fetch = (async () =>
    new Response(body, {
      status,
      headers: {
        "content-type": status === 200 ? "text/event-stream" : "application/json",
        "x-should-retry": "false",
      },
    })) as unknown as typeof fetch;
}

/** The message and kind, which apps match on. */
const shown = ({ error, cooldown }: Outcome) => ({
  kind: error.kind,
  message: error.message,
  cooldown,
});

test("a key is found as it is, in a URL and in JSON, and nothing else changes", () => {
  const key = 'abc+def/ghi="jkl"';
  const text = `${key} ?key=${encodeURIComponent(key)} ${JSON.stringify({ key })} is not set`;
  assert.equal(redactKeys(text, [` ${key}\n`]), '[key] ?key=[key] {"key":"[key]"} is not set');
  // One key that contains another goes whole.
  assert.equal(
    redactKeys("sk-12345-more and sk-12345", ["sk-12345", "sk-12345-more"]),
    "[key] and [key]",
  );
  // No key, or a stand-in for a server that needs none, leaves the text alone.
  const pull = "model not found, try `ollama pull`";
  assert.equal(redactKeys(pull, [undefined, "", " ", "x", "ollama"]), pull);
});

test("a failure without a key in it is passed on as it is", () => {
  const error = new BackendError("rate_limit", "Too many requests", 5_000);
  assert.equal(redactError(error, [KEY]), error);
  const clean = redactError(new BackendError("rate_limit", `slow down ${KEY}`, 5_000), [KEY]);
  assert.deepEqual(
    [clean.kind, clean.message, clean.retryAfterMs],
    ["rate_limit", "slow down [key]", 5_000],
  );
});

test("a person's key is the one in use, not the host's", () => {
  const backend = makeBackend({ id: "o", apiKeyEnv: "TEST_KEY", apiKey: "their-key" });
  assert.deepEqual(keysInUse(backend, { TEST_KEY: "host-key" }).filter(Boolean), ["their-key"]);
  assert.deepEqual(
    keysInUse({ ...backend, apiKey: undefined }, { TEST_KEY: "host-key" }).filter(Boolean),
    ["host-key"],
  );
});

for (const { name, backend, adapter, stream, garbled, kinds } of PROVIDERS) {
  test(`${name}: a refusal that quotes the key is thrown, sent and stored without it`, async () => {
    process.env.TEST_KEY = KEY;
    for (const [status, kind] of Object.entries(kinds)) {
      answerWith(refusal(suspended(KEY)), Number(status));
      const outcome = await failing(backend, adapter);
      assertClean(outcome);
      assert.equal(outcome.error.kind, kind, status);
      assert.match(outcome.error.message, /Consumer 'api_key:\[key\]' has been suspended/);

      // Only the key is different: the same reply with [key] in it reads the same.
      answerWith(refusal(suspended("[key]")), Number(status));
      assert.deepEqual(shown(outcome), shown(await failing(backend, adapter)), status);
    }
  });

  test(`${name}: an error in the middle of a stream loses the key`, async () => {
    process.env.TEST_KEY = KEY;
    answerWith(stream(suspended(KEY)));
    const outcome = await failing(backend, adapter);
    assertClean(outcome);
    assert.equal(outcome.error.kind, "unavailable");
    assert.match(outcome.error.message, /Consumer 'api_key:\[key\]' has been suspended/);
    assert.ok(outcome.events.some((event) => event.type === "text" && event.text === "Hi"));
  });

  test(`${name}: a person's own key is removed too`, async () => {
    delete process.env.TEST_KEY;
    const own = { ...backend, apiKey: `  ${KEY}\n` };
    answerWith(refusal(suspended(KEY)), 429);
    assertClean(await failing(own, adapter));
    assertClean(await failing(own, adapter, "model"));
  });

  test(`${name}: a key cut off by the length limit leaves no part behind`, async () => {
    process.env.TEST_KEY = KEY;
    for (const padding of [230, 250, 270, 290]) {
      answerWith(refusal(`${"x".repeat(padding)} ${KEY}`), 403);
      assertClean(await failing(backend, adapter));
    }
  });

  test(`${name}: a network error loses the key`, async () => {
    process.env.TEST_KEY = KEY;
    globalThis.fetch = (async () => {
      throw new Error(`proxy refused x-api-key ${KEY}`);
    }) as unknown as typeof fetch;
    const outcome = await failing(backend, adapter);
    assertClean(outcome);
    assert.equal(outcome.error.kind, "unavailable");
  });

  test(`${name}: a key that can't go in a header isn't quoted back`, async () => {
    // fetch names the whole header value when it refuses one.
    const broken = `${KEY.slice(0, 20)}\n${KEY.slice(20)}`;
    process.env.TEST_KEY = broken;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      new Headers(init.headers);
      return new Response("", { status: 200 });
    }) as typeof fetch;
    assertClean(await failing(backend, adapter), broken);
  });

  if (garbled) {
    test(`${name}: a stream event that isn't JSON leaves no part of the key`, async () => {
      process.env.TEST_KEY = KEY;
      const logged: unknown[][] = [];
      for (const level of ["error", "warn", "info", "debug", "log"] as const) {
        mock.method(console, level, (...args: unknown[]) => void logged.push(args));
      }
      // The JSON parser quotes the text around the place it stopped, which can be part of a key.
      for (const text of [KEY, `{"a":${KEY}}`, `"${KEY.slice(0, 12)}`]) {
        answerWith(garbled(text));
        const outcome = await failing(backend, adapter);
        assertClean(outcome);
        assert.equal(outcome.error.kind, "unavailable");
      }
      const log = JSON.stringify(logged);
      assert.ok(!log.includes(KEY), `the console holds the key: ${log}`);
    });
  }
}

test("a Claude sign-in's token is removed like a key", async () => {
  delete process.env.TEST_KEY;
  delete process.env.ANTHROPIC_PROFILE;
  process.env.ANTHROPIC_CONFIG_DIR = antFolder(["default"], { token: KEY });
  const backend = makeBackend({ id: "a", adapter: "anthropic", model: "claude-haiku-5-5" });
  answerWith(refusal(suspended(KEY)), 403);
  const outcome = await failing(backend, anthropicAdapter);
  assertClean(outcome);
  assert.match(outcome.error.message, /'api_key:\[key\]'.*ant auth login/);
});

test("a CLI that prints the key or token it runs on fails without it", async () => {
  const printing = ((_command, _args, options) =>
    spawn(
      process.execPath,
      ["-e", `console.error("429 rate limit for ${KEY}"); process.exit(1)`],
      options,
    )) as SpawnFn;
  const onOpenRouter = makeBackend({
    id: "c",
    adapter: "claude-cli",
    baseUrl: "https://openrouter.ai/api",
    apiKeyEnv: "TEST_KEY",
    apiKey: KEY,
  });
  const onPlan = makeBackend({ id: "p", adapter: "copilot", login: copilotCliLogin(KEY) });
  for (const backend of [onOpenRouter, onPlan]) {
    const outcome = await failing(backend, createCliAdapter(printing));
    assertClean(outcome);
    assert.equal(outcome.error.kind, "rate_limit");
    assert.match(outcome.error.message, /429 rate limit for \[key\]/);
  }
  // The host's own GitHub token, which Copilot gets when the backend has no person's login.
  process.env.GH_TOKEN = KEY;
  assertClean(await failing({ ...onPlan, login: undefined }, createCliAdapter(printing)));
});

/** A CLI that prints the value of one variable it was given, and is given nothing else. */
const printingItsOwn = (name: string) =>
  ((_command, _args, options) =>
    spawn(
      process.execPath,
      ["-e", `console.error("429 rate limit for " + process.env.${name}); process.exit(1)`],
      { ...options, env: { [name]: options.env?.[name] } },
    )) as SpawnFn;

/**
 * The variables each CLI documents for signing in, and others that hold its keys. Codex reads a
 * provider's key from the variable its config names, such as AZURE_OPENAI_KEY.
 */
const CLI_SIGN_INS: [AdapterName, string[]][] = [
  [
    "claude-cli",
    [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_FOUNDRY_API_KEY",
      "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
      "AWS_BEARER_TOKEN_BEDROCK",
      "AWS_SECRET_ACCESS_KEY",
      "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
      "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ],
  ],
  ["codex", ["AZURE_OPENAI_KEY", "CODEX_ACCESS_TOKEN", "CODEX_API_KEY", "OPENAI_API_KEY"]],
  ["copilot", ["COPILOT_GITHUB_TOKEN", "COPILOT_PROVIDER_API_KEY", "GH_TOKEN", "GITHUB_TOKEN"]],
  ["agy", ["GEMINI_API_KEY", "GOOGLE_API_KEY"]],
];

for (const [adapter, names] of CLI_SIGN_INS) {
  test(`${adapter}: a sign-in from the backend's env or login is removed`, async () => {
    await Promise.all(
      names.flatMap((name) =>
        (["env", "login"] as const).map(async (from) => {
          const backend = makeBackend({ id: "c", adapter, [from]: { [name]: KEY } });
          const outcome = await failing(backend, createCliAdapter(printingItsOwn(name)));
          assertClean(outcome);
          assert.match(outcome.error.message, /429 rate limit for \[key\]/, `${name} in ${from}`);
        }),
      ),
    );
  });
}

test("a secret a CLI inherits from the host, or gets in its settings, is removed", async () => {
  process.env.AWS_SECRET_ACCESS_KEY = KEY;
  const backend = makeBackend({ id: "c", adapter: "claude-cli" });
  const inherited = await failing(
    backend,
    createCliAdapter(printingItsOwn("AWS_SECRET_ACCESS_KEY")),
  );
  assertClean(inherited);
  assert.match(inherited.error.message, /429 rate limit for \[key\]/);

  delete process.env.AWS_SECRET_ACCESS_KEY;
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-key-"));
  folders.push(folder);
  const printing = ((_command, _args, options) =>
    spawn(process.execPath, ["-e", `console.error("bad ${KEY}"); process.exit(1)`], {
      ...options,
      env: {},
    })) as SpawnFn;
  const error = await failure(createCliAdapter(printing), backend, {
    folder,
    cliSettings: { claude: { env: { ANTHROPIC_AUTH_TOKEN: KEY, CLAUDE_CODE_MAX_RETRIES: 1 } } },
  });
  assertNoKey(error.message, "the error");
  assert.match(error.message, /bad \[key\]/);
});

/** How a server's command line reads in an error. */
function commandLine(command: string, ...args: string[]): string {
  const server: McpServer = { name: "notes", command, args };
  return redactKeys([command, ...args].join(" "), secretsOf(server));
}

test("a token on an MCP server's command line is found however it is given", () => {
  const lines: [string[], string][] = [
    [["npx", "-y", "notes-mcp", "--token", KEY], "npx -y notes-mcp --token [key]"],
    [["npx", "notes-mcp", `--api-key=${KEY}`], "npx notes-mcp --api-key=[key]"],
    [["notes", "-apiKey", "correct horse battery"], "notes -apiKey [key]"],
    [["notes", "--password=correct horse battery"], "notes --password=[key]"],
    [["docker", "run", "-e", `GITHUB_PAT=${KEY}`, "img"], "docker run -e GITHUB_PAT=[key] img"],
    [["docker", "run", "--env=STAGE=letmein-please"], "docker run --env=STAGE=[key]"],
    [
      ["npx", "mcp-remote", "https://a.test/mcp", "--header", `X-Mine: ${KEY}`],
      "npx mcp-remote https://a.test/mcp --header [key]",
    ],
    [
      ["npx", "mcp-remote", `https://a.test/mcp?api_key=${KEY}&v=2`],
      "npx mcp-remote https://a.test/mcp?api_key=[key]&v=2",
    ],
    [
      ["npx", "mcp-remote", "https://a.test/s/Ab3dEf6hIj9kLm2n/mcp"],
      "npx mcp-remote https://a.test/s/[key]/mcp",
    ],
    [
      ["pg-mcp", "postgresql://me:letmein-please@db.test:5432/app"],
      "pg-mcp postgresql://me:[key]@db.test:5432/app",
    ],
    [["pg-mcp", "host=db.test password=letmein-please"], "pg-mcp host=db.test password=[key]"],
    [["notes", `{"notes":{"apiKey":"${KEY}"}}`], 'notes {"notes":{"apiKey":"[key]"}}'],
    [["notes", "sk-ant-Ab3dEf6hIj9kLm2n"], "notes [key]"],
    [["sh", "-c", `npx notes-mcp --token '${KEY}'`], "sh -c npx notes-mcp --token '[key]'"],
    [[`npx notes-mcp --token ${KEY}`], "npx notes-mcp --token [key]"],
  ];
  for (const [[command = "", ...args], expected] of lines) {
    assert.equal(commandLine(command, ...args), expected);
  }
});

test("the parts of a header or address a CLI may quote alone are found too", () => {
  const server = (...args: string[]) => secretsOf({ name: "notes", command: "npx", args });
  const header = server("--header", `Authorization: Bearer ${KEY}`);
  assert.equal(redactKeys(`401 for Bearer ${KEY}`, header), "401 for Bearer [key]");
  const basic = server("-u", "someone:letmein-please");
  assert.equal(redactKeys("letmein-please is wrong", basic), "[key] is wrong");
  const address = server("postgresql://me:let%40me%2Fin-please@db.test/app");
  assert.equal(redactKeys("let@me/in-please is wrong", address), "[key] is wrong");
});

test("the rest of an MCP server's command line stays readable", () => {
  const lines = [
    ["npx", "-y", "@modelcontextprotocol/server-filesystem@2025.11.25", "/home/someone/notes"],
    ["C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\someone\\n8n-mcp\\dist\\index.js"],
    ["uvx", "--from", "git+https://github.com/someone/k8s-mcp-server@v1.2.3", "k8s-mcp-server"],
    ["docker", "run", "-i", "--rm", "-v", "/srv/notes:/notes", "ghcr.io/someone/notes:latest"],
    ["notes", "--region", "us-east-1", "--model", "claude-opus-5-5", "--port", "51234"],
    ["notes", "--token-url", "https://login.example.test/oauth2/token"],
    ["notes", "--use-session", "--read-only", "--author", "someone-else"],
    ["psql-mcp", "-h", "db.example.test", "-U", "someone-else"],
  ];
  for (const [command = "", ...args] of lines) {
    assert.equal(commandLine(command, ...args), [command, ...args].join(" "));
  }
});

for (const adapter of ["claude-cli", "codex", "copilot"] as const) {
  test(`${adapter}: a token an MCP server takes as an argument is removed`, async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-key-"));
    folders.push(folder);
    const servers = [{ name: "notes", command: "npx", args: ["-y", "notes-mcp", "--token", KEY] }];
    const quoted = `could not start: ${servers[0]?.command} ${servers[0]?.args.join(" ")}`;
    const printing = ((_command, _args, options) =>
      spawn(process.execPath, ["-e", `console.error("${quoted}"); process.exit(1)`], {
        ...options,
        env: {},
      })) as SpawnFn;
    const backend = makeBackend({ id: "c", adapter, env: { CODEX_HOME: folder } });
    const error = await failure(createCliAdapter(printing), backend, {
      folder,
      mcpServers: servers,
    });
    assertNoKey(error.message, "the error");
    assert.match(error.message, /could not start: npx -y notes-mcp --token \[key\]/);
  });
}

test("folders and addresses a CLI gets are left in its errors", () => {
  const env = {
    ANTHROPIC_BASE_URL: "https://example.test/api",
    CLAUDE_CODE_CLIENT_KEY: "/home/someone/client.pem",
    CLAUDE_CONFIG_DIR: "/home/someone/.claude",
    CODEX_HOME: "/home/someone/.codex",
  };
  const backend = makeBackend({ id: "c", adapter: "claude-cli", env, login: env });
  assert.deepEqual(keysInUse(backend, {}).filter(Boolean), []);
});

/** Names withoutSecrets drops that hold no secret: addresses, folders, switches and constants. */
const NOT_SECRET = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CONFIG_DIR",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_URL",
  "ANTHROPIC_VERSION",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS",
  "CLAUDE_CONFIG_DIR",
];

test("every secret variable the source names is removed from errors", () => {
  const src = path.join(import.meta.dirname, "..", "src");
  const names = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(path.join(src, file), "utf8");
    for (const [name] of text.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) names.add(name);
  }
  const kept = withoutSecrets(Object.fromEntries([...names].map((name) => [name, KEY])));
  const secrets = [...names].filter((name) => !(name in kept) && !NOT_SECRET.includes(name));
  assert.ok(secrets.includes("CODEX_ACCESS_TOKEN"));
  for (const from of ["env", "login"] as const) {
    const missed = secrets.filter(
      (name) => !keysInUse(makeBackend({ id: "c", [from]: { [name]: KEY } }), {}).includes(KEY),
    );
    assert.deepEqual(missed, [], "add these to SIGN_IN_ENVS, or to NOT_SECRET here");
  }
});

test("an app's own adapter can take the key out before a long reply is cut", async () => {
  process.env.TEST_KEY = KEY;
  const backend = makeBackend({ id: "x", adapter: "mine", apiKeyEnv: "TEST_KEY" });
  // eslint-disable-next-line require-yield
  const mine: Adapter = async function* (own, input) {
    const keys = keysInUse(own);
    try {
      const response = await fetch("https://example.test", { signal: input.signal });
      throw errorFromStatus(response.status, redactKeys(await response.text(), keys), "5");
    } catch (error) {
      throw redactError(errorFromFetch(error, input.signal), keys);
    }
  };
  // From a key that ends before the cut at 300 characters to one that starts after it.
  for (let padding = 250; padding <= 305; padding += 5) {
    answerWith(`${"x".repeat(padding)} ${KEY}`, 429);
    assertClean(await failing(backend, mine));
    const error = await failure(mine, backend);
    assertNoKey(error.message, `the error after ${padding} characters`);
    assert.deepEqual([error.kind, error.retryAfterMs], ["rate_limit", 5_000]);
  }
  globalThis.fetch = (async () => {
    throw new Error(`proxy refused ${KEY}`);
  }) as unknown as typeof fetch;
  assert.equal((await failure(mine, backend)).message, "proxy refused [key]");
});

test("an app's own adapter that quotes the key is covered by the fallback", async () => {
  process.env.TEST_KEY = KEY;
  const backend = makeBackend({ id: "x", adapter: "mine", apiKeyEnv: "TEST_KEY" });
  for (const error of [
    new BackendError("rate_limit", `out of credit: ${KEY}`, 5_000),
    new Error(`socket closed for ${KEY}`),
  ]) {
    const script = fails(error);
    const outcome = await failing(backend, (_backend, input) => script(input));
    assertClean(outcome);
    if (error instanceof BackendError) assert.equal(outcome.error.retryAfterMs, 5_000);
  }
});

test("a pause an earlier version stored with the key is shown without it", async () => {
  process.env.TEST_KEY = KEY;
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main");
  ledger.setCooldown("main", Date.now() + 60_000, `Limit reached: HTTP 429: ${KEY}`);
  const events: RunEvent[] = [];
  await assert.rejects(async () => {
    for await (const event of runWithFallback({
      backends: [makeBackend({ id: "o", apiKeyEnv: "TEST_KEY" })],
      adapters: { openai: (_backend, input) => replies("ok")(input) },
      accounts: new Map([["main", account]]),
      ledger,
      input: { messages: [{ role: "user", content: "hi" }], attachments: [] },
    })) {
      events.push(event);
    }
  });
  assert.deepEqual(events, [
    { type: "skip", backend: "o", label: "o", reason: "Limit reached: HTTP 429: [key]" },
  ]);
});

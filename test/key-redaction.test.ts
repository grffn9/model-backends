import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, mock, test } from "node:test";
import { format } from "node:util";
import { describeTool } from "../src/adapters/agent-stream.ts";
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
  mcpSecrets,
  redactError,
  redactKeys,
} from "../src/index.ts";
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
  "ANTHROPIC_LOG",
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

for (const { name, backend, adapter, stream, garbled } of PROVIDERS) {
  test(`${name}: a refusal that quotes the key is thrown, sent and stored without it`, async () => {
    process.env.TEST_KEY = KEY;
    for (const [status, kind] of Object.entries(KINDS)) {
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

/** Made-up tokens and passwords as they come: with and without digits, and with signs in them. */
const TOKEN = "Ab3dEf6hIj9kLm2nOp5q";
const BASE64 = "q8/Zt+Vb2mNcXk/RwLpQ==";
const WORDS = "correct-horse-battery";
const SIGNS = "Summer2026!";

const secretsOf = (command: string, ...args: string[]) =>
  mcpSecrets({ name: "notes", command, args });

/** The password in a JSON text, as that text writes it. */
const quoted = (json: string) => /dbPassword\\*":\\*"(.*?)\\*"/.exec(json)?.[1] ?? "";

/** How a server's command line reads in an error. */
const commandLine = (command: string, ...args: string[]) =>
  redactKeys([command, ...args].join(" "), secretsOf(command, ...args));

test("a token on an MCP server's command line is found however it is given", () => {
  for (const secret of [KEY, TOKEN, BASE64, WORDS, SIGNS, "two words here"]) {
    const line = (...args: string[]) => commandLine("npx", "notes-mcp", ...args);
    const shown = (text: string) => `npx notes-mcp ${text}`;
    for (const flag of ["--token", "--api-key", "-apiKey", "--pass", "--authorization", "-p"]) {
      assert.equal(line(flag, secret), shown(`${flag} [key]`));
    }
    assert.equal(line(`--password=${secret}`), shown("--password=[key]"));
    assert.equal(line("-e", `NOTES_PAT=${secret}`), shown("-e NOTES_PAT=[key]"));
    assert.equal(line(`--env=NOTES_PAT=${secret}`), shown("--env=NOTES_PAT=[key]"));
    assert.equal(line("--header", `X-Mine: ${secret}`), shown("--header X-Mine: [key]"));
    assert.equal(line("-u", `someone:${secret}`), shown("-u someone:[key]"));
    assert.equal(line("-u", `me@a.test:${secret}`), shown("-u me@a.test:[key]"));
    for (const name of ["Authorization", "X-Api-Key"]) {
      assert.equal(line("--header", `${name}:Bearer ${secret}`), shown(`--header ${name}:[key]`));
      assert.equal(line("--headers", name, `Bearer ${secret}`), shown(`--headers ${name} [key]`));
    }
    const config = JSON.stringify({ notes: { dbPassword: secret } });
    for (const form of [config, JSON.stringify(config)]) {
      assert.equal(
        line("--config", form),
        shown(`--config ${form.replace(quoted(form), "[key]")}`),
      );
      assert.equal(
        redactKeys(`no entry for ${secret}`, secretsOf("npx", form)),
        "no entry for [key]",
      );
    }
  }
});

test("a token in an address an MCP server takes is found, and the address stays readable", () => {
  const lines = [
    [`https://a.test/mcp?api_key=${KEY}&v=2`, "https://a.test/mcp?api_key=[key]&v=2"],
    [`https://a.test/mcp?code=${BASE64}`, "https://a.test/mcp?code=[key]"],
    [`https://a.test/s/${TOKEN}/mcp`, "https://a.test/s/[key]/mcp"],
    [`https://a.test/s/${encodeURIComponent(BASE64)}/mcp`, "https://a.test/s/[key]/mcp"],
    [`https://${TOKEN}@a.test/mcp`, "https://[key]@a.test/mcp"],
    [`postgresql://me:${WORDS}@db.test:5432/app`, "postgresql://me:[key]@db.test:5432/app"],
    [`me:${SIGNS}@tcp(db.test:3306)/app`, "me:[key]@tcp(db.test:3306)/app"],
    [`me:${WORDS}@127.0.0.1:3306/app`, "me:[key]@127.0.0.1:3306/app"],
    [`me/${SIGNS}@db.test:1521/XE`, "me/[key]@db.test:1521/XE"],
    [`me/${SIGNS}@//db.test:1521/XE`, "me/[key]@//db.test:1521/XE"],
    [`jdbc:oracle:thin:me/${SIGNS}@db.test:1521:XE`, "jdbc:oracle:thin:me/[key]@db.test:1521:XE"],
    // Not written as %2F and the like, so no program can read the address, and some quote it.
    [`postgresql://me:${BASE64}@db.test:5432/app`, "postgresql://me:[key]@db.test:5432/app"],
    ["postgresql://me:20262027#Summer@db.test/app", "postgresql://me:[key]@db.test/app"],
    ["https://a.test/s/uCIhxryDx7_wwe-l_HfqGt/mcp", "https://a.test/s/[key]/mcp"],
  ];
  for (const [address = "", expected] of lines) {
    assert.equal(commandLine("notes", address), `notes ${expected}`);
    assert.equal(commandLine("notes", "--dsn", address), `notes --dsn ${expected}`);
    assert.equal(commandLine("notes", `--dsn=${address}`), `notes --dsn=${expected}`);
  }
  const parts = secretsOf("notes", `host=db.test password=${WORDS}`);
  assert.equal(redactKeys(`${WORDS} is wrong`, parts), "[key] is wrong");
});

test("a token in a whole command given as one argument is found", () => {
  for (const secret of [KEY, TOKEN, WORDS, SIGNS, "two words here"]) {
    const commands = [
      [`npx notes-mcp --token '${secret}'`, "npx notes-mcp --token '[key]'"],
      [`NOTES_PASSWORD='${secret}' npx notes-mcp`, "NOTES_PASSWORD='[key]' npx notes-mcp"],
      [
        `npx mcp-remote https://a.test/mcp --header 'Authorization: Bearer ${secret}'`,
        "npx mcp-remote https://a.test/mcp --header 'Authorization: [key]'",
      ],
    ];
    for (const [command = "", expected] of commands) {
      assert.equal(commandLine("sh", "-c", command), `sh -c ${expected}`);
      assert.equal(commandLine("wsl", "bash", "-lc", command), `wsl bash -lc ${expected}`);
      assert.equal(commandLine(command), expected);
    }
    const [npx = ""] = commands[0] ?? [];
    assert.equal(commandLine("gateway", "--stdio", npx), `gateway --stdio ${commands[0]?.[1]}`);
  }
});

test("an argument after a flag that already has its value is not taken for it", () => {
  const given = [`--api-key=${TOKEN}`, "--tools=everything", "serve-mcp-here"];
  assert.equal(
    commandLine("npx", ...given),
    "npx --api-key=[key] --tools=everything serve-mcp-here",
  );
});

test("the part of a secret a CLI may quote alone is found too", () => {
  const refused = (secret: string, server: Partial<McpServer>) =>
    redactKeys(`401 for ${secret}`, mcpSecrets({ name: "n", command: "npx", args: [], ...server }));
  const address = "postgresql://me:let%40me%2Fin-please@db.test/app";
  assert.equal(refused("let@me/in-please", { args: [address] }), "401 for [key]");
  for (const secret of [KEY, TOKEN, BASE64, WORDS, SIGNS]) {
    assert.equal(refused(secret, { args: ["-H", `X-Mine: Bearer ${secret}`] }), "401 for [key]");
    const envs: Record<string, string>[] = [
      { NOTES_PAT: secret },
      ...(secret === WORDS ? [] : [{ WHATEVER: secret }, { WHATEVER: `Bearer ${secret}` }]),
      { AUTH_HEADER: `Bearer ${secret}` },
      { HTTP_BASIC_AUTH: `someone:${secret}` },
      { MCP_HEADERS: JSON.stringify({ Authorization: `Bearer ${secret}` }) },
      { DATABASE_URI: `me:${secret}@tcp(db.test:3306)/app` },
    ];
    for (const env of envs) {
      assert.equal(refused(secret, { env }), "401 for [key]", JSON.stringify(env));
    }
  }
});

test("the rest of an MCP server's command line stays readable", () => {
  const lines = [
    ["npx", "-y", "@modelcontextprotocol/server-filesystem@2025.11.25", "/home/someone/My Notes"],
    ["C:\\Program Files\\nodejs\\node.exe", "C:\\dev\\web3dashboard\\@someone\\n8n-mcp\\index.js"],
    ["uvx", "--from", "git+https://github.com/someone/k8s-mcp-server@v1.2.3", "k8s-mcp-server"],
    ["docker", "run", "-i", "--rm", "-v", "/srv/notes:/notes", "ghcr.io/someone/notes:latest"],
    ["docker", "run", "-p", "127.0.0.1:8080:8080", "-u", "1000:1000", "node:20-alpine@sha256:abc"],
    ["docker", "run", "-e", "REDIS_SSL_CERT_REQS=required", "-e", "NOTES_API_KEY", "mcp/redis"],
    ["python", "-u", "C:\\dev\\tools\\notes_server.py"],
    ["python3", "-u", "notes_server.py", "--log-level", "information"],
    ["npx", "-y", "-p", "@someone/notes-mcp", "notes-mcp"],
    ["npx", "-y", "-p", "typescript", "notes-mcp"],
    ["notes", "-H", "127.0.0.1", "-p", "3000", "--header", "Accept: application/json, text/plain"],
    ["notes", "--region", "us-east-1", "--model", "claude-opus-5-5", "--port", "51234"],
    [
      "notes",
      "--token-url",
      "https://login.example.test/oauth2/token",
      "--auth-type",
      "interactive",
    ],
    ["notes", "--credentials", "/home/someone/service-account.json", "--api-key-env", "NOTES_KEY"],
    ["notes", "--use-session", "--read-only", "--author", "someone-else", "--include", "src/**"],
    ["psql-mcp", "-h", "db.example.test", "-U", "someone-else"],
    ["npx", "-y", "@someone/mcp", "--no-auth", "--transport=stdio", "--passthrough", "everything"],
    ["uv", "run", "-p", "python3.12", "--with", "mcp[cli]>=1.2", "mcp", "run", "server.py"],
    ["docker", "compose", "-p", "web-shop", "run", "notes-server"],
    ["cmd", "/c", "docker", "compose", "-f", "compose.yaml", "-p", "web-shop", "run", "notes"],
    ["docker", "compose", "--env-file", ".env", "--profile", "mcp", "-p", "web-shop", "up"],
    ["docker", "run", "-e", "NOTES_TOKEN", "-p", "127.0.0.1:8080:8080/tcp", "mcp/notes"],
    [
      "notes",
      "--api-key",
      "${env:NOTES_TOKEN}",
      "-H",
      "Authorization: Bearer ${input:notes-token}",
    ],
    ["notes", "-u", "http://localhost:3000", "--header", "X-Where: http://localhost:3000"],
    ["sh", "-c", "sonar-mcp --project-key web-shop-platform --no-token --transport stdio"],
    ["cmd", "/c", "npx", "-y", "-p", "typescript@5.9.2", "-p", "ts-node-dev", "notes-mcp"],
    ["sh", "-c", "docker run -i --rm -e NOTES_TOKEN ghcr.io/someone/notes-server"],
    ["sh", "-c", "notes-mcp postgresql://me:${DB_PASSWORD}@db.test/app"],
    ["notes", "--header", "x-goog-user-project: acme-web-shop", "--project-key", "web-shop-here"],
    ["notes", "C:/dev/adventofcode2025", "--repository", "C:\\dev\\personalwebsite2"],
    ["uvx", "--from", "git+https://github.com/Someone/mcp-3D-printer-server", "printer-server"],
    ["notes", "mongodb://db.test/app?authSource=webshop_production&authMechanism=SCRAM-SHA-256"],
    ["C:\\Program Files (x86)\\nodejs\\node.exe", "server.js", "--oauth2Proxy", "enabled-here"],
    ["docker", "run", "--mount", "type=bind,src=/Users/someone/Desktop,dst=/projects/Desktop"],
    ["npx", "mcp-remote", "https://a.test/mcp", "--header", "Authorization: Bearer ${NOTES_TOKEN}"],
    ["psql-mcp", "postgresql://postgres:postgres@localhost:5432/app"],
  ];
  for (const [command = "", ...args] of lines) {
    assert.equal(commandLine(command, ...args), [command, ...args].join(" "));
  }
  const env = {
    AUTH_USERNAME: "web-shop-bot",
    AZURE_DEVOPS_DEFAULT_PROJECT: "WebShopPlatform",
    EMBEDDING_MODEL: "sentence-transformers/all-MiniLM-L6-v2",
    GITHUB_REPO: "octo9/nextjs14dashboard",
    GITHUB_REPOSITORY: "acme2/web-shop",
    KEYCLOAK_REALM: "production",
    NOTES_AUTH_FLOW: "service_principal",
    NOTES_KEY_FILE: "C:\\keys\\notes.pem",
    NOTES_TITLE: "My Notes 2026",
    NOTES_TOKEN: "${NOTES_TOKEN}",
    NOTES_URL: "https://a.test/mcp?q=me@a.test",
    OLLAMA_MODEL: "llama3.2:latest",
    POSTGRES_PASSWORD: "postgres",
    SONARQUBE_PROJECT_KEY: "web-shop-platform",
    TOOL_DESCRIPTION: "Search the design token documentation and API key management notes",
    TZ: "America/New_York",
  };
  assert.deepEqual(mcpSecrets({ name: "notes", command: "notes", args: [], env }), []);
});

test("a secret whose name says so is found whatever it looks like", () => {
  for (const secret of ["SUMMER_2026", "/Winter2026!", "~/letmein", "letmeinplease", "20262027"]) {
    const env = { DB_PASSWORD: secret };
    const found = mcpSecrets({ name: "notes", command: "notes", args: [], env });
    assert.ok(found.includes(secret), secret);
    assert.equal(commandLine("notes", "--db-password", secret), "notes --db-password [key]");
    assert.equal(commandLine("notes", `--dbPassword=${secret}`), "notes --dbPassword=[key]");
  }
});

test("a password with signs in it is found whole in a connection string", () => {
  for (const password of ["dev&prod2026", "Kx9vL2mQ4z&tRwPq7Lm", "Qwerty,2026", "a,b&c,d&e,f"]) {
    for (const [before, after] of [
      ["Server=db.test;User ID=me;Password=", ";Encrypt=True"],
      ["host=db.test user=me password=", " dbname=app"],
      ["-Dnotes.datasource.password=", ""],
    ]) {
      const given = `${before}${password}${after}`;
      assert.equal(commandLine("notes", given), `notes ${before}[key]${after}`);
      const found = mcpSecrets({ name: "n", command: "n", args: [], env: { NOTES_DB: given } });
      assert.equal(redactKeys(`${password} is wrong`, found), "[key] is wrong");
    }
  }
  const query = "https://a.test/mcp?token=letmeinplease&team=web-shop,notes";
  assert.equal(commandLine("notes", query), `notes ${query.replace("letmeinplease", "[key]")}`);
});

test("-p is a password, except where a program that starts others takes it", () => {
  const password = "Welcome@123";
  for (const command of [
    ["jbang", "jdbc@quarkiverse/servers", "jdbc:postgresql://localhost/app", "-u", "me"],
    ["npx", "-y", "notes-mcp"],
    ["docker", "run", "-i", "mcp/notes"],
    ["docker", "compose", "run", "notes"],
    ["uv", "--directory", "C:/dev/notes-mcp", "run", "server.py"],
    ["cmd", "/c", "uv", "run", "main.py"],
    ["npx", "C:/dev/notes-mcp/index.js"],
  ]) {
    assert.equal(
      commandLine(command[0] ?? "", ...command.slice(1), "-p", password),
      `${command.join(" ")} -p [key]`,
    );
  }
});

test("a token or password with = in it is not taken for a name and its value", () => {
  // As Atlassian's are: a checksum follows the =, which alone gives nothing away.
  const token = "ATATT3xFfGF0MGMVQS0oXcn0hNq2Lx9Wv7Rt3Yb6Nc1Pd5=7B31C0DE";
  const [secret = ""] = token.split("=");
  for (const before of [[], ["-t"], ["-p"], ["-k"], ["--token"], ["me@acme.test"]]) {
    assert.ok(!commandLine("jira-mcp", ...before, token).includes(secret), before.join(" "));
  }
  for (const password of ["Summer=2026x", "Kx9vL2mQ4z=RwPq7Lm"]) {
    assert.equal(commandLine("notes", "-p", password), "notes -p [key]");
  }
});

test("a JSON text that quotes a key after a line break still parses once cleaned", () => {
  const second = "sk-z9Y8x7W6v5U4t3S2r1Q0";
  const env = { NOTES_LIST: `sk-a1B2c3D4e5F6g7H8i9J0\\n${second}` };
  const found = mcpSecrets({ name: "notes", command: "notes", args: [], env });
  const cleaned = redactKeys(JSON.stringify({ text: `It holds:\n${second}` }), found);
  assert.deepEqual(JSON.parse(cleaned), { text: "It holds:\n[key]" });
});

test("a private key is found when its lines are quoted as real ones", () => {
  const lines = ["-----BEGIN PRIVATE KEY-----", BASE64, WORDS, "-----END PRIVATE KEY-----"];
  for (const value of [
    lines.join("\\n"),
    lines.join("\\r\\n"),
    JSON.stringify({ private_key: lines.join("\n") }),
  ]) {
    const env = { NOTES_PRIVATE_KEY: value };
    const found = mcpSecrets({ name: "notes", command: "notes", args: [], env });
    const shown = redactKeys(lines.join("\n"), found);
    assert.ok(!shown.includes(BASE64) && !shown.includes(WORDS), shown);
  }
});

test("a server from a config file that left something out is taken as it is", () => {
  const server = { name: "notes", command: "notes", args: undefined, env: { NOTES_PIN: 12345678 } };
  assert.deepEqual(mcpSecrets(server as unknown as McpServer), []);
  const numbered = { name: "notes", command: "notes", args: ["--token", 12345678] };
  assert.deepEqual(mcpSecrets(numbered as unknown as McpServer), ["12345678"]);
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
  "ANTHROPIC_LOG",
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

test("a variable whose name says it is a secret is found however it is written", () => {
  for (const name of [
    "GITHUB_PAT",
    "PGPASSWORD",
    "SMTP_PASS",
    "MYSQL_PWD",
    "OPENAI_APIKEY",
    "TOKEN",
    "OPENAI_API_KEY_2",
    "GEMINI_API_KEY3",
  ]) {
    const backend = makeBackend({ id: "c", env: { [name]: KEY } });
    assert.ok(keysInUse(backend, {}).includes(KEY), name);
  }
  const env = {
    PWD: "/home/someone/project",
    OLDPWD: "/home/someone/another",
    GIT_ASKPASS: "/usr/bin/ask-for-it",
    PATH: "/usr/local/bin:/usr/bin",
    AWS_ACCESS_KEY_ID: "made-up-identifier",
    CLAUDE_CODE_CLIENT_KEY: "/home/someone/client.pem",
    MONKEY: "a-kind-of-animal",
  };
  assert.deepEqual(keysInUse(makeBackend({ id: "c", env }), {}).filter(Boolean), []);
});

test("a password in an address is found in any variable, and the address stays readable", () => {
  const clean = (value: string, text = value) =>
    redactKeys(text, keysInUse(makeBackend({ id: "c", env: { WHATEVER: value } }), {}));
  assert.equal(clean(`postgres://me:${WORDS}@db.test/app`), "postgres://me:[key]@db.test/app");
  assert.equal(clean(`http://me:${WORDS}@proxy.test:8080`, `407 for ${WORDS}`), "407 for [key]");
  assert.equal(clean(`https://${TOKEN}@github.com/a/b`), "https://[key]@github.com/a/b");
  for (const plain of [
    "https://example.test/api/v1",
    "postgresql://postgres:postgres@localhost:5432/app",
    "http://localhost:8080,https://someone.example.test",
  ]) {
    assert.equal(clean(plain), plain);
  }
});

test("each value in ANTHROPIC_CUSTOM_HEADERS is found, from the backend and the host", () => {
  const headers = `X-Gateway-Auth: Bearer ${KEY}\nanthropic-beta: some-feature-2026\nX-Mine: ${WORDS}`;
  const env = { ANTHROPIC_CUSTOM_HEADERS: headers };
  for (const keys of [
    keysInUse(makeBackend({ id: "c", env }), {}),
    keysInUse(makeBackend({ id: "c" }), env),
  ]) {
    assert.equal(
      redactKeys(`${KEY} and ${WORDS} with some-feature-2026`, keys),
      "[key] and [key] with some-feature-2026",
    );
  }
});

test("a key with a colour code inside it is removed from a CLI's error", async () => {
  const split = `${KEY.slice(0, 20)}\\x1b[31m${KEY.slice(20)}`;
  const printing = ((_command, _args, options) =>
    spawn(
      process.execPath,
      ["-e", `console.error("429 rate limit for ${split}"); process.exit(1)`],
      options,
    )) as SpawnFn;
  const backend = makeBackend({ id: "c", adapter: "claude-cli", env: { NOTES_TOKEN: KEY } });
  // The adapter's own error, before runWithFallback looks for keys again.
  const error = await failure(createCliAdapter(printing), backend);
  assertNoKey(error.message, "the error");
  assert.match(error.message, /429 rate limit for \[key\]/);
});

test("a key in use is left out of an agent's steps, also where a step is cut short", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-key-"));
  folders.push(folder);
  const lines = [100, 130, 150].flatMap((padding) => [
    { type: "text", text: `${"x".repeat(padding + 40)} ${KEY}` },
    { type: "tool_use", name: "Bash", input: { command: `${"x".repeat(padding)} ${KEY}` } },
  ]);
  const output = [
    ...lines.map((block) => ({ type: "assistant", message: { content: [block] } })),
    { type: "result", subtype: "success", result: "Done" },
  ];
  const printing = ((_command, _args, options) =>
    spawn(
      process.execPath,
      ["-e", `for (const line of ${JSON.stringify(output)}) console.log(JSON.stringify(line))`],
      options,
    )) as SpawnFn;
  const backend = makeBackend({ id: "c", adapter: "claude-cli", env: { NOTES_TOKEN: KEY } });
  const events = [];
  for await (const event of createCliAdapter(printing)(backend, {
    messages: [{ role: "user", content: "hi" }],
    attachments: [],
    signal: new AbortController().signal,
    folder,
  })) {
    events.push(event);
  }
  assert.equal(events.filter((event) => event.type === "step").length, 6);
  assertNoKey(JSON.stringify(events), "a step");
});

test("a secret typed into a command is left out of the step, and the rest stays readable", () => {
  const ran = (command: string) => describeTool("Bash", { command });
  for (const [command = "", shown] of [
    [`export OPENAI_API_KEY=${KEY} && npm test`, "export OPENAI_API_KEY=[key] && npm test"],
    [`$env:NOTES_PAT="${WORDS}"; npm test`, '$env:NOTES_PAT="[key]"; npm test'],
    [`notes --token ${WORDS} --all`, "notes --token [key] --all"],
    ["notes --password letmeinplease", "notes --password [key]"],
    [`curl -H "Authorization: Bearer ${KEY}" a.test`, 'curl -H "Authorization: [key]" a.test'],
    [`curl -u me:${WORDS} https://a.test`, "curl -u me:[key] https://a.test"],
    [`git clone https://me:${WORDS}@a.test/b`, "git clone https://me:[key]@a.test/b"],
    ["echo sk-ant-api03-made-up-made-up-made-up | notes", "echo [key] | notes"],
  ]) {
    assert.equal(ran(command), `Ran \`${shown}\``);
  }
  // Cut short only once the key is gone.
  for (const padding of [100, 130, 150]) {
    assertNoKey(ran(`${"x".repeat(padding)}; TOKEN=${KEY} notes`), "the step");
  }
  assert.equal(
    describeTool("WebFetch", { url: `https://a.test/?api_key=${KEY}` }),
    "Fetched https://a.test/?api_key=[key]",
  );
  for (const command of [
    "mkdir -p src/components/buttons",
    "git show 7261d2d044db3da67f24efe04412e772ba826fe2",
    "git push -u origin claude/redaction-leftovers",
    'git commit -m "Fix token: handling of old ones"',
    'curl -H "Authorization: Bearer $NOTES_TOKEN" https://a.test',
    'NOTES_TOKEN="$(cat token.txt)" npm test',
    "docker run -u 1000:1000 -p 127.0.0.1:8080:8080 notes",
    "pip install sk-learn-contrib-something-long",
  ]) {
    assert.equal(ran(command), `Ran \`${command}\``);
  }
});

test("the Claude SDK's debug log holds no key, also in a reply it logs as an object", async () => {
  process.env.TEST_KEY = KEY;
  process.env.ANTHROPIC_LOG = "debug";
  let log = "";
  for (const level of ["error", "warn", "info", "debug", "log"] as const) {
    mock.method(console, level, (...args: unknown[]) => void (log += `${format(...args)}\n`));
  }
  const backend = makeBackend({
    id: "a",
    adapter: "anthropic",
    model: "claude-haiku-5-5",
    apiKeyEnv: "TEST_KEY",
  });
  // Long enough that the console would cut it in the middle of a key.
  for (const padding of [0, 9_970]) {
    globalThis.fetch = (async () =>
      new Response(refusal(`${"x".repeat(padding)}${suspended(KEY)}`), {
        status: 403,
        headers: { "content-type": "application/json", "x-quoted": KEY },
      })) as unknown as typeof fetch;
    await failure(anthropicAdapter, backend);
  }
  assert.match(log, /response error/);
  assert.match(log, /\[key\]/);
  assertNoKey(log, "the console");
});

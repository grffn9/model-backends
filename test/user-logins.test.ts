import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { childEnv } from "../src/adapters/cli.ts";
import { openaiAdapter } from "../src/adapters/openai.ts";
import { checkBackend } from "../src/availability.ts";
import { claudeCredential } from "../src/claude-auth.ts";
import { parseConnections } from "../src/config.ts";
import { forUser, openRouterClaudeEnv } from "../src/user-logins.ts";
import { antFolder, makeBackend, removeAntFolders } from "./helpers.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  removeAntFolders();
});

const CONFIG = `
accounts:
  claude: { label: Claude plan, kind: subscription, liveUsage: { source: claude } }
  copilot: { label: Copilot, kind: subscription, liveUsage: { source: copilot } }
  codex: { label: Codex, kind: subscription }
  antigravity: { label: Antigravity, kind: subscription }
  claude-api: { label: Claude API, kind: api }
  openrouter: { label: OpenRouter, kind: api, limits: [{ window: month, usd: 20 }] }
backends:
  - id: claude-code
    account: claude
    adapter: claude-cli
    model: claude-opus-5-5
    requiresEnv: [CLAUDE_PRO_CONFIG_DIR]
    env: { CLAUDE_CONFIG_DIR: "\${CLAUDE_PRO_CONFIG_DIR}", KEEP_ME: "1" }
  - { id: copilot, account: copilot, adapter: copilot, model: gpt-6-luna }
  - { id: codex, account: codex, adapter: codex, model: gpt-6-luna }
  - { id: agy, account: antigravity, adapter: agy, model: gemini-3.8-flash }
  - id: claude-api
    account: claude-api
    adapter: anthropic
    apiKeyEnv: ANTHROPIC_API_KEY
    model: claude-sonnet-5-5
  - id: openrouter-sonnet
    account: openrouter
    adapter: openai
    baseUrl: https://openrouter.ai/api/v1
    apiKeyEnv: OPENROUTER_API_KEY
    model: anthropic/claude-sonnet-5.5
  - id: openrouter-claude-code
    account: openrouter
    adapter: claude-cli
    baseUrl: https://openrouter.ai/api
    apiKeyEnv: OPENROUTER_API_KEY
    model: anthropic/claude-sonnet-5.5
`;

const HOST = {
  PATH: "/usr/bin",
  ANTHROPIC_API_KEY: "sk-ant-host",
  OPENROUTER_API_KEY: "sk-or-host",
  CLAUDE_CODE_OAUTH_TOKEN: "host-oauth",
  ANTHROPIC_AUTH_TOKEN: "host-auth",
  CLAUDE_PRO_CONFIG_DIR: "/home/host/.claude-pro",
  GH_TOKEN: "gho_host",
  GITHUB_TOKEN: "ghs_host",
  COPILOT_GITHUB_TOKEN: "gho_host_copilot",
};

const connections = () => parseConnections(CONFIG, HOST);
const ids = (backends: { id: string }[]) => backends.map((backend) => backend.id);

test("with nothing connected, a person gets no backend, not the host's", () => {
  const own = forUser(connections(), {});
  assert.deepEqual(own.backends, []);
  assert.equal(own.accounts.size, 0);
});

test("each connection opens only its own backends", () => {
  const base = connections();
  assert.deepEqual(ids(forUser(base, { claudeConfigDir: "/data/ann/claude" }).backends), [
    "claude-code",
  ]);
  assert.deepEqual(ids(forUser(base, { copilotToken: "ghu_ann" }).backends), ["copilot"]);
  assert.deepEqual(ids(forUser(base, { keys: { OPENROUTER_API_KEY: "sk-or-ann" } }).backends), [
    "openrouter-sonnet",
    "openrouter-claude-code",
  ]);
  const everything = forUser(base, {
    claudeConfigDir: "/data/ann/claude",
    copilotToken: "ghu_ann",
    keys: { ANTHROPIC_API_KEY: "sk-ant-ann", OPENROUTER_API_KEY: "sk-or-ann" },
  });
  assert.ok(!ids(everything.backends).includes("codex"), "Codex plans can't be shared");
  assert.ok(!ids(everything.backends).includes("agy"), "Antigravity plans can't be shared");
  assert.deepEqual(
    [...everything.accounts.keys()],
    ["claude", "copilot", "claude-api", "openrouter"],
  );
});

test("accounts drop live usage, which would read the host's numbers, but keep caps", () => {
  const own = forUser(connections(), {
    claudeConfigDir: "/data/ann/claude",
    keys: { OPENROUTER_API_KEY: "sk-or-ann" },
  });
  assert.equal(own.accounts.get("claude")?.liveUsage, undefined);
  assert.deepEqual(own.accounts.get("openrouter")?.limits, [{ window: "month", usd: 20 }]);
  assert.ok(connections().accounts.get("claude")?.liveUsage, "the shared config is unchanged");
});

test("a Claude plan runs on the person's folder with no host sign-in", () => {
  const [backend] = forUser(connections(), { claudeConfigDir: "/data/ann/claude" }).backends;
  assert.ok(backend);
  const env = childEnv(backend, HOST);
  assert.equal(env.CLAUDE_CONFIG_DIR, "/data/ann/claude");
  assert.equal(env.KEEP_ME, "1");
  for (const name of [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "COPILOT_GITHUB_TOKEN",
  ]) {
    assert.equal(env[name], undefined, `${name} must not reach the person's Claude Code`);
  }
  assert.deepEqual(
    checkBackend(backend, HOST, () => true),
    { available: true },
  );
  assert.deepEqual(
    checkBackend(backend, {}, () => true),
    { available: true },
  );
});

test("a Copilot plan runs on the person's token, never the host's GitHub tokens", () => {
  const [backend] = forUser(connections(), { copilotToken: " ghu_ann " }).backends;
  assert.ok(backend);
  const env = childEnv(backend, HOST);
  assert.equal(env.COPILOT_GITHUB_TOKEN, "ghu_ann");
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  // Without a person's login, copilot keeps the host's own sign-in, as before.
  const host = connections().backends.find((b) => b.id === "copilot");
  assert.equal(childEnv(host!, HOST).GH_TOKEN, "gho_host");
});

test("API backends run on the person's key, never the host's or the ant sign-in", async () => {
  const own = forUser(connections(), {
    keys: { ANTHROPIC_API_KEY: "sk-ant-ann", OPENROUTER_API_KEY: "sk-or-ann" },
  });
  const claudeApi = own.backends.find((b) => b.id === "claude-api")!;
  assert.deepEqual(claudeCredential(claudeApi, HOST), { type: "api-key", apiKey: "sk-ant-ann" });
  const unbound = { ...claudeApi, apiKey: "" };
  const env = { ANTHROPIC_CONFIG_DIR: antFolder() };
  assert.equal(claudeCredential(unbound, env).type, "none", "no fallback to the host's ant login");

  const openrouter = own.backends.find((b) => b.id === "openrouter-sonnet")!;
  assert.deepEqual(
    checkBackend(openrouter, {}, () => true),
    { available: true },
  );
  let authorization = "";
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    authorization = new Headers(init.headers).get("authorization") ?? "";
    return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
  }) as typeof fetch;
  const input = {
    messages: [{ role: "user" as const, content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
  };
  for await (const event of openaiAdapter(openrouter, input)) void event;
  assert.equal(authorization, "Bearer sk-or-ann");
});

test("Claude Code through OpenRouter signs in with the OpenRouter key", () => {
  const host = connections().backends.find((b) => b.id === "openrouter-claude-code")!;
  const env = childEnv(host, HOST);
  assert.equal(env.ANTHROPIC_BASE_URL, "https://openrouter.ai/api");
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "sk-or-host");
  assert.equal(env.ANTHROPIC_API_KEY, "", "OpenRouter asks for it explicitly empty");
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);

  const own = forUser(connections(), { keys: { OPENROUTER_API_KEY: "sk-or-ann" } });
  const mine = own.backends.find((b) => b.id === "openrouter-claude-code")!;
  assert.equal(childEnv(mine, HOST).ANTHROPIC_AUTH_TOKEN, "sk-or-ann");
  assert.deepEqual(openRouterClaudeEnv("sk-or-ann"), {
    ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
    ANTHROPIC_AUTH_TOKEN: "sk-or-ann",
    ANTHROPIC_API_KEY: "",
  });
});

test("a backend from a config file can't carry a key or login of its own", () => {
  const parsed = parseConnections(
    `accounts: { a: { kind: api } }
backends:
  - { id: x, account: a, adapter: copilot, model: m, apiKey: sk-x, login: { GH_TOKEN: t } }`,
    {},
  );
  const [backend] = parsed.backends;
  assert.equal(backend?.apiKey, undefined);
  assert.equal(backend?.login, undefined);
  assert.deepEqual(makeBackend({ id: "y" }).login, undefined);
});

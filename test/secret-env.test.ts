import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { childEnv } from "../src/adapters/cli.ts";
import { prepareMcp } from "../src/adapters/cli-mcp.ts";
import { parseConnections } from "../src/config.ts";
import { copilotCliLogin } from "../src/user-logins.ts";
import { addSecretEnv, withoutSecrets } from "../src/secret-env.ts";
import { makeBackend } from "./helpers.ts";

test("withoutSecrets drops API keys, sign-in tokens and account switches", () => {
  const env = withoutSecrets({
    PATH: "/bin",
    HOME: "/home/me",
    ANTHROPIC_API_KEY: "secret",
    ANTHROPIC_BASE_URL: "https://proxy",
    OPENAI_API_KEY: "secret",
    DEEPSEEK_API_KEY: "secret",
    CLAUDECODE: "1",
    CLAUDE_CODE_OAUTH_TOKEN: "secret",
    CLAUDE_CONFIG_DIR: "/other",
    CODEX_ACCESS_TOKEN: "secret",
    GH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
    COPILOT_GITHUB_TOKEN: "secret",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/me" });
});

test("withoutSecrets matches names in any case", () => {
  const env = withoutSecrets({
    Path: "C:\\Windows",
    gemini_api_key: "secret",
    anthropic_auth_token: "secret",
    codex_access_token: "secret",
    gh_token: "secret",
  });
  assert.deepEqual(env, { Path: "C:\\Windows" });
});

test("withoutSecrets can keep GitHub tokens and still drops every other secret", () => {
  const env = withoutSecrets(
    {
      PATH: "/bin",
      GH_TOKEN: "gh",
      github_token: "github",
      COPILOT_GITHUB_TOKEN: "copilot",
      OPENAI_API_KEY: "secret",
      CODEX_ACCESS_TOKEN: "secret",
    },
    { keepGithubTokens: true },
  );
  assert.deepEqual(env, {
    PATH: "/bin",
    GH_TOKEN: "gh",
    github_token: "github",
    COPILOT_GITHUB_TOKEN: "copilot",
  });
});

test("withoutSecrets leaves out unset variables and keeps look-alike names", () => {
  const env = withoutSecrets({
    UNSET: undefined,
    API_KEY_FILE: "/keys",
    GH_TOKEN_FILE: "/token",
    MY_GITHUB_TOKEN_HELPER: "helper",
  });
  assert.deepEqual(env, {
    API_KEY_FILE: "/keys",
    GH_TOKEN_FILE: "/token",
    MY_GITHUB_TOKEN_HELPER: "helper",
  });
});

test("withoutSecrets drops an OAuth app's client secret and refresh tokens", () => {
  const env = withoutSecrets(
    {
      GITHUB_APP_CLIENT_SECRET: "s",
      COPILOT_GITHUB_REFRESH_TOKEN: "ghr_x",
      GITHUB_APP_CLIENT_ID: "Iv1.x",
    },
    { keepGithubTokens: true },
  );
  assert.deepEqual(env, { GITHUB_APP_CLIENT_ID: "Iv1.x" });
});

test("withoutSecrets keeps Copilot's model provider only for a child on the host's sign-in", () => {
  const provider = {
    COPILOT_PROVIDER_BASE_URL: "https://models.example",
    copilot_provider_bearer_token: "secret",
    COPILOT_PROVIDERS_CONFIG: "/providers.json",
  };
  const env = { ...provider, COPILOT_MODEL: "gpt-6-luna", COPILOT_GH_HOST: "ghe.example" };
  assert.deepEqual(withoutSecrets(env), {
    COPILOT_MODEL: "gpt-6-luna",
    COPILOT_GH_HOST: "ghe.example",
  });
  assert.deepEqual(withoutSecrets(env, { keepGithubTokens: true }), env);
});

/** A config whose API backends name their keys in `names`, beside one backend for each CLI. */
function configNaming(...names: string[]) {
  return parseConnections(
    [
      "accounts: { a: { kind: api }, s: {} }",
      "backends:",
      ...names.map(
        (name, index) =>
          `  - { id: api${index}, account: a, adapter: openai, model: m, baseUrl: "https://x.test/v1", apiKeyEnv: ${name} }`,
      ),
      ...["claude-cli", "codex", "copilot", "agy"].map(
        (adapter) => `  - { id: ${adapter}, account: s, adapter: ${adapter}, model: m }`,
      ),
    ].join("\n"),
    {},
  );
}

test("a key under any name leaves every child's environment once a config names it", () => {
  const host = { PATH: "/bin", CUSTOM_HF_TOKEN: "secret", custom_router_key: "secret" };
  assert.deepEqual(withoutSecrets(host), host);
  const { backends } = configNaming("CUSTOM_HF_TOKEN", "CUSTOM_ROUTER_KEY");
  assert.deepEqual(withoutSecrets(host), { PATH: "/bin" });
  const clis = backends.filter((backend) => backend.adapter !== "openai");
  assert.equal(clis.length, 4);
  for (const backend of clis) {
    assert.deepEqual(childEnv(backend, host), { NO_COLOR: "1", PATH: "/bin" }, backend.id);
  }
});

test("a custom key still signs in the backend that names it, but not the MCP servers", () => {
  const host = { CUSTOM_HOST_TOKEN: "made-up-key" };
  configNaming("CUSTOM_HOST_TOKEN");
  const claude = makeBackend({
    id: "c",
    adapter: "claude-cli",
    baseUrl: "https://x.test",
    apiKeyEnv: "CUSTOM_HOST_TOKEN",
  });
  const env = childEnv(claude, host);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, "made-up-key");
  assert.ok(!("CUSTOM_HOST_TOKEN" in env));

  // One whose own config needs the key is given it by name, and its servers still aren't.
  const given = childEnv(makeBackend({ id: "g", adapter: "copilot", env: host }), host);
  assert.equal(given.CUSTOM_HOST_TOKEN, "made-up-key");
  const copilot = makeBackend({ id: "g", adapter: "copilot" });
  const mcp = prepareMcp(copilot, [{ name: "n", command: "notes", args: [] }], given, "/work");
  try {
    const { mcpServers } = JSON.parse(readFileSync(mcp.configFile ?? "", "utf8")) as {
      mcpServers: { n: { env: Record<string, string> } };
    };
    assert.equal(mcpServers.n.env.CUSTOM_HOST_TOKEN, "");
  } finally {
    mcp.remove();
  }
});

test("a CLI keeps the host's sign-in that a config also names as a backend's key", () => {
  const host = { GH_TOKEN: "gh", AWS_BEARER_TOKEN_BEDROCK: "bedrock" };
  const { backends } = configNaming("GH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK");
  const envOf = (id: string) =>
    childEnv(
      backends.find((backend) => backend.id === id)!,
      host,
    );
  assert.deepEqual(envOf("copilot"), { NO_COLOR: "1", GH_TOKEN: "gh" });
  assert.deepEqual(envOf("claude-cli"), { NO_COLOR: "1", AWS_BEARER_TOKEN_BEDROCK: "bedrock" });
  assert.deepEqual(envOf("codex"), { NO_COLOR: "1" });
  assert.deepEqual(envOf("agy"), { NO_COLOR: "1" });
  const person = makeBackend({ id: "p", adapter: "copilot", login: copilotCliLogin("theirs") });
  assert.deepEqual(childEnv(person, host), { NO_COLOR: "1", COPILOT_GITHUB_TOKEN: "theirs" });
});

test("an app can name its own secrets", () => {
  addSecretEnv(["My_App_Pin"]);
  assert.deepEqual(withoutSecrets({ MY_APP_PIN: "1234", MY_APP_PINS: "3" }), { MY_APP_PINS: "3" });
});

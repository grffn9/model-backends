import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConnectError,
  PROVIDER_CATALOG,
  catalogProvider,
  checkKey,
  providerForKey,
  validateKey,
} from "../src/catalog.ts";
import { fakeFetch } from "./helpers.ts";

const KEYS = {
  anthropic: `sk-ant-api03-${"a".repeat(40)}`,
  openrouter: `sk-or-v1-${"b".repeat(40)}`,
  copilot: `github_pat_${"c".repeat(40)}`,
  openai: `sk-proj-${"d".repeat(40)}`,
  gemini: `AIza${"e".repeat(35)}`,
};

test("each key is recognized as its own provider's and no other's", () => {
  for (const [id, key] of Object.entries(KEYS)) {
    assert.equal(providerForKey(key)?.id, id);
    assert.equal(validateKey(id, ` ${key}\n`), key);
  }
  assert.equal(providerForKey(`gho_${"x".repeat(36)}`)?.id, "copilot");
  assert.equal(providerForKey(`ghu_${"x".repeat(36)}`)?.id, "copilot");
  assert.equal(providerForKey("hello"), null);
});

test("a key pasted under the wrong provider says whose it looks like", () => {
  assert.throws(
    () => validateKey("openai", KEYS.anthropic),
    (error: ConnectError) =>
      error.kind === "wrong_key" &&
      error.message.startsWith("That looks like an Anthropic key, not an OpenAI one"),
  );
  assert.throws(() => validateKey("anthropic", KEYS.gemini), /looks like a Google Gemini key/);
});

test("a Claude subscription token is not an Anthropic API key", () => {
  assert.throws(
    () => validateKey("anthropic", `sk-ant-oat01-${"a".repeat(40)}`),
    /subscription sign-in token won't work/,
  );
});

test("a Claude plan takes no pasted key", () => {
  assert.throws(() => validateKey("claude", KEYS.anthropic), /only through its own sign-in/);
  assert.deepEqual(catalogProvider("claude").methods, ["terminal"]);
});

test("an unknown provider is refused", () => {
  assert.throws(() => catalogProvider("codex"), /isn't a provider to connect/);
});

test("no provider offers a plan sign-in its terms don't allow", () => {
  const ids = PROVIDER_CATALOG.map((provider) => provider.id);
  for (const forbidden of ["gemini-cli", "antigravity", "codex", "chatgpt", "grok", "xai"]) {
    assert.ok(!ids.includes(forbidden as never));
  }
  assert.deepEqual(catalogProvider("gemini").methods, ["key"]);
  assert.deepEqual(catalogProvider("openai").methods, ["key"]);
});

test("each key is checked with a request that bills nothing, in its own header", async () => {
  const cases = [
    {
      id: "anthropic",
      url: "https://api.anthropic.com/v1/models?limit=1",
      header: ["x-api-key", KEYS.anthropic],
    },
    {
      id: "openai",
      url: "https://api.openai.com/v1/models",
      header: ["authorization", `Bearer ${KEYS.openai}`],
    },
    {
      id: "gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
      header: ["x-goog-api-key", KEYS.gemini],
    },
    {
      id: "openrouter",
      url: "https://openrouter.ai/api/v1/key",
      header: ["authorization", `Bearer ${KEYS.openrouter}`],
    },
    {
      id: "copilot",
      url: "https://api.github.com/user",
      header: ["authorization", `Bearer ${KEYS.copilot}`],
    },
  ];
  for (const { id, url, header } of cases) {
    const fake = fakeFetch(() => ({ status: 200, json: {} }));
    assert.equal(
      await checkKey(id, KEYS[id as keyof typeof KEYS], { fetch: fake.fetch }),
      "accepted",
    );
    const [request] = fake.requests;
    assert.equal(request?.url, url);
    assert.equal(request?.method, "GET");
    assert.equal(request?.headers[header[0]!], header[1]);
    assert.ok(request?.headers["user-agent"], "GitHub needs a User-Agent");
    if (id === "anthropic") assert.equal(request?.headers["anthropic-version"], "2023-06-01");
  }
});

test("a refused key throws, without the key in the message", async () => {
  const refuse = (status: number) => fakeFetch(() => ({ status, json: {} })).fetch;
  await assert.rejects(
    checkKey("anthropic", KEYS.anthropic, { fetch: refuse(401) }),
    (error: ConnectError) => error.kind === "refused" && !error.message.includes(KEYS.anthropic),
  );
  // Gemini refuses a bad key with 400.
  await assert.rejects(checkKey("gemini", KEYS.gemini, { fetch: refuse(400) }), /refused/);
  await assert.rejects(checkKey("copilot", KEYS.copilot, { fetch: refuse(403) }), /refused/);
});

test("a key that can't be checked is reported unchecked", async () => {
  const busy = fakeFetch(() => ({ status: 529, json: {} })).fetch;
  assert.equal(await checkKey("anthropic", KEYS.anthropic, { fetch: busy }), "unchecked");
  // 400 means a bad request on Anthropic, not a refused key.
  const odd = fakeFetch(() => ({ status: 400, json: {} })).fetch;
  assert.equal(await checkKey("anthropic", KEYS.anthropic, { fetch: odd }), "unchecked");
  const offline = (() => Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
  assert.equal(await checkKey("openai", KEYS.openai, { fetch: offline }), "unchecked");
});

test("a malformed key is never sent", async () => {
  const fake = fakeFetch(() => ({ status: 200, json: {} }));
  await assert.rejects(checkKey("openrouter", "sk-or-short", { fetch: fake.fetch }), /isn't/);
  assert.equal(fake.requests.length, 0);
});

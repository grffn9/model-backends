import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ConfigError, loadConnections, parseConnections } from "../src/config.ts";

const example = path.resolve(import.meta.dirname, "..", "examples", "connections.yaml");

test("the example config parses, with one backend for every built-in adapter", () => {
  const { accounts, backends } = loadConnections(example, {});
  assert.ok(accounts.size >= 5);
  const adapters = new Set(backends.map((backend) => backend.adapter));
  for (const name of ["copilot", "agy", "claude-cli", "codex", "openai", "gemini", "anthropic"]) {
    assert.ok(adapters.has(name), name);
  }
});

test("the example config carries no guessed limit for any subscription", () => {
  const { accounts } = loadConnections(example, {});
  for (const account of accounts.values()) {
    if (account.kind === "subscription") assert.deepEqual(account.limits, [], account.id);
  }
});

test("variables expand, CLIs get their default command and keys become required", () => {
  const source = [
    "accounts: { a: { kind: api }, s: {} }",
    "backends:",
    '  - { id: o, account: a, adapter: openai, model: "${MODEL:-m1}", baseUrl: "https://x.test/v1/", apiKeyEnv: K }',
    '  - { id: c, account: s, adapter: claude-cli, model: m, env: { CLAUDE_CONFIG_DIR: "${DIR}" } }',
  ].join("\n");
  const { backends } = parseConnections(source, { DIR: "/home/me/.claude-2" });
  const [openai, cli] = backends;
  assert.equal(openai?.model, "m1");
  assert.equal(openai?.baseUrl, "https://x.test/v1");
  assert.deepEqual(openai?.requiresEnv, ["K"]);
  assert.equal(cli?.command, "claude");
  assert.equal(cli?.env.CLAUDE_CONFIG_DIR, "/home/me/.claude-2");
});

test("fields the package does not read are kept for the app", () => {
  const { extras, root } = parseConnections(
    [
      "router: { reserve: 0.1 }",
      "accounts: { a: {} }",
      "backends:",
      "  - { id: c, account: a, adapter: copilot, model: m, skills: { code: 8 } }",
    ].join("\n"),
    {},
  );
  assert.deepEqual(extras.get("c"), { skills: { code: 8 } });
  assert.deepEqual(root.router, { reserve: 0.1 });
});

test("an app can register its own adapter names", () => {
  const source = "accounts: { a: {} }\nbackends: [{ id: x, account: a, adapter: mine, model: m }]";
  assert.throws(() => parseConnections(source, {}), ConfigError);
  assert.equal(parseConnections(source, {}, { adapters: ["mine"] }).backends[0]?.adapter, "mine");
});

test("mistakes are reported with where they are", () => {
  const bad = (backends: string) => () =>
    parseConnections(`accounts: { a: { kind: api } }\nbackends: ${backends}`, {});
  assert.throws(bad("[]"), /at least one backend/);
  assert.throws(bad("[{ id: x, account: nope, adapter: openai }]"), /unknown account nope/);
  assert.throws(bad("[{ id: x, account: a, adapter: openai, apiKeyEnv: K }]"), /needs baseUrl/);
  assert.throws(bad("[{ id: x, account: a, adapter: gemini }]"), /needs apiKeyEnv/);
  assert.throws(
    bad("[{ id: x, account: a, adapter: codex, model: m }, { id: x, account: a, adapter: codex }]"),
    /duplicate backend id x/,
  );
  assert.throws(bad('[{ id: x, account: a, adapter: agy, model: "m-{effort}" }]'), /needs efforts/);
  assert.throws(
    () => parseConnections("accounts: { a: { limits: [{ window: month }] } }\nbackends: []", {}),
    /needs requests, tokens or usd/,
  );
});

test("an openai backend may leave out apiKeyEnv only on a loopback address", () => {
  const source = (baseUrl: string, adapter = "openai") =>
    `accounts: { a: { kind: free } }\nbackends: [{ id: x, account: a, adapter: ${adapter}, model: m, baseUrl: "${baseUrl}" }]`;
  for (const url of [
    "http://localhost:11434/v1",
    "http://127.0.0.1:1234/v1",
    "http://[::1]:1/v1",
  ]) {
    const backend = parseConnections(source(url), {}).backends[0];
    assert.equal(backend?.baseUrl, url);
    assert.equal(backend?.apiKeyEnv, undefined);
    assert.deepEqual(backend?.requiresEnv, []);
  }
  for (const url of ["https://api.example.test", "http://192.168.1.20:11434/v1"]) {
    assert.throws(() => parseConnections(source(url), {}), /needs apiKeyEnv/, url);
  }
  assert.throws(
    () => parseConnections(source("http://localhost:11434/v1", "gemini"), {}),
    /needs apiKeyEnv/,
  );
});

test("an account's live usage source is one the package can read", () => {
  const read = (source: string) =>
    parseConnections(
      `accounts: { a: { liveUsage: { source: ${source} } } }\nbackends: [{ id: x, account: a, adapter: agy, model: m }]`,
      {},
    ).accounts.get("a")?.liveUsage;
  for (const source of ["copilot", "claude", "codex", "antigravity"]) {
    assert.deepEqual(read(source), { source });
  }
  assert.throws(
    () => read("openai"),
    /accounts\.a\.liveUsage\.source must be copilot, claude, codex or antigravity/,
  );
});

/** Parses one codex backend with extra fields, given as YAML flow entries. */
const oneBackend = (fields: string, env: Record<string, string> = {}) =>
  parseConnections(
    `accounts: { a: {} }\nbackends: [{ id: x, account: a, adapter: codex, model: m, ${fields} }]`,
    env,
  ).backends[0];

test("a price is a finite number of 0 or more, or left out", () => {
  assert.deepEqual(oneBackend("label: X")?.price, { input: 0, output: 0 });
  assert.deepEqual(oneBackend("price: { input: 0, output: 1.2 }")?.price, {
    input: 0,
    output: 1.2,
  });
  assert.deepEqual(oneBackend('price: { input: "${IN}" }', { IN: "0.3" })?.price, {
    input: 0.3,
    output: 0,
  });
  for (const value of ["abc", "-1", ".nan", ".inf", "", '"${UNSET}"', "true", "[1]"]) {
    for (const field of ["input", "output"]) {
      assert.throws(
        () => oneBackend(`price: { ${field}: ${value} }`),
        {
          name: "ConfigError",
          message: `Invalid config: backend x.price.${field} must be a number of 0 or more`,
        },
        `${field}: ${value}`,
      );
    }
  }
});

test("an empty command means the adapter's default command", () => {
  for (const value of ['"${UNSET}"', "", '" "']) {
    assert.equal(oneBackend(`command: ${value}`)?.command, "codex", value);
  }
  assert.equal(oneBackend("command: my-codex")?.command, "my-codex");
});

test("an empty value isn't read as the text null", () => {
  assert.deepEqual(oneBackend("env: { FOO: , BAR: 1 }")?.env, { FOO: "", BAR: "1" });
  assert.equal(oneBackend("baseUrl: ")?.baseUrl, undefined);
  const { accounts } = parseConnections(
    "accounts: { a: { liveUsage: { source: codex, configDir: } } }\nbackends: [{ id: x, account: a, adapter: codex }]",
    {},
  );
  assert.deepEqual(accounts.get("a")?.liveUsage, { source: "codex" });
});

test("a YAML mistake is a ConfigError with its line and column, without quoting the file", () => {
  assert.throws(
    () => parseConnections("accounts: {}\nkey: private-text: x\n", {}),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.match(error.message, /at line 2, column 6$/);
      assert.doesNotMatch(error.message, /private-text/);
      return true;
    },
  );
  assert.throws(() => parseConnections("accounts: *missing", {}), {
    name: "ConfigError",
    message: /Unresolved alias.*missing/,
  });
});

test("values of the wrong shape or outside their choices are refused", () => {
  const account = (fields: string) => () =>
    parseConnections(
      `accounts: { a: { ${fields} } }\nbackends: [{ id: x, account: a, adapter: codex }]`,
      {},
    );
  const cases: [() => unknown, RegExp][] = [
    [() => parseConnections("[]", {}), /config must be a mapping/],
    [() => parseConnections("accounts: {}\nbackends: {}", {}), /backends must be a list/],
    [account("label: ''"), /accounts\.a\.label must be a non-empty string/],
    [account("kind: trial"), /accounts\.a\.kind must be subscription, api or free/],
    [account("limitScope: team"), /accounts\.a\.limitScope must be account or model/],
    [
      account("limits: [{ window: year, usd: 1 }]"),
      /accounts\.a\.limits\[0\]\.window must be one of/,
    ],
    [
      account("limits: [{ window: day, usd: 0 }]"),
      /accounts\.a\.limits\[0\]\.usd must be a positive number/,
    ],
    [() => oneBackend("efforts: [huge]"), /backend x\.efforts has unknown level huge/],
    [() => oneBackend("extraBody: { a: 1 }"), /backend x\.extraBody only works with HTTP adapters/],
    [
      () => loadConnections(path.join(import.meta.dirname, "no-such-file.yaml"), {}),
      /cannot read .*no-such-file\.yaml/,
    ],
  ];
  for (const [run, message] of cases) assert.throws(run, { name: "ConfigError", message });
});

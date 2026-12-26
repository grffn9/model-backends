import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  listsModel,
  modelLister,
  ModelListError,
  ModelLists,
  parseAgyModels,
  parseAnthropicModels,
  parseGeminiModels,
  parseOpenAiModels,
} from "../src/models.ts";
import type { ListedModel, ModelLister } from "../src/models.ts";
import { makeBackend } from "./helpers.ts";

/** What `agy models` prints for an account that can use Gemini 4 Hydrogen only. */
const AGY_OUTPUT = [
  "Fetching available models...",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "gpt-oss-120b\tGPT-OSS 120B",
  "",
].join("\r\n");

const signal = new AbortController().signal;

test("agy's effort variants collapse into one model with an {effort} slot", () => {
  assert.deepEqual(parseAgyModels(AGY_OUTPUT), [
    {
      id: "gemini-4-hydrogen-{effort}",
      label: "Gemini 4 Hydrogen",
      efforts: ["low", "medium", "high", "xhigh"],
      chat: true,
    },
    { id: "gpt-oss-120b", label: "GPT-OSS 120B", efforts: [], chat: true },
  ]);
});

test("a bracketed name that isn't an effort level stays its own model", () => {
  assert.deepEqual(parseAgyModels("claude-opus-5-5-thinking\tClaude Opus 5.5 (Thinking)\n"), [
    {
      id: "claude-opus-5-5-thinking",
      label: "Claude Opus 5.5 (Thinking)",
      efforts: [],
      chat: true,
    },
  ]);
});

test("OpenAI-compatible lists keep every model and flag the ones that can't chat", () => {
  const models = parseOpenAiModels({
    data: [
      { id: "gpt-6" },
      { id: "text-embedding-3-large" },
      { id: "whisper-1" },
      { id: "gpt-image-2" },
      { id: "mistral-ocr", capabilities: { completion_chat: false } },
      { id: "x/flux", name: "Flux", architecture: { output_modalities: ["image"] } },
      { id: "anthropic/claude-fable-5.2", name: "Anthropic: Claude Fable 5.2" },
      {
        id: "google/gemini-3-pro-image",
        name: "Gemini 3 Pro Image",
        architecture: { output_modalities: ["image", "text"] },
      },
      { id: "pixtral-image-chat", capabilities: { completion_chat: true } },
      {
        id: "chat-off",
        capabilities: { completion_chat: false },
        architecture: { output_modalities: ["text"] },
      },
    ],
  });
  assert.deepEqual(
    models.filter((model) => model.chat).map((model) => model.label),
    ["gpt-6", "Anthropic: Claude Fable 5.2", "Gemini 3 Pro Image", "pixtral-image-chat"],
  );
  assert.equal(models.length, 10);
  assert.throws(() => parseOpenAiModels({ error: "nope" }), ModelListError);
});

test("Gemini models chat when they generate content, image models included", () => {
  const models = parseGeminiModels({
    models: [
      {
        name: "models/gemini-4-neon",
        displayName: "Gemini 4 Neon",
        supportedGenerationMethods: ["generateContent", "countTokens"],
      },
      { name: "models/gemini-3-pro-image", supportedGenerationMethods: ["generateContent"] },
      { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] },
      { name: "models/gemini-3-flash-tts", supportedGenerationMethods: ["generateContent"] },
    ],
  });
  assert.deepEqual(models, [
    { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: [], chat: true },
    { id: "gemini-3-pro-image", label: "gemini-3-pro-image", efforts: [], chat: true },
    { id: "gemini-embedding-2", label: "gemini-embedding-2", efforts: [], chat: false },
    { id: "gemini-3-flash-tts", label: "gemini-3-flash-tts", efforts: [], chat: false },
  ]);
});

test("Anthropic's list keeps its display names", () => {
  assert.deepEqual(
    parseAnthropicModels({ data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }] }),
    [{ id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: [], chat: true }],
  );
});

test("the agy lister runs agy models with the backend's command", async () => {
  const calls: string[][] = [];
  const lister = modelLister("agy", {
    run: async (command, args) => {
      calls.push([command, ...args]);
      return AGY_OUTPUT;
    },
  }) as ModelLister;
  const models = await lister(makeBackend({ id: "a", adapter: "agy", command: "agy" }), signal);
  assert.deepEqual(calls, [["agy", "models"]]);
  assert.equal(models.length, 2);
});

test("agy lists in the backend's own environment, without keys", async () => {
  let seen: Record<string, string> = {};
  const lister = modelLister("agy", {
    env: { PATH: "/bin", GEMINI_API_KEY: "AIza-secret", AGY_HOME: "host" },
    run: async (_command, _args, _signal, env) => {
      seen = env;
      return AGY_OUTPUT;
    },
  }) as ModelLister;
  await lister(
    makeBackend({
      id: "a",
      adapter: "agy",
      env: { AGY_PROFILE: "work" },
      login: { AGY_HOME: "/home/me/.agy-work" },
    }),
    signal,
  );
  assert.equal(seen.PATH, "/bin");
  assert.equal(seen.AGY_PROFILE, "work");
  assert.equal(seen.AGY_HOME, "/home/me/.agy-work");
  assert.equal(seen.GEMINI_API_KEY, undefined);
});

test("an agy failure never quotes a key, also from an app's own run", async () => {
  const lister = modelLister("agy", {
    env: { GITHUB_TOKEN: "host-made-up", AWS_SESSION_TOKEN: "inherited-made-up" },
    run: () =>
      Promise.reject(
        new Error("agy failed: host-made-up inherited-made-up own-made-up login-made-up"),
      ),
  }) as ModelLister;
  const backend = makeBackend({
    id: "a",
    adapter: "agy",
    env: { AGY_TOKEN: "own-made-up" },
    login: { AGY_SECRET: "login-made-up" },
  });
  await assert.rejects(lister(backend, signal), {
    name: "ModelListError",
    message: "agy failed: [key] [key] [key] [key]",
  });
});

test("an agy that lists nothing is an error, not an empty account", async () => {
  const lister = modelLister("agy", { run: async () => "Fetching available models...\n" });
  await assert.rejects(
    (lister as ModelLister)(makeBackend({ id: "a", adapter: "agy" }), signal),
    /listed no models/,
  );
});

test("API listers send the key in a header, never the URL", async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string> });
    const body = url.includes("googleapis")
      ? { models: [] }
      : { data: [{ id: "m", display_name: "M" }] };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const env = { OPENAI_KEY: "sk-test-openai", GEMINI_KEY: "AIza-test", ANTHROPIC_KEY: "sk-ant-x" };
  const deps = { fetch: fetchFn, env };

  await (modelLister("openai", deps) as ModelLister)(
    makeBackend({ id: "o", baseUrl: "https://api.example.com/v1/", apiKeyEnv: "OPENAI_KEY" }),
    signal,
  );
  await (modelLister("gemini", deps) as ModelLister)(
    makeBackend({ id: "g", adapter: "gemini", apiKeyEnv: "GEMINI_KEY" }),
    signal,
  );
  await (modelLister("anthropic", deps) as ModelLister)(
    makeBackend({ id: "c", adapter: "anthropic", apiKeyEnv: "ANTHROPIC_KEY" }),
    signal,
  );

  assert.equal(seen[0]?.url, "https://api.example.com/v1/models");
  assert.equal(seen[0]?.headers.authorization, "Bearer sk-test-openai");
  assert.equal(seen[1]?.headers["x-goog-api-key"], "AIza-test");
  assert.equal(seen[2]?.headers["x-api-key"], "sk-ant-x");
  for (const { url } of seen) assert.ok(!/sk-|AIza/.test(url));
});

test("a refused list is an error that names the status but not the key", async () => {
  const fetchFn = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
  const lister = modelLister("openai", { fetch: fetchFn, env: { K: "sk-secret-123" } });
  await assert.rejects(
    (lister as ModelLister)(
      makeBackend({ id: "o", baseUrl: "https://api.example.com/v1", apiKeyEnv: "K" }),
      signal,
    ),
    (error: Error) => /HTTP 401/.test(error.message) && !error.message.includes("sk-secret"),
  );
});

test("a local server without a key lists its models, with no authorization header", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return Response.json({ data: [{ id: "llama3.2" }] });
  }) as typeof fetch;
  const lister = modelLister("openai", { fetch: fetchFn, env: {} }) as ModelLister;
  const models = await lister(
    makeBackend({ id: "local", baseUrl: "http://localhost:11434/v1", apiKeyEnv: undefined }),
    signal,
  );

  assert.deepEqual(
    models.map(({ id }) => id),
    ["llama3.2"],
  );
  assert.equal(sent[0]?.url, "http://localhost:11434/v1/models");
  assert.equal(new Headers(sent[0]?.init.headers).has("authorization"), false);
});

test("a local server that names a key and a remote host both need one to list models", async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls += 1;
    return Response.json({ data: [] });
  }) as unknown as typeof fetch;
  const lister = modelLister("openai", { fetch: fetchFn, env: {} }) as ModelLister;

  await assert.rejects(
    lister(
      makeBackend({ id: "local", baseUrl: "http://localhost:1234/v1", apiKeyEnv: "LOCAL_KEY" }),
      signal,
    ),
    { name: "ModelListError", message: "LOCAL_KEY is not set" },
  );
  await assert.rejects(
    lister(
      makeBackend({ id: "remote", baseUrl: "https://api.example.com/v1", apiKeyEnv: undefined }),
      signal,
    ),
    { name: "ModelListError", message: "An API key is not set" },
  );
  assert.equal(calls, 0);
});

test("a local list request doesn't follow a redirect", async (t) => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    if (request.url === "/v1/models") {
      response.writeHead(302, { location: "/elsewhere" }).end();
    } else {
      response.end(JSON.stringify({ data: [{ id: "m" }] }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;

  await assert.rejects(
    (modelLister("openai", { env: {} }) as ModelLister)(
      makeBackend({
        id: "local",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKeyEnv: undefined,
      }),
      signal,
    ),
    ModelListError,
  );
  assert.deepEqual(paths, ["/v1/models"]);
});

test("CLIs with no list command have no lister", () => {
  for (const adapter of ["copilot", "codex", "claude-cli"]) {
    assert.equal(modelLister(adapter), undefined);
  }
});

test("ModelLists lists each account once, caches it and keeps it through a failure", async () => {
  let now = 0;
  let calls = 0;
  let fail = false;
  const listed: ListedModel[] = [{ id: "m-{effort}", label: "M", efforts: ["low"], chat: true }];
  const lists = new ModelLists(
    {
      agy: async () => {
        calls += 1;
        if (fail) throw new Error("offline");
        return listed;
      },
    },
    { ttlMs: 1000, now: () => now },
  );
  const a = makeBackend({ id: "a", adapter: "agy", account: "agy" });
  const b = makeBackend({ id: "b", adapter: "agy", account: "agy" });
  const other = makeBackend({ id: "c", adapter: "copilot", account: "copilot" });

  await lists.refresh([a, b, other]);
  assert.equal(calls, 1);
  assert.deepEqual(lists.get("agy").models, listed);
  assert.equal(lists.get("copilot").models, null);
  assert.equal(listsModel(listed, "m-{effort}"), true);

  await lists.refresh([a]);
  assert.equal(calls, 1, "a fresh list is reused");

  now = 2000;
  fail = true;
  await lists.refresh([a]);
  assert.equal(calls, 2);
  assert.deepEqual(lists.get("agy").models, listed, "the last list stays");
  assert.equal(lists.get("agy").error, "offline");

  await lists.refresh([a], true);
  assert.equal(calls, 3, "force asks again");
});

test("a lister that ignores the abort still lets refresh finish, and a forced retry run", async () => {
  let calls = 0;
  const lists = new ModelLists(
    {
      agy: () => {
        calls += 1;
        return new Promise(() => {});
      },
    },
    { timeoutMs: 10 },
  );
  const backend = makeBackend({ id: "a", adapter: "agy", account: "agy" });
  await lists.refresh([backend]);
  assert.match(lists.get("agy").error ?? "", /in time/);
  await lists.refresh([backend], true);
  assert.equal(calls, 2);
});

test("a backend's concrete effort id counts as listed, an unlisted level doesn't", () => {
  const listed: ListedModel[] = [
    { id: "gemini-4-hydrogen-{effort}", label: "H", efforts: ["low", "high"], chat: true },
  ];
  assert.equal(listsModel(listed, "gemini-4-hydrogen-{effort}"), true);
  assert.equal(listsModel(listed, "gemini-4-hydrogen-low"), true);
  assert.equal(listsModel(listed, "gemini-4-hydrogen-xhigh"), false);
  assert.equal(listsModel(listed, "gemini-4-neon-low"), false);
});

test("ModelLists gives up on a provider that doesn't answer in time", async () => {
  const lists = new ModelLists(
    {
      agy: (_backend, abort) =>
        new Promise((_resolve, reject) =>
          abort.addEventListener("abort", () => reject(new Error())),
        ),
    },
    { timeoutMs: 10 },
  );
  await lists.refresh([makeBackend({ id: "a", adapter: "agy", account: "agy" })]);
  assert.match(lists.get("agy").error ?? "", /in time/);
});

test("a forced list waits out one already running, then lists again", async () => {
  const waiting: ((models: ListedModel[]) => void)[] = [];
  const lists = new ModelLists({ agy: () => new Promise((resolve) => waiting.push(resolve)) });
  const backend = makeBackend({ id: "a", adapter: "agy", account: "agy" });
  const before = lists.refresh([backend]);
  const forced = lists.refresh([backend], true);
  waiting[0]?.([]);
  await before;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(waiting.length, 2);
  waiting[1]?.([{ id: "new", label: "New", efforts: [], chat: true }]);
  await forced;
  assert.equal(lists.get("agy").models?.[0]?.id, "new");
});

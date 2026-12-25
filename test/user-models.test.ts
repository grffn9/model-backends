import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { defaultListers, ModelLists } from "../src/models.ts";
import type { ModelLister, ModelListsOptions } from "../src/models.ts";
import type { Backend, Connections } from "../src/types.ts";
import { forUser } from "../src/user-logins.ts";
import { makeAccount, makeBackend } from "./helpers.ts";

const HOST = "sk-host-0000000000";
const ANN = "sk-ann-1111111111";
const BEN = "sk-ben-2222222222";
const DAY = 24 * 60 * 60_000;
const NOTHING = { models: null, checkedAt: null, error: null };

const shared = makeBackend({
  id: "or",
  account: "router",
  baseUrl: "https://router.test/v1",
  apiKeyEnv: "ROUTER_KEY",
  requiresEnv: ["ROUTER_KEY"],
});
const connections: Connections = {
  accounts: new Map([["router", makeAccount("router")]]),
  backends: [shared],
};

/** The shared backend bound to one person's key, built anew as an app does on each request. */
const own = (key: string) =>
  forUser(connections, { keys: { ROUTER_KEY: key } }).backends[0] as Backend;

/** ModelLists on a fake provider that lists one model named after the key, or refuses the key. */
function setup(options: ModelListsOptions = {}) {
  const asked: string[] = [];
  const refused = new Set<string>();
  const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    asked.push(key);
    if (refused.has(key)) return new Response("no", { status: 401 });
    return Response.json({ data: [{ id: `model-${key.split("-")[1]}` }] });
  }) as typeof fetch;
  const listers = defaultListers({ fetch: fakeFetch, env: { ROUTER_KEY: HOST } });
  return { lists: new ModelLists(listers, options), asked, refused };
}

const ids = (lists: ModelLists, of: string | Backend) =>
  lists.get(of).models?.map((model) => model.id);

test("one ModelLists keeps each person's list and the host's apart", async () => {
  const { lists, asked } = setup();
  await lists.refresh([own(ANN)]);
  assert.deepEqual(lists.get("router"), NOTHING, "an id never finds a person's list");
  assert.deepEqual(lists.get(own(BEN)), NOTHING);

  await lists.refresh([own(BEN)]);
  await lists.refresh([shared]);
  assert.deepEqual(asked, [ANN, BEN, HOST]);
  assert.deepEqual(ids(lists, own(ANN)), ["model-ann"]);
  assert.deepEqual(ids(lists, own(BEN)), ["model-ben"]);
  assert.deepEqual(ids(lists, "router"), ["model-host"]);
  assert.deepEqual(ids(lists, shared), ["model-host"]);

  await lists.refresh([own(ANN), own(BEN), shared]);
  assert.equal(asked.length, 3, "fresh lists are reused");
});

test("one refresh lists the host and several people on the same account", async () => {
  const { lists, asked } = setup();
  await lists.refresh([shared, own(ANN), own(BEN), own(ANN)]);
  assert.deepEqual(asked.sort(), [ANN, BEN, HOST]);
  assert.deepEqual(ids(lists, own(BEN)), ["model-ben"]);
});

test("a person's failed key shows its error to them alone", async () => {
  const { lists, refused } = setup();
  refused.add(ANN);
  await lists.refresh([own(ANN), own(BEN), shared]);
  assert.match(lists.get(own(ANN)).error ?? "", /HTTP 401/);
  assert.equal(lists.get(own(BEN)).error, null);
  assert.equal(lists.get("router").error, null);
});

test("the same key on two accounts gets a list for each", async () => {
  const { lists } = setup();
  await lists.refresh([own(ANN)]);
  assert.deepEqual(lists.get({ ...own(ANN), account: "other" }), NOTHING);
});

test("a backend bound to a person's empty key never finds the host's list", async () => {
  const { lists } = setup();
  await lists.refresh([shared]);
  assert.deepEqual(lists.get({ ...shared, apiKey: "" }), NOTHING);
});

test("an app's own CLI lister keeps people's logins apart", async () => {
  const lister: ModelLister = async (backend) => [
    { id: backend.login?.COPILOT_GITHUB_TOKEN ?? "host", label: "", efforts: [], chat: true },
  ];
  const lists = new ModelLists({ copilot: lister });
  const host = makeBackend({ id: "c", account: "copilot", adapter: "copilot" });
  const ann = { ...host, login: { COPILOT_GITHUB_TOKEN: "ann" } };
  const ben = { ...host, login: { COPILOT_GITHUB_TOKEN: "ben" } };
  await lists.refresh([host, ann, ben]);
  assert.deepEqual(
    [host, ann, ben].map((backend) => ids(lists, backend)),
    [["host"], ["ann"], ["ben"]],
  );
});

test("a person's key stays out of the cache and of a lister's own error", async () => {
  const leaky: ModelLister = async (backend) => {
    throw new Error(`refused ${backend.apiKey}`);
  };
  const lists = new ModelLists({ openai: leaky });
  await lists.refresh([own(ANN)]);
  assert.equal(lists.get(own(ANN)).error, "refused [key]");
  const kept = inspect(lists, { depth: Infinity, showHidden: true });
  assert.ok(!kept.includes(ANN));
});

test("people who left are dropped after a day, while the host and active people stay", async () => {
  let now = 0;
  const { lists, refused } = setup({ now: () => now });
  await lists.refresh([own(ANN), own(BEN), shared]);
  now = DAY / 2;
  await lists.refresh([own(BEN)]);

  now = DAY;
  refused.add(BEN);
  await lists.refresh([own(BEN)]);
  assert.deepEqual(lists.get(own(ANN)), NOTHING);
  assert.deepEqual(ids(lists, own(BEN)), ["model-ben"], "a failure leaves the last list");
  assert.deepEqual(ids(lists, "router"), ["model-host"]);
});

test("a refresh that reuses a list still counts as use", async () => {
  let now = 0;
  const { lists, asked } = setup({ now: () => now, ttlMs: 10 * DAY });
  await lists.refresh([own(ANN)]);
  for (now = DAY / 2; now <= 2 * DAY; now += DAY / 2) await lists.refresh([own(ANN)]);
  assert.deepEqual(asked, [ANN]);
});

import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";
import { parseConnections } from "../src/config.ts";
import { runWithFallback } from "../src/fallback.ts";
import { copilotReader, LiveUsage } from "../src/live-usage.ts";
import type { LiveReader, LiveUsageOptions } from "../src/live-usage.ts";
import type { Account, Connections } from "../src/types.ts";
import { forUser } from "../src/user-logins.ts";
import type { UserAi } from "../src/user-logins.ts";
import { fakeFetch, replies } from "./helpers.ts";
import type { FakeReply } from "./helpers.ts";

const HOST_TOKEN = "gho_host_token_000";
const ANN = "ghu_ann_token_111";
const BEN = "ghu_ben_token_222";
const HOST_ENV = {
  COPILOT_GITHUB_TOKEN: HOST_TOKEN,
  GH_TOKEN: HOST_TOKEN,
  GITHUB_TOKEN: HOST_TOKEN,
};

const connections = (): Connections =>
  parseConnections(
    `
accounts:
  claude: { label: Claude, liveUsage: { source: claude } }
  copilot: { label: Copilot, liveUsage: { source: copilot } }
backends:
  - { id: claude, account: claude, adapter: claude-cli, model: claude-opus-5-6 }
  - { id: copilot, account: copilot, adapter: copilot, model: gpt-6-luna }
`,
    {},
  );

const hostAccount = () => connections().accounts.get("copilot")!;
const personAccount = (token: string): Account =>
  forUser(connections(), { copilotToken: token, copilotUsage: true }).accounts.get("copilot")!;

const quota = (used: number) => ({
  copilot_plan: "individual",
  quota_snapshots: {
    premium_interactions: { entitlement: 100, remaining: 100 - used, credits_used: used },
  },
});

/** What the fake GitHub says each token has used. The host's is used up. */
const USED: Record<string, number> = { [HOST_TOKEN]: 100, [ANN]: 10, [BEN]: 20 };

/** A LiveUsage on a fake GitHub, on a host signed in every way the reader knows. */
function setup(
  reply: (token: string) => FakeReply = (token) => ({ json: quota(USED[token] ?? 0) }),
  options: LiveUsageOptions = {},
) {
  const tokenOf = (headers: Record<string, string>) =>
    (headers.authorization ?? "").replace(/^token /, "");
  const { fetch, requests } = fakeFetch((request) => reply(tokenOf(request.headers)));
  const runs: string[] = [];
  const run = async (command: string) => {
    runs.push(command);
    return HOST_TOKEN;
  };
  const reader = copilotReader({ fetch, run, env: HOST_ENV });
  return {
    reader,
    live: new LiveUsage({ copilot: reader }, options),
    tokens: () => requests.map((request) => tokenOf(request.headers)),
    runs,
  };
}

const signal = new AbortController().signal;
const usedBy = (live: LiveUsage, account: Account) => live.get(account).limits?.[0]?.used;

test("a person's usage is off unless the app turns it on, and then needs their token", () => {
  const usage = (user: UserAi) => forUser(connections(), user).accounts.get("copilot")?.liveUsage;
  assert.equal(usage({ copilotToken: ANN }), undefined);
  assert.equal(usage({ copilotToken: ANN, copilotUsage: false }), undefined);
  assert.equal(usage({ copilotToken: ANN, copilotUsage: "false" as never }), undefined);
  assert.equal(usage({ copilotToken: " ", copilotUsage: true }), undefined);
  assert.equal(usage({ copilotToken: ` ${ANN} `, copilotUsage: true })?.token, ANN);
  assert.equal(hostAccount().liveUsage?.token, undefined, "the shared config is unchanged");
});

test("an account that never had live usage doesn't gain it with consent", () => {
  const base = connections();
  delete base.accounts.get("copilot")!.liveUsage;
  const own = forUser(base, { copilotToken: ANN, copilotUsage: true });
  assert.equal(own.accounts.get("copilot")?.liveUsage, undefined);
});

test("a copilot account opened without a copilot token never keeps the host's reading", () => {
  const base = connections();
  base.backends.push({
    ...base.backends[1]!,
    id: "keyed",
    adapter: "openai",
    apiKeyEnv: "OPENAI_API_KEY",
  });
  const own = forUser(base, { keys: { OPENAI_API_KEY: "sk-ann" }, copilotUsage: true });
  assert.ok(own.accounts.has("copilot"));
  assert.equal(own.accounts.get("copilot")?.liveUsage, undefined);
});

test("Claude live usage stays off for a person, with Copilot's on", () => {
  const own = forUser(connections(), {
    claudeConfigDir: "/data/ann/claude",
    copilotToken: ANN,
    copilotUsage: true,
  });
  assert.equal(own.accounts.get("claude")?.liveUsage, undefined);
  assert.equal(own.accounts.get("copilot")?.liveUsage?.source, "copilot");
});

test("a person's usage is read with their token only, whatever the host is signed in to", async () => {
  const { live, tokens, runs } = setup();
  const ann = personAccount(ANN);
  await live.refresh([ann]);
  assert.equal(usedBy(live, ann), 10);
  assert.equal(live.get(ann).plan, "individual");
  assert.deepEqual(tokens(), [ANN]);
  assert.deepEqual(runs, []);
});

test("a refused, expired or unreachable read never falls back to the host's sign-in", async () => {
  const replies: [FakeReply, RegExp][] = [
    [{ status: 401 }, /GitHub rejected this person's Copilot token/],
    [{ status: 403 }, /HTTP 403/],
    [{ status: 404 }, /HTTP 404/],
    [{ status: 429 }, /limiting/],
    [new TypeError(`fetch failed for ${ANN}`), /Could not reach GitHub/],
    [{ json: { message: ANN } }, /no Copilot credit quota/],
  ];
  for (const [reply, message] of replies) {
    const { live, tokens, runs } = setup((token) =>
      token === HOST_TOKEN ? { json: quota(100) } : reply,
    );
    const ann = personAccount(ANN);
    await live.refresh([hostAccount(), ann]);
    await live.refresh([ann], true);
    const reading = live.get(ann);
    assert.equal(reading.limits, null);
    assert.equal(reading.plan, null);
    assert.match(reading.error ?? "", message);
    assert.ok(!reading.error?.includes(ANN));
    assert.equal(tokens().filter((token) => token === HOST_TOKEN).length, 1, "the host's own read");
    assert.deepEqual(runs, []);
  }
});

test("a person's account that lost its token is refused, not read as the host", async () => {
  const { live, reader, tokens, runs } = setup();
  const copied = JSON.parse(JSON.stringify(personAccount(ANN))) as Account;
  const unset = { ...hostAccount(), liveUsage: { source: "copilot", token: undefined } } as Account;
  const blank: Account = { ...hostAccount(), liveUsage: { source: "copilot", token: " " } };
  await live.refresh([hostAccount()]);
  for (const account of [copied, unset, blank]) {
    await assert.rejects(reader(account, signal), {
      name: "LiveUsageError",
      message: /no Copilot/,
    });
    await live.refresh([account], true);
    assert.equal(live.get(account).limits, null);
    assert.match(live.get(account).error ?? "", /no Copilot token/);
  }
  assert.deepEqual(tokens(), [HOST_TOKEN]);
  assert.deepEqual(runs, []);
});

test("one shared LiveUsage keeps each person's reading and the host's apart", async () => {
  const { live, tokens } = setup();
  const [ann, ben, host] = [personAccount(ANN), personAccount(BEN), hostAccount()];
  await live.refresh([ann]);
  assert.equal(live.get(ben).limits, null);
  assert.equal(live.get("copilot").limits, null, "an id alone finds only the host's reading");
  await Promise.all([live.refresh([ben]), live.refresh([host]), live.refresh([ann])]);
  assert.deepEqual(
    [ann, ben, host].map((account) => usedBy(live, account)),
    [10, 20, 100],
  );
  assert.equal(live.get("copilot").limits?.[0]?.used, 100);

  // The next request binds the person again, and finds their cached reading.
  await live.refresh([personAccount(ANN)]);
  assert.equal(usedBy(live, personAccount(ANN)), 10);
  assert.equal(tokens().length, 3);
  // Without consent there is nothing to show, neither theirs nor the host's.
  const off = forUser(connections(), { copilotToken: ANN }).accounts.get("copilot")!;
  assert.equal(live.get(off).limits, null);
});

test("one person's rate limit doesn't hold up another", async () => {
  const { live } = setup((token) => (token === ANN ? { status: 429 } : { json: quota(20) }));
  await live.refresh([personAccount(ANN), personAccount(BEN)]);
  assert.ok(live.get(personAccount(ANN)).retryAt);
  assert.equal(live.get(personAccount(BEN)).retryAt, null);
  assert.equal(usedBy(live, personAccount(BEN)), 20);
});

test("readings of people who left are dropped, but not a rate limit still running", async () => {
  let now = 1_000_000;
  const { live } = setup((token) => (token === BEN ? { status: 429 } : { json: quota(10) }), {
    now: () => now,
    ttlMs: 1_000,
    maxAgeMs: 10_000,
    maxBackoffMs: 60_000,
  });
  for (let i = 0; i < 6; i++)
    await live.refresh([personAccount(BEN)], true).then(() => (now += 9_000));
  await live.refresh([personAccount(ANN)]);
  now += 10_000;
  await live.refresh([personAccount("ghu_cat_token_333")]);
  assert.equal(live.get(personAccount(ANN)).checkedAt, null);
  assert.ok(live.get(personAccount(BEN)).error);
});

test("a person's run is skipped on their own usage, never on the host's", async () => {
  const run = async (live: LiveUsage, user: UserAi) => {
    const own = forUser(connections(), user);
    await live.refresh([hostAccount(), ...own.accounts.values()]);
    const events = [];
    const adapter = replies("hi");
    const input = { messages: [{ role: "user" as const, content: "hi" }], attachments: [] };
    try {
      for await (const event of runWithFallback({
        ...own,
        adapters: { copilot: (_backend, request) => adapter(request) },
        input,
        live,
        env: {},
        hasCommand: () => true,
      })) {
        events.push(event.type);
      }
    } catch {
      events.push("failed");
    }
    return events;
  };
  const ok = ["attempt", "text", "done"];
  assert.deepEqual(await run(setup().live, { copilotToken: ANN, copilotUsage: true }), ok);
  assert.deepEqual(await run(setup().live, { copilotToken: ANN }), ok);
  const { live } = setup((token) => ({ json: quota(token === ANN ? 100 : 0) }));
  assert.deepEqual(await run(live, { copilotToken: ANN, copilotUsage: true }), ["skip", "failed"]);
});

test("a person's token stays out of printed accounts, the cache and a reader's own error", async () => {
  const ann = personAccount(ANN);
  const leaky: LiveReader = async (account) => {
    throw new Error(`failed for ${account.liveUsage?.token}`);
  };
  const live = new LiveUsage({ copilot: leaky });
  await live.refresh([ann]);
  assert.equal(live.get(ann).error, "failed for [key]");
  for (const value of [ann, live, live.get(ann)]) {
    assert.ok(!JSON.stringify(value).includes(ANN));
    assert.ok(!inspect(value, { depth: Infinity }).includes(ANN));
  }
});

test("a config file can't give live usage a person's token", () => {
  const parsed = parseConnections(
    `accounts: { a: { liveUsage: { source: copilot, token: ghu_x, person: true } } }
backends: [{ id: x, account: a, adapter: copilot, model: m }]`,
    {},
  );
  assert.deepEqual(parsed.accounts.get("a")?.liveUsage, { source: "copilot" });
});

test("another provider's usage is never read for a person", async () => {
  let reads = 0;
  const reader: LiveReader = async () => {
    reads += 1;
    return [];
  };
  const live = new LiveUsage({ claude: reader });
  const account: Account = { ...hostAccount(), liveUsage: { source: "claude", person: true } };
  await live.refresh([account], true);
  assert.equal(reads, 0);
  assert.equal(live.get(account).limits, null);
});

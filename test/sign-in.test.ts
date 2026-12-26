import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { ConnectError } from "../src/catalog.ts";
import {
  GITHUB_DEVICE_URL,
  GITHUB_TOKEN_URL,
  pollDeviceSignIn,
  refreshGitHubToken,
  startDeviceSignIn,
  waitForDeviceSignIn,
} from "../src/github-device.ts";
import {
  OPENROUTER_KEYS_URL,
  OpenRouterSignIns,
  SIGN_IN_TTL_MS,
  codeChallenge,
  exchangeOpenRouterCode,
  startOpenRouterSignIn,
} from "../src/openrouter-sign-in.ts";
import { fakeFetch } from "./helpers.ts";

const CALLBACK = "http://localhost:51234/callback";
const KEY = `sk-or-v1-${"k".repeat(40)}`;

const isKind = (kind: string) => (error: ConnectError) => error.kind === kind;

test("an OpenRouter sign-in link carries an S256 challenge of its verifier and a state", () => {
  const { url, pending } = startOpenRouterSignIn(CALLBACK, { now: 1000, owner: "ann" });
  const link = new URL(url);
  assert.equal(link.origin + link.pathname, "https://openrouter.ai/auth");
  assert.equal(link.searchParams.get("callback_url"), CALLBACK);
  assert.equal(link.searchParams.get("code_challenge_method"), "S256");
  assert.equal(link.searchParams.get("state"), pending.state);
  const expected = createHash("sha256").update(pending.verifier).digest("base64url");
  assert.equal(link.searchParams.get("code_challenge"), expected);
  assert.equal(codeChallenge(pending.verifier), expected);
  assert.ok(pending.verifier.length >= 43, "PKCE verifiers are 43 to 128 characters");
  assert.ok(!url.includes(pending.verifier), "the verifier never leaves the app");
  assert.deepEqual([pending.createdAt, pending.owner], [1000, "ann"]);
});

test("a sign-in callback must be an http(s) URL", () => {
  assert.throws(() => startOpenRouterSignIn("javascript:alert(1)"), /http\(s\) URL/);
  assert.throws(() => startOpenRouterSignIn("/callback"), /http\(s\) URL/);
});

test("finishing exchanges the code and verifier for a key, once", async () => {
  const fake = fakeFetch(() => ({ json: { key: KEY } }));
  const signIns = new OpenRouterSignIns({ fetch: fake.fetch });
  const state = new URL(signIns.start(CALLBACK)).searchParams.get("state") ?? "";

  assert.equal(await signIns.finish("code-123", state), KEY);
  const [request] = fake.requests;
  assert.equal(request?.url, OPENROUTER_KEYS_URL);
  assert.equal(request?.method, "POST");
  const body = JSON.parse(request?.body ?? "{}");
  assert.equal(body.code, "code-123");
  assert.equal(body.code_challenge_method, "S256");
  assert.equal(typeof body.code_verifier, "string");

  await assert.rejects(signIns.finish("code-123", state), isKind("expired"));
  assert.equal(fake.requests.length, 1, "a used sign-in is never exchanged again");
});

test("a callback with another state, owner or after 10 minutes is refused", async () => {
  let now = 0;
  const fake = fakeFetch(() => ({ json: { key: KEY } }));
  const signIns = new OpenRouterSignIns({ fetch: fake.fetch, now: () => now });
  const stateOf = (url: string) => new URL(url).searchParams.get("state") ?? "";

  await assert.rejects(signIns.finish("c", "made-up"), isKind("expired"));

  const mine = stateOf(signIns.start(CALLBACK, "ann"));
  await assert.rejects(signIns.finish("c", mine, "bob"), isKind("expired"));
  // A wrong owner still uses the sign-in up.
  await assert.rejects(signIns.finish("c", mine, "ann"), isKind("expired"));

  const late = stateOf(signIns.start(CALLBACK));
  now = SIGN_IN_TTL_MS + 1;
  await assert.rejects(signIns.finish("c", late), isKind("expired"));
  assert.equal(fake.requests.length, 0);
});

test("OpenRouter refusing the code, or sending no key, is an error", async () => {
  const start = (fetchFn: typeof fetch) => {
    const signIns = new OpenRouterSignIns({ fetch: fetchFn });
    return { signIns, state: new URL(signIns.start(CALLBACK)).searchParams.get("state") ?? "" };
  };
  let run = start(fakeFetch(() => ({ status: 403, json: {} })).fetch);
  await assert.rejects(run.signIns.finish("c", run.state), /refused the sign-in \(HTTP 403\)/);
  run = start(fakeFetch(() => ({ json: {} })).fetch);
  await assert.rejects(run.signIns.finish("c", run.state), /no key/);
  run = start(fakeFetch(() => new TypeError("fetch failed")).fetch);
  await assert.rejects(run.signIns.finish("c", run.state), isKind("unreachable"));
  run = start(fakeFetch(() => ({ json: { key: KEY } })).fetch);
  await assert.rejects(run.signIns.finish("bad code!", run.state), /no sign-in code/);
});

test("OpenRouter being down or busy is unreachable, not a refusal", async () => {
  for (const [status, kind] of [
    [429, "unreachable"],
    [500, "unreachable"],
    [503, "unreachable"],
    [400, "refused"],
    [403, "refused"],
  ] as const) {
    const { fetch } = fakeFetch(() => ({ status, json: {} }));
    await assert.rejects(
      exchangeOpenRouterCode("code-123", "verifier", { fetch }),
      (error: ConnectError) => error.kind === kind && error.message.includes(`HTTP ${status}`),
    );
  }
});

const APP = { clientId: "Iv1.test", clientSecret: "shh" };
const DEVICE = {
  device_code: "dev-1",
  user_code: "ABCD-1234",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

test("a device sign-in posts the client id and returns the code to type", async () => {
  const fake = fakeFetch(() => ({ json: DEVICE }));
  const sign = await startDeviceSignIn(APP, { fetch: fake.fetch, now: 0 });
  assert.deepEqual(sign, {
    userCode: "ABCD-1234",
    verificationUri: "https://github.com/login/device",
    deviceCode: "dev-1",
    interval: 5,
    expiresAt: 900_000,
  });
  const [request] = fake.requests;
  assert.equal(request?.url, GITHUB_DEVICE_URL);
  assert.equal(request?.headers.accept, "application/json");
  assert.equal(request?.body, "client_id=Iv1.test");
  assert.ok(!request?.body.includes("shh"), "the secret isn't needed to start");
});

test("polling handles pending, slow_down, denied and expired", async () => {
  const sign = { deviceCode: "dev-1", interval: 5, expiresAt: 900_000 };
  const answer = (json: unknown) => ({ fetch: fakeFetch(() => ({ json })).fetch, now: 0 });

  assert.deepEqual(await pollDeviceSignIn(APP, sign, answer({ error: "authorization_pending" })), {
    state: "pending",
    interval: 5,
  });
  assert.deepEqual(
    await pollDeviceSignIn(APP, sign, answer({ error: "slow_down", interval: 10 })),
    { state: "pending", interval: 10 },
  );
  assert.deepEqual(await pollDeviceSignIn(APP, sign, answer({ error: "slow_down" })), {
    state: "pending",
    interval: 10,
  });
  await assert.rejects(
    pollDeviceSignIn(APP, sign, answer({ error: "access_denied" })),
    isKind("denied"),
  );
  await assert.rejects(
    pollDeviceSignIn(APP, sign, answer({ error: "expired_token" })),
    isKind("expired"),
  );
  const fake = fakeFetch(() => ({ json: {} }));
  await assert.rejects(
    pollDeviceSignIn(APP, sign, { fetch: fake.fetch, now: 900_001 }),
    isKind("expired"),
  );
  assert.equal(fake.requests.length, 0, "an expired code isn't polled");
});

test("a finished device sign-in gives the token and how to refresh it", async () => {
  const fake = fakeFetch(() => ({
    json: { access_token: "ghu_new", refresh_token: "ghr_1", expires_in: 28800 },
  }));
  const sign = { deviceCode: "dev-1", interval: 5, expiresAt: 900_000 };
  const poll = await pollDeviceSignIn(APP, sign, { fetch: fake.fetch, now: 1000 });
  assert.deepEqual(poll, {
    state: "connected",
    token: { accessToken: "ghu_new", refreshToken: "ghr_1", expiresAt: 1000 + 28_800_000 },
  });
  const form = new URLSearchParams(fake.requests[0]?.body);
  assert.equal(fake.requests[0]?.url, GITHUB_TOKEN_URL);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(form.get("device_code"), "dev-1");
  assert.equal(form.get("client_secret"), null);
});

test("waiting polls at GitHub's interval until the person finishes", async () => {
  const replies = [
    { error: "authorization_pending" },
    { error: "slow_down", interval: 10 },
    { access_token: "gho_done" },
  ];
  const fake = fakeFetch((_request, index) => ({ json: replies[index] }));
  const waits: number[] = [];
  const token = await waitForDeviceSignIn(
    APP,
    { ...DEVICE, userCode: "x", verificationUri: "x", deviceCode: "dev-1", expiresAt: 1e12 },
    { fetch: fake.fetch, now: () => 0, wait: async (ms) => waits.push(ms) },
  );
  assert.deepEqual(token, { accessToken: "gho_done" });
  assert.deepEqual(waits, [5000, 5000, 10000]);
});

test("GitHub being down or busy is unreachable, not a refusal", async () => {
  for (const [status, kind] of [
    [429, "unreachable"],
    [500, "unreachable"],
    [502, "unreachable"],
    [400, "refused"],
    [404, "refused"],
  ] as const) {
    const { fetch } = fakeFetch(() => ({ status, json: {} }));
    await assert.rejects(
      startDeviceSignIn(APP, { fetch }),
      (error: ConnectError) => error.kind === kind && error.message.includes(`HTTP ${status}`),
    );
  }
});

const SIGN = {
  userCode: "x",
  verificationUri: "x",
  deviceCode: "dev-1",
  interval: 5,
  expiresAt: 900_000,
};

/** Waits for a sign-in on a fake clock, which each wait moves on. */
function waitOnFakeClock(fetchFn: typeof fetch, signal?: AbortSignal) {
  let now = 0;
  const waits: number[] = [];
  const done = waitForDeviceSignIn(APP, SIGN, {
    fetch: fetchFn,
    now: () => now,
    wait: async (ms) => {
      waits.push(ms);
      now += ms;
    },
    ...(signal ? { signal } : {}),
  });
  return { done, waits };
}

test("waiting backs off through an outage, then returns to GitHub's interval", async () => {
  const replies = [
    new TypeError("fetch failed"),
    { status: 502, json: {} },
    { status: 429, json: {} },
    { json: { error: "authorization_pending" } },
    { json: { access_token: "gho_done" } },
  ];
  const fake = fakeFetch((_request, index) => replies[index] ?? { status: 500, json: {} });
  const { done, waits } = waitOnFakeClock(fake.fetch);
  assert.deepEqual(await done, { accessToken: "gho_done" });
  assert.deepEqual(waits, [5000, 10_000, 20_000, 40_000, 5000]);
});

test("waiting goes on when the connection drops partway through an answer", async () => {
  let polls = 0;
  const { done } = waitOnFakeClock(async () => {
    polls += 1;
    if (polls > 1) return Response.json({ access_token: "gho_done" });
    const dropped = new ReadableStream({
      start: (controller) => controller.error(new TypeError("terminated")),
    });
    return new Response(dropped);
  });
  assert.deepEqual(await done, { accessToken: "gho_done" });
});

test("an outage that outlasts the code ends the wait as expired, polling at least once a minute", async () => {
  const fake = fakeFetch(() => ({ status: 503, json: {} }));
  const { done, waits } = waitOnFakeClock(fake.fetch);
  await assert.rejects(done, isKind("expired"));
  assert.equal(Math.max(...waits), 60_000);
});

test("aborting ends the wait during an outage", async () => {
  const stop = new AbortController();
  const fake = fakeFetch((_request, index) => {
    if (index === 1) stop.abort();
    return { status: 503, json: {} };
  });
  await assert.rejects(waitOnFakeClock(fake.fetch, stop.signal).done, { name: "AbortError" });
  assert.equal(fake.requests.length, 2);
});

test("a decline, an expired code or a refusal ends the wait at once", async () => {
  for (const [reply, kind] of [
    [{ json: { error: "access_denied" } }, "denied"],
    [{ json: { error: "expired_token" } }, "expired"],
    [{ json: { error: "incorrect_client_credentials" } }, "refused"],
    [{ status: 404, json: {} }, "refused"],
  ] as const) {
    const fake = fakeFetch(() => reply);
    await assert.rejects(waitOnFakeClock(fake.fetch).done, isKind(kind));
    assert.equal(fake.requests.length, 1);
  }
});

test("an expiring token is refreshed with the client secret, close to its expiry only", async () => {
  const token = { accessToken: "ghu_old", refreshToken: "ghr_1", expiresAt: 3_600_000 };
  const fake = fakeFetch(() => ({
    json: { access_token: "ghu_new", refresh_token: "ghr_2", expires_in: 28800 },
  }));

  assert.equal(await refreshGitHubToken(token, APP, { fetch: fake.fetch, now: 0 }), token);
  assert.equal(fake.requests.length, 0);

  const now = 3_600_000 - 60_000;
  assert.deepEqual(await refreshGitHubToken(token, APP, { fetch: fake.fetch, now }), {
    accessToken: "ghu_new",
    refreshToken: "ghr_2",
    expiresAt: now + 28_800_000,
  });
  const form = new URLSearchParams(fake.requests[0]?.body);
  assert.equal(form.get("grant_type"), "refresh_token");
  assert.equal(form.get("refresh_token"), "ghr_1");
  assert.equal(form.get("client_secret"), "shh");
});

test("refreshes of one token at the same time share a request, since it can be used once", async () => {
  const token = { accessToken: "ghu_old", refreshToken: "ghr_once", expiresAt: 1000 };
  const used = new Set<string>();
  const fake = fakeFetch((request) => {
    const form = new URLSearchParams(request.body);
    const key = `${form.get("client_id")} ${form.get("refresh_token")}`;
    if (used.has(key)) return { json: { error: "bad_refresh_token" } };
    used.add(key);
    return { json: { access_token: `new ${key}`, refresh_token: "ghr_next", expires_in: 28800 } };
  });
  const options = { fetch: fake.fetch, now: 0 };
  const refreshed = await Promise.all([
    refreshGitHubToken(token, APP, options),
    refreshGitHubToken({ ...token }, APP, options),
    refreshGitHubToken({ ...token, refreshToken: "ghr_other" }, APP, options),
    refreshGitHubToken(token, { ...APP, clientId: "Iv1.other" }, options),
  ]);
  assert.deepEqual(
    refreshed.map((got) => got.accessToken),
    [
      "new Iv1.test ghr_once",
      "new Iv1.test ghr_once",
      "new Iv1.test ghr_other",
      "new Iv1.other ghr_once",
    ],
  );
  assert.equal(fake.requests.length, 3);
});

test("a shared refresh that fails gives each caller its own token, and is tried again", async () => {
  const token = { accessToken: "ghu_old", refreshToken: "ghr_retry", expiresAt: 1000 };
  const copy = { ...token };
  const fake = fakeFetch((_request, index) =>
    index === 0 ? new TypeError("fetch failed") : { json: { access_token: "ghu_new" } },
  );
  const options = { fetch: fake.fetch, now: 0 };
  const [first, second] = await Promise.all([
    refreshGitHubToken(token, APP, options),
    refreshGitHubToken(copy, APP, options),
  ]);
  assert.equal(first, token);
  assert.equal(second, copy);
  assert.equal(fake.requests.length, 1);
  assert.equal((await refreshGitHubToken(token, APP, options)).accessToken, "ghu_new");
});

test("a token that can't be refreshed comes back as it was", async () => {
  const token = { accessToken: "ghu_old", refreshToken: "ghr_1", expiresAt: 1000 };
  const never = fakeFetch(() => ({ json: {} }));
  const noSecret = { clientId: "Iv1.test" };
  assert.equal(await refreshGitHubToken(token, noSecret, { fetch: never.fetch, now: 0 }), token);
  assert.equal(never.requests.length, 0);
  const offline = fakeFetch(() => new TypeError("fetch failed")).fetch;
  assert.equal(await refreshGitHubToken(token, APP, { fetch: offline, now: 0 }), token);
  const refused = fakeFetch(() => ({ json: { error: "bad_refresh_token" } })).fetch;
  assert.equal(await refreshGitHubToken(token, APP, { fetch: refused, now: 0 }), token);
  const pat = { accessToken: "github_pat_x" };
  assert.equal(await refreshGitHubToken(pat, APP, { fetch: never.fetch }), pat);
});

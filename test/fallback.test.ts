import assert from "node:assert/strict";
import { test } from "node:test";
import { errorFromStatus } from "../src/adapters/http.ts";
import { runWithFallback } from "../src/fallback.ts";
import type { FallbackOptions, RunEvent } from "../src/fallback.ts";
import { BackendError } from "../src/types.ts";
import { LiveUsage } from "../src/live-usage.ts";
import type { Adapter, LimitUsage } from "../src/types.ts";
import { UsageLedger } from "../src/usage.ts";
import { fails, makeAccount, makeBackend, replies } from "./helpers.ts";
import type { Script } from "./helpers.ts";

const NOW = Date.UTC(2026, 10, 27, 12);

function scripted(scripts: Record<string, Script>) {
  const calls: string[] = [];
  const adapter: Adapter = (backend, input) => {
    calls.push(backend.id);
    const script = scripts[backend.id];
    if (!script) throw new Error(`No script for ${backend.id}`);
    return script(input);
  };
  return { adapters: { openai: adapter }, calls };
}

async function run(
  options: Partial<FallbackOptions> & Pick<FallbackOptions, "backends" | "adapters">,
) {
  const events: RunEvent[] = [];
  for await (const event of runWithFallback({
    input: { messages: [{ role: "user", content: "hi" }], attachments: [] },
    env: {},
    hasCommand: () => true,
    now: () => NOW,
    ...options,
  })) {
    events.push(event);
  }
  return events;
}

const text = (events: RunEvent[]) =>
  events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");

test("the first backend that answers wins", async () => {
  const { adapters, calls } = scripted({ a: replies("from a"), b: replies("from b") });
  const events = await run({
    backends: [makeBackend({ id: "a" }), makeBackend({ id: "b" })],
    adapters,
  });
  assert.equal(text(events), "from a");
  assert.deepEqual(calls, ["a"]);
  assert.equal(events.at(-1)?.type, "done");
});

test("a limit falls back to the next backend and pauses the account until its reset", async () => {
  const ledger = new UsageLedger(":memory:");
  const accounts = new Map([
    ["one", makeAccount("one")],
    ["two", makeAccount("two")],
  ]);
  const backends = [
    makeBackend({ id: "a", account: "one" }),
    makeBackend({ id: "b", account: "two" }),
  ];
  const { adapters, calls } = scripted({
    a: fails(new BackendError("rate_limit", "Too many requests", 60_000)),
    b: replies("from b"),
  });
  const events = await run({ backends, adapters, accounts, ledger });
  assert.equal(text(events), "from b");
  assert.ok(events.some((event) => event.type === "fallback" && event.kind === "rate_limit"));
  assert.equal(ledger.headroom(makeAccount("one"), NOW).cooldownUntil, NOW + 60_000);

  // The next run skips the paused account without calling it.
  const again = await run({ backends, adapters, accounts, ledger });
  assert.equal(text(again), "from b");
  assert.deepEqual(calls, ["a", "b", "b"]);
  assert.ok(again.some((event) => event.type === "skip" && event.backend === "a"));
});

test("a prompt too long for a limit moves on without pausing the account", async () => {
  const ledger = new UsageLedger(":memory:");
  const accounts = new Map([["groq", makeAccount("groq")]]);
  const body = JSON.stringify({ error: { type: "tokens", code: "rate_limit_exceeded" } });
  const { adapters, calls } = scripted({
    a: fails(errorFromStatus(413, body)),
    b: replies("from b"),
  });
  // Another model of the same account may have a higher limit.
  const backends = [
    makeBackend({ id: "a", account: "groq" }),
    makeBackend({ id: "b", account: "groq" }),
  ];
  const events = await run({ backends, adapters, accounts, ledger });
  assert.equal(text(events), "from b");
  assert.ok(events.some((event) => event.type === "fallback" && event.kind === "rate_limit"));
  assert.equal(ledger.headroom(makeAccount("groq"), NOW).cooldownUntil, null);
  // The next prompt, which may be shorter, goes to the first one again.
  await run({ backends, adapters, accounts, ledger });
  assert.deepEqual(calls, ["a", "b", "a", "b"]);
  ledger.close();
});

test("a per-model account pauses only the model that hit its limit", async () => {
  const ledger = new UsageLedger(":memory:");
  const accounts = new Map([["agy", makeAccount("agy", { limitScope: "model" })]]);
  const { adapters } = scripted({
    a: fails(new BackendError("rate_limit", "quota reached", 5_000)),
    b: replies("ok"),
  });
  await run({
    backends: [makeBackend({ id: "a", account: "agy" }), makeBackend({ id: "b", account: "agy" })],
    adapters,
    accounts,
    ledger,
  });
  assert.equal(ledger.modelCooldown("a", NOW)?.until, NOW + 5_000);
  assert.equal(ledger.headroom(makeAccount("agy"), NOW).cooldownUntil, null);
});

test("an account over a cap you set is skipped", async () => {
  const ledger = new UsageLedger(":memory:");
  const capped = makeAccount("api", { kind: "api", limits: [{ window: "month", usd: 1 }] });
  ledger.record({
    ts: NOW - 1000,
    account: "api",
    backend: "a",
    task: "chat",
    status: "ok",
    inputTokens: 0,
    outputTokens: 0,
    usd: 1.5,
    weight: 1,
    latencyMs: 1,
    estimated: false,
  });
  const { adapters, calls } = scripted({ a: replies("a"), b: replies("b") });
  await run({
    backends: [makeBackend({ id: "a", account: "api" }), makeBackend({ id: "b" })],
    adapters,
    accounts: new Map([
      ["api", capped],
      ["main", makeAccount("main")],
    ]),
    ledger,
  });
  assert.deepEqual(calls, ["b"]);
});

test("a backend missing its key is skipped with the reason", async () => {
  const { adapters, calls } = scripted({ b: replies("b") });
  const events = await run({
    backends: [makeBackend({ id: "a", requiresEnv: ["A_KEY"] }), makeBackend({ id: "b" })],
    adapters,
  });
  assert.deepEqual(calls, ["b"]);
  assert.deepEqual(events[0], { type: "skip", backend: "a", label: "a", reason: "Set A_KEY" });
});

test("a cancel stops the run instead of falling back", async () => {
  const { adapters, calls } = scripted({
    a: fails(new BackendError("cancelled", "Request cancelled")),
    b: replies("b"),
  });
  await assert.rejects(
    run({ backends: [makeBackend({ id: "a" }), makeBackend({ id: "b" })], adapters }),
    (error: BackendError) => error.kind === "cancelled",
  );
  assert.deepEqual(calls, ["a"]);
});

test("when every backend fails, the last failure is thrown", async () => {
  const { adapters } = scripted({ a: fails(new BackendError("auth", "Bad key")) });
  await assert.rejects(
    run({ backends: [makeBackend({ id: "a" })], adapters }),
    (error: BackendError) => error.kind === "auth",
  );
});

test("a requested effort is clamped to each backend's own levels", async () => {
  const seen: (string | undefined)[] = [];
  const adapter: Adapter = async function* (backend, input) {
    seen.push(input.effort);
    if (backend.id === "a") throw new BackendError("unavailable", "down");
    yield { type: "text", text: "ok" };
  };
  await run({
    backends: [makeBackend({ id: "a", efforts: ["low", "high"] }), makeBackend({ id: "b" })],
    adapters: { openai: adapter },
    input: { messages: [{ role: "user", content: "hi" }], attachments: [], effort: "max" },
  });
  assert.deepEqual(seen, ["high", undefined]);
});

test("each call is recorded with the effort its own backend ran at", async () => {
  const ledger = new UsageLedger(":memory:");
  const { adapters } = scripted({
    a: fails(new BackendError("unavailable", "down")),
    b: fails(new BackendError("unavailable", "down")),
    c: replies("ok"),
  });
  const backends = [
    makeBackend({ id: "a", efforts: ["low", "high"] }),
    makeBackend({ id: "b" }),
    makeBackend({ id: "c", efforts: ["low", "medium"] }),
  ];
  const messages = [{ role: "user" as const, content: "hi" }];
  await run({ backends, adapters, ledger, input: { messages, attachments: [], effort: "max" } });
  await run({ backends: backends.slice(2), adapters, ledger });
  assert.deepEqual(
    ledger.recent().map((call) => [call.backend, call.effort]),
    [
      ["c", "default"],
      ["c", "medium"],
      ["b", "no-setting"],
      ["a", "high"],
    ],
  );
});

test("usage is priced and recorded without the prompt", async () => {
  const ledger = new UsageLedger(":memory:");
  const adapter: Adapter = async function* () {
    yield { type: "text", text: "hello" };
    yield { type: "usage", inputTokens: 1_000_000, outputTokens: 500_000 };
  };
  const events = await run({
    backends: [makeBackend({ id: "a", price: { input: 2, output: 10 } })],
    adapters: { openai: adapter },
    ledger,
    task: "code",
  });
  const done = events.at(-1);
  assert.equal(done?.type === "done" && done.usd, 7);
  const [call] = ledger.recent();
  assert.equal(call?.task, "code");
  assert.equal(call?.usd, 7);
  assert.ok(!JSON.stringify(call).includes("hi"));
});

test("a cancelled call is recorded with the last usage it reported, not the sum", async () => {
  const ledger = new UsageLedger(":memory:");
  const adapter: Adapter = async function* () {
    yield { type: "usage", inputTokens: 1_000_000, outputTokens: 1 };
    yield { type: "usage", inputTokens: 1_000_000, outputTokens: 500_000 };
    throw new BackendError("cancelled", "Request cancelled");
  };
  await assert.rejects(
    run({
      backends: [makeBackend({ id: "a", price: { input: 2, output: 10 } })],
      adapters: { openai: adapter },
      ledger,
    }),
    (error: BackendError) => error.kind === "cancelled",
  );
  const [call] = ledger.recent();
  assert.equal(call?.status, "cancelled");
  assert.equal(call?.outputTokens, 500_000);
  assert.equal(call?.usd, 7);
});

test("a call that reported no usage counts as unreported, not as a report of nothing", async () => {
  const ledger = new UsageLedger(":memory:");
  const job = "job";
  const recorded = async (adapter: Adapter) => {
    await run({
      backends: [makeBackend({ id: "a", price: { input: 2, output: 10 } })],
      adapters: { openai: adapter },
      ledger,
    }).catch(() => {});
    const [call] = ledger.recent(1);
    assert.ok(call);
    // The job's own totals are what `estimated` decides, so give them this call.
    ledger.record({ ...call, job, stage: call.status });
    return call;
  };

  const silent = await recorded((_backend, input) => replies("ok")(input));
  assert.equal(silent.estimated, true);
  assert.deepEqual([silent.inputTokens, silent.outputTokens, silent.usd], [0, 0, 0]);

  const cutOff = await recorded(async function* () {
    yield { type: "text", text: "half an ans" };
    throw new BackendError("cancelled", "Request cancelled");
  });
  assert.equal(cutOff.estimated, true);

  const reporting = await recorded(async function* () {
    yield { type: "text", text: "ok" };
    yield { type: "usage", inputTokens: 3, outputTokens: 2 };
  });
  assert.equal(reporting.estimated, false);
  assert.deepEqual([reporting.inputTokens, reporting.outputTokens], [3, 2]);

  const stages = ledger.jobUsage([job]);
  const total = (key: "calls" | "unreported") => stages.reduce((sum, stage) => sum + stage[key], 0);
  assert.deepEqual([total("calls"), total("unreported")], [1, 2]);
});

test("usage reported before any output does not mark a fallback as a restart", async () => {
  const down: Adapter = async function* () {
    yield { type: "usage", inputTokens: 5, outputTokens: 0 };
    throw new BackendError("unavailable", "down");
  };
  const events = await run({
    backends: [makeBackend({ id: "a" }), makeBackend({ id: "b" })],
    adapters: {
      openai: (backend, input) =>
        backend.id === "a" ? down(backend, input) : replies("ok")(input),
    },
  });
  const fallback = events.find((event) => event.type === "fallback");
  assert.equal(fallback?.type === "fallback" && fallback.restart, false);
  const done = events.at(-1);
  // The backend that answered reported none, so it must not inherit the failed one's.
  assert.equal(done?.type === "done" && done.inputTokens, 0);
});

/** Two backends, where the first runs the adapter given and the second would answer. */
function cancelling(first: Adapter, signal: AbortSignal) {
  const { adapters, calls } = scripted({
    a: (input) => first(makeBackend({ id: "a" }), input),
    b: replies("b"),
  });
  const ledger = new UsageLedger(":memory:");
  const input = { messages: [{ role: "user" as const, content: "hi" }], attachments: [], signal };
  const backends = [makeBackend({ id: "a" }), makeBackend({ id: "b" })];
  return { options: { backends, adapters, ledger, input }, calls, ledger };
}

const isCancelled = (error: unknown) => error instanceof BackendError && error.kind === "cancelled";

test("an aborted run ends as cancelled whatever its adapter does then", async () => {
  const endings: (Error | null)[] = [
    new DOMException("This operation was aborted", "AbortError"),
    new BackendError("unavailable", "Connection closed"),
    new BackendError("rate_limit", "Too many requests", 60_000),
    // Stops without an error, so its answer may be cut short.
    null,
  ];
  for (const ending of endings) {
    const abort = new AbortController();
    const { options, calls, ledger } = cancelling(async function* () {
      yield { type: "usage", inputTokens: 5, outputTokens: 1 };
      abort.abort();
      if (ending) throw ending;
    }, abort.signal);
    await assert.rejects(run(options), isCancelled);
    assert.deepEqual(calls, ["a"]);
    assert.deepEqual(
      ledger.recent().map((call) => [call.status, call.inputTokens]),
      [["cancelled", 5]],
    );
    // A limit the provider reported still holds for later runs.
    const paused = ending instanceof BackendError && ending.kind === "rate_limit";
    const until = ledger.headroom(makeAccount("main"), NOW).cooldownUntil;
    assert.equal(until, paused ? NOW + 60_000 : null);
  }
});

test("an abort between two backends starts no other one", async () => {
  // The caller aborts on the event it is given before the second backend would start.
  for (const [at, statuses] of [
    ["fallback", ["unavailable"]],
    ["second attempt", ["unavailable"]],
    ["skip", []],
  ] as const) {
    const abort = new AbortController();
    const { options, calls, ledger } = cancelling(
      (_backend, input) => fails(new BackendError("unavailable", "down"))(input),
      abort.signal,
    );
    if (at === "skip") {
      options.backends = [makeBackend({ id: "a", requiresEnv: ["A_KEY"] })];
    }
    await assert.rejects(async () => {
      for await (const event of runWithFallback({ ...options, env: {}, now: () => NOW })) {
        const second = event.type === "attempt" && event.backend === "b";
        if (event.type === at || (at === "second attempt" && second)) abort.abort();
      }
    }, isCancelled);
    assert.deepEqual(calls, at === "skip" ? [] : ["a"]);
    assert.deepEqual(
      ledger.recent().map((call) => call.status),
      statuses,
    );
  }
});

test("a run aborted before it starts calls no backend", async () => {
  const { options, calls, ledger } = cancelling(
    () => replies("a")(options.input),
    AbortSignal.abort(),
  );
  await assert.rejects(run(options), isCancelled);
  assert.deepEqual(calls, []);
  assert.deepEqual(ledger.recent(), []);
});

/** Reads a run until an event of this type, then stops, as an app that breaks out of its loop. */
async function readUntil(type: RunEvent["type"], adapter: Adapter) {
  const ledger = new UsageLedger(":memory:");
  const backend = makeBackend({ id: "a", price: { input: 2, output: 10 } });
  for await (const event of runWithFallback({
    backends: [backend, makeBackend({ id: "b" })],
    adapters: { openai: adapter },
    input: { messages: [{ role: "user", content: "hi" }], attachments: [] },
    env: {},
    now: () => NOW,
    ledger,
  })) {
    if (event.type === type) break;
  }
  return ledger;
}

test("a run the caller stops reading is recorded once with the usage reported so far", async () => {
  let closed = 0;
  const answering = (failsToClose: boolean): Adapter =>
    async function* () {
      try {
        yield { type: "usage", inputTokens: 1_000_000, outputTokens: 500_000 };
        yield { type: "session", id: "s1" };
        yield { type: "text", text: "half an" };
        yield { type: "text", text: " answer" };
      } finally {
        closed += 1;
        // eslint-disable-next-line no-unsafe-finally
        if (failsToClose) throw new Error("Could not close");
      }
    };
  for (const failsToClose of [false, true]) {
    for (const [type, status] of [
      ["session", "cancelled"],
      ["text", "partial"],
    ] as const) {
      const ledger = await readUntil(type, answering(failsToClose));
      const calls = ledger.recent();
      assert.deepEqual(
        calls.map((call) => [call.backend, call.status, call.usd, call.estimated]),
        [["a", status, 7, false]],
      );
      const [call] = calls;
      assert.ok(call);
      ledger.record({ ...call, job: "job" });
      assert.equal(ledger.jobUsage(["job"])[0]?.calls, 1);
    }
  }
  assert.equal(closed, 4);
});

test("stopping where no call is under way records nothing more", async () => {
  const answers: Adapter = (_backend, input) => replies("ok")(input);
  const down: Adapter = (_backend, input) => fails(new BackendError("unavailable", "down"))(input);
  const statuses = async (type: RunEvent["type"], adapter: Adapter) =>
    (await readUntil(type, adapter)).recent().map((call) => call.status);
  assert.deepEqual(await statuses("attempt", answers), []);
  assert.deepEqual(await statuses("done", answers), ["ok"]);
  assert.deepEqual(await statuses("fallback", down), ["unavailable"]);
});

for (const kind of ["timeout", "unavailable"] as const) {
  test(`a run that ended as ${kind} with only steps shown uses up the cap its usage passed`, async () => {
    const ledger = new UsageLedger(":memory:");
    const accounts = new Map([
      ["main", makeAccount("main", { limits: [{ window: "day", usd: 1 }] })],
    ]);
    const backends = [makeBackend({ id: "a", price: { input: 5, output: 0 } })];
    const { adapters, calls } = scripted({
      a: async function* () {
        yield { type: "step", tool: "Read", summary: "Reading files" };
        yield { type: "usage", inputTokens: 1_000_000, outputTokens: 0 };
        throw new BackendError(kind, "Failed late");
      },
    });
    const options = { backends, adapters, accounts, ledger };
    await assert.rejects(run(options), { kind });
    await assert.rejects(run(options), { message: "No backend is available" });
    assert.deepEqual(calls, ["a"]);
    ledger.close();
  });
}

test("a limit with no reset time keeps the longer pause an earlier run set", async () => {
  const hour = 3_600_000;
  for (const limitScope of ["account", "model"] as const) {
    const ledger = new UsageLedger(":memory:");
    const account = makeAccount("main", { limitScope });
    const backends = [makeBackend({ id: "a" })];
    // Both runs start before either hits the limit; the one told the reset time fails first.
    let firstFailed = () => {};
    const first = new Promise<void>((resolve) => (firstFailed = resolve));
    const hitsLimit = (wait: Promise<void>, retryAfterMs?: number) =>
      run({
        backends,
        adapters: {
          // eslint-disable-next-line require-yield
          openai: async function* () {
            await wait;
            throw new BackendError("rate_limit", "Too many requests", retryAfterMs);
          },
        },
        accounts: new Map([["main", account]]),
        ledger,
      });
    const second = assert.rejects(hitsLimit(first), { kind: "rate_limit" });
    await assert.rejects(hitsLimit(Promise.resolve(), 5 * hour), { kind: "rate_limit" });
    firstFailed();
    await second;
    const until =
      limitScope === "model"
        ? ledger.modelCooldown("a", NOW)?.until
        : ledger.headroom(account, NOW).cooldownUntil;
    assert.equal(until, NOW + 5 * hour, limitScope);
    ledger.close();
  }
});

test("a used-up live limit skips a backend only until its window resets", async () => {
  const usedUp = (resetsAt: number | null, extra: Partial<LimitUsage> = {}): LimitUsage => ({
    window: "5h",
    metric: "percent",
    used: 100,
    limit: 100,
    remaining: 0,
    resetsAt,
    ...extra,
  });
  const model = { model: "m-one" };
  const balance = usedUp(null, { window: "balance", metric: "credits" });
  const cases: [string, LimitUsage[], boolean][] = [
    ["account, reset ahead", [usedUp(NOW + 1)], false],
    ["account, no reset time", [usedUp(null)], false],
    ["account, reset now", [usedUp(NOW)], true],
    ["account, one of two reset", [usedUp(NOW - 1), usedUp(NOW + 1, { window: "week" })], false],
    // Credits are overflow, so an empty balance doesn't matter once the window is open again.
    ["account, reset with no credits", [usedUp(NOW - 1), balance], true],
    ["model, reset ahead", [usedUp(NOW + 1, model)], false],
    ["model, reset passed", [usedUp(NOW - 1, model)], true],
    [
      "model, one of two reset",
      [usedUp(NOW - 1, model), usedUp(NOW + 1, { ...model, window: "week" })],
      false,
    ],
  ];
  for (const [name, limits, runs] of cases) {
    const live = new LiveUsage({ copilot: async () => ({ limits, plan: null }) });
    const account = makeAccount("main", { liveUsage: { source: "copilot" } });
    await live.refresh([account]);
    assert.deepEqual(live.get(account).limits, limits, name);
    const { adapters, calls } = scripted({ a: replies("ok") });
    const result = run({
      backends: [makeBackend({ id: "a", model: "m-one" })],
      adapters,
      accounts: new Map([["main", account]]),
      live,
    });
    if (runs) await result;
    else await assert.rejects(result, { message: "No backend is available" }, name);
    assert.deepEqual(calls, runs ? ["a"] : [], name);
  }
});

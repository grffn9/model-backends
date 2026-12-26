import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { UsageLedger, windowStart } from "../src/usage.ts";
import type { CallRecord } from "../src/usage.ts";
import type { FailureKind } from "../src/types.ts";
import { makeAccount } from "./helpers.ts";

const NOW = Date.UTC(2026, 10, 23, 12);

// Keyed by kind, so a new one fails the typecheck until it is tested here.
const FAILURES = Object.keys({
  rate_limit: true,
  auth: true,
  unavailable: true,
  timeout: true,
  bad_request: true,
  refused: true,
  cancelled: true,
} satisfies Record<FailureKind, true>);

function call(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    ts: NOW,
    account: "main",
    backend: "b",
    task: "chat",
    status: "ok",
    inputTokens: 10,
    outputTokens: 20,
    usd: 0,
    weight: 1,
    latencyMs: 5,
    estimated: false,
    ...overrides,
  };
}

test("headroom reflects weighted requests inside the window", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main", { limits: [{ window: "5h", requests: 10 }] });
  ledger.record(call({ weight: 3 }));
  ledger.record(call({ ts: NOW - 6 * 3_600_000, weight: 5 })); // Outside the window.
  assert.equal(ledger.headroom(account, NOW).headroom, 0.7);
  ledger.close();
});

test("failed calls with no output do not consume quota", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main", { limits: [{ window: "day", requests: 2 }] });
  ledger.record(call({ status: "rate_limit", inputTokens: 0, outputTokens: 0, estimated: true }));
  ledger.record(call({ status: "partial" }));
  assert.equal(ledger.headroom(account, NOW).headroom, 0.5);
  ledger.close();
});

for (const status of FAILURES) {
  test(`a ${status} call that reported usage counts toward every cap, and sets the reset`, () => {
    const ledger = new UsageLedger(":memory:");
    const account = makeAccount("main", {
      limits: [{ window: "day", requests: 10, tokens: 100, usd: 10 }],
    });
    const stopped = NOW - 3_600_000;
    ledger.record(call({ status, ts: stopped, usd: 5 }));
    ledger.record(call({ usd: 1 }));
    assert.deepEqual(
      ledger
        .headroom(account, NOW)
        .limits.map(({ metric, used, resetsAt }) => ({ metric, used, resetsAt })),
      [
        { metric: "requests", used: 2, resetsAt: stopped + 86_400_000 },
        { metric: "tokens", used: 60, resetsAt: stopped + 86_400_000 },
        { metric: "usd", used: 6, resetsAt: stopped + 86_400_000 },
      ],
    );
    ledger.close();
  });

  test(`a ${status} call that reported no usage, or none billed, uses no quota`, () => {
    const ledger = new UsageLedger(":memory:");
    const account = makeAccount("main", {
      limits: [{ window: "day", requests: 10, tokens: 100, usd: 10 }],
    });
    const none = { status, inputTokens: 0, outputTokens: 0 };
    ledger.record(call({ ...none, estimated: true }));
    ledger.record(call(none));
    // A guess isn't a report, whatever its size.
    ledger.record(call({ status, usd: 5, estimated: true }));
    const { headroom, limits } = ledger.headroom(account, NOW);
    assert.equal(headroom, 1);
    assert.deepEqual(
      limits.map((limit) => limit.resetsAt),
      [null, null, null],
    );
    ledger.close();
  });

  test(`a job's totals cover the ${status} calls that count toward caps`, () => {
    const ledger = new UsageLedger(":memory:");
    const account = makeAccount("main", {
      limits: [{ window: "day", requests: 10, tokens: 1000 }],
    });
    const none = { status, job: "j", inputTokens: 0, outputTokens: 0 };
    ledger.record(call({ status, job: "j", costUsd: 2 }));
    // Billed in credits or dollars alone.
    ledger.record(call({ ...none, credits: 3 }));
    ledger.record(call({ ...none, costUsd: 1 }));
    ledger.record(call(none));
    const [usage] = ledger.jobUsage(["j"]);
    assert.ok(usage);
    const { calls, unreported, inputTokens, outputTokens, costUsd, credits } = usage;
    assert.deepEqual(
      { calls, unreported, inputTokens, outputTokens, costUsd, credits },
      { calls: 3, unreported: 0, inputTokens: 10, outputTokens: 20, costUsd: 3, credits: 3 },
    );
    assert.deepEqual(
      ledger.headroom(account, NOW).limits.map((limit) => limit.used),
      [calls, inputTokens + outputTokens],
    );
    ledger.close();
  });
}

test("the tightest limit sets headroom, across requests, tokens and dollars", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main", {
    limits: [
      { window: "day", requests: 100 },
      { window: "month", usd: 1, tokens: 1000 },
    ],
  });
  ledger.record(call({ usd: 0.9, inputTokens: 100, outputTokens: 100 }));
  const usage = ledger.headroom(account, NOW);
  assert.ok(Math.abs(usage.headroom - 0.1) < 1e-9);
  assert.equal(usage.limits.length, 3);
  ledger.close();
});

test("monthly limits reset on the first of the month", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main", { limits: [{ window: "month", requests: 2 }] });
  ledger.record(call({ ts: Date.UTC(2026, 9, 31, 23) }));
  ledger.record(call({ ts: Date.UTC(2026, 10, 1, 1) }));
  const usage = ledger.headroom(account, NOW);
  assert.equal(usage.headroom, 0.5);
  assert.equal(usage.limits[0]?.resetsAt, Date.UTC(2026, 11, 1));
  assert.equal(windowStart("month", NOW), Date.UTC(2026, 10, 1));
  ledger.close();
});

test("a model's own pause lasts until it expires, survives a restart and can be cleared", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-ledger-"));
  const file = path.join(folder, "usage.sqlite");
  try {
    const ledger = new UsageLedger(file);
    ledger.setModelCooldown("agy-flash", NOW + 1000, "Provider limit reached");
    ledger.close();

    const reopened = new UsageLedger(file);
    assert.deepEqual(reopened.modelCooldown("agy-flash", NOW), {
      until: NOW + 1000,
      reason: "Provider limit reached",
    });
    assert.equal(reopened.modelCooldown("agy-flash", NOW + 2000), null);
    assert.equal(reopened.modelCooldown("agy-opus", NOW), null);
    assert.equal(reopened.headroom(makeAccount("main"), NOW).cooldownUntil, null);
    reopened.clearModelCooldowns(["agy-flash"]);
    assert.equal(reopened.modelCooldown("agy-flash", NOW), null);
    reopened.close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("cooldowns apply until they expire and can be cleared", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main");
  ledger.setCooldown("main", NOW + 1000, "Provider limit reached");
  assert.equal(ledger.headroom(account, NOW).cooldownUntil, NOW + 1000);
  assert.equal(ledger.headroom(account, NOW + 2000).cooldownUntil, null);
  ledger.clearCooldown("main");
  assert.equal(ledger.headroom(account, NOW).cooldownUntil, null);
  ledger.close();
});

test("extending a pause only lengthens it, while setting one replaces it", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main");
  const paused = () => {
    const { cooldownUntil, cooldownReason } = ledger.headroom(account, NOW);
    return [cooldownUntil, cooldownReason];
  };
  const pausedModel = () => {
    const model = ledger.modelCooldown("main", NOW);
    return [model?.until, model?.reason];
  };
  const both = (change: "set" | "extend", ms: number, reason: string) => {
    ledger[`${change}Cooldown`]("main", NOW + ms, reason);
    ledger[`${change}ModelCooldown`]("main", NOW + ms, reason);
  };
  for (const [change, ms, reason, expected] of [
    ["extend", 2000, "first", [NOW + 2000, "first"]],
    ["extend", 1000, "shorter", [NOW + 2000, "first"]],
    ["extend", 3000, "longer", [NOW + 3000, "longer"]],
    ["set", 500, "replaced", [NOW + 500, "replaced"]],
  ] as const) {
    both(change, ms, reason);
    assert.deepEqual(paused(), expected);
    assert.deepEqual(pausedModel(), expected);
  }
  ledger.close();
});

test("usage details, job and stage are kept and read back", () => {
  const ledger = new UsageLedger(":memory:");
  ledger.record(
    call({
      inputTokens: 100,
      cachedInputTokens: 60,
      cacheWriteTokens: 30,
      outputTokens: 20,
      reasoningTokens: 5,
      costUsd: 0.01,
      credits: 1.5,
      job: "build:a/b#1",
      stage: "build",
    }),
  );
  ledger.record(call());
  const [plain, detailed] = ledger.recent(2);
  assert.deepEqual(detailed, {
    ...call(),
    inputTokens: 100,
    cachedInputTokens: 60,
    cacheWriteTokens: 30,
    outputTokens: 20,
    reasoningTokens: 5,
    costUsd: 0.01,
    credits: 1.5,
    job: "build:a/b#1",
    stage: "build",
  });
  // Details a call didn't report stay unknown rather than zero.
  assert.deepEqual(plain, call());
  ledger.close();
});

test("a job's usage sums by stage, from reported calls only, counting the ones that reported none", () => {
  const ledger = new UsageLedger(":memory:");
  const job = "build:a/b#1";
  ledger.record(call({ job, stage: "build", inputTokens: 100, cachedInputTokens: 40, costUsd: 1 }));
  ledger.record(call({ job, stage: "build", inputTokens: 50, outputTokens: 5, credits: 2 }));
  ledger.record(call({ job, stage: "build", estimated: true, inputTokens: 999 }));
  // Stopped with nothing reported: it may have cost something, so it counts as unreported.
  ledger.record(call({ job, stage: "goal check", status: "timeout", estimated: true }));
  // Turned away before it ran: it used nothing.
  ledger.record(call({ job, stage: "goal check", status: "rate_limit", estimated: true }));
  ledger.record(call({ job: "app:x", stage: "plan", inputTokens: 7 }));
  ledger.record(call({ inputTokens: 1000 }));

  const rows = ledger.jobUsage([job]);
  assert.deepEqual(rows, [
    {
      job,
      stage: "build",
      calls: 2,
      unreported: 1,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheWriteTokens: 0,
      outputTokens: 25,
      reasoningTokens: 0,
      costUsd: 1,
      credits: 2,
    },
    {
      job,
      stage: "goal check",
      calls: 0,
      unreported: 1,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      costUsd: null,
      credits: null,
    },
  ]);
  assert.deepEqual(
    ledger.jobUsage().map((row) => `${row.job} ${row.stage}`),
    [`app:x plan`, `${job} build`, `${job} goal check`],
  );
  assert.deepEqual(ledger.jobUsage([]), []);
  ledger.close();
});

test("a call's effort is kept, and one recorded without it has none", () => {
  const ledger = new UsageLedger(":memory:");
  ledger.record(call({ effort: "xhigh" }));
  ledger.record(call({ effort: "default" }));
  ledger.record(call({ effort: "no-setting" }));
  ledger.record(call());
  const calls = ledger.recent();
  assert.deepEqual(calls[0], call());
  assert.deepEqual(
    calls.map((each) => each.effort),
    [undefined, "no-setting", "default", "xhigh"],
  );
  ledger.close();
});

/** A ledger as 0.11.0, the last version without efforts, left it. */
function ledgerWithoutEffort(file: string): DatabaseSync {
  new UsageLedger(file).close();
  const old = new DatabaseSync(file, { timeout: 5_000 });
  old.exec("ALTER TABLE calls DROP COLUMN effort");
  return old;
}

/** How 0.11.0 adds a call: it names its columns, and knows nothing of effort. */
const OLD_INSERT = `INSERT INTO calls (ts, account, backend, task, status, input_tokens,
  output_tokens, usd, weight, latency_ms, estimated, cached_input_tokens, cache_write_tokens,
  reasoning_tokens, cost_usd, credits, job, stage)
  VALUES (?, 'main', 'b', 'chat', 'ok', 10, 20, 0, 1, 5, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`;

test("an older version can go on using a ledger that gained efforts", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-ledger-"));
  const file = path.join(folder, "usage.db");
  try {
    const old = ledgerWithoutEffort(file);
    old.prepare(OLD_INSERT).run(NOW);
    const ledger = new UsageLedger(file);
    ledger.record(call({ effort: "high" }));
    old.prepare(OLD_INSERT).run(NOW);
    old.close();
    const calls = ledger.recent();
    ledger.close();
    assert.deepEqual(calls, [call(), call({ effort: "high" }), call()]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("processes that open an old ledger at once all upgrade it and keep every call", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-ledger-"));
  const file = path.join(folder, "usage.db");
  try {
    const old = ledgerWithoutEffort(file);
    old.prepare(OLD_INSERT).run(NOW);
    const script = path.join(folder, "open.mjs");
    const usage = pathToFileURL(path.join(import.meta.dirname, "..", "src", "usage.ts")).href;
    writeFileSync(
      script,
      `import { UsageLedger } from ${JSON.stringify(usage)};
       process.stdout.write("ready");
       process.stdin.once("data", () => {
         const ledger = new UsageLedger(process.argv[2]);
         ledger.record(${JSON.stringify(call({ effort: "low" }))});
         ledger.close();
         process.exit();
       });`,
    );
    const children = [1, 2, 3, 4].map(() => {
      const child = spawn(process.execPath, [script, file]);
      let errors = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors += chunk));
      return { child, exit: once(child, "close").then(([code]) => ({ code, errors })) };
    });
    await Promise.all(children.map(({ child }) => once(child.stdout, "data")));
    // Held until every process is trying, so they all find the column missing.
    old.exec("BEGIN IMMEDIATE");
    for (const { child } of children) child.stdin.write("go");
    await new Promise((resolve) => setTimeout(resolve, 300));
    old.exec("COMMIT");
    old.close();
    const results = await Promise.all(children.map(({ exit }) => exit));
    const ledger = new UsageLedger(file);
    const efforts = ledger.recent().map((each) => each.effort);
    ledger.close();
    for (const { code, errors } of results) assert.equal(code, 0, errors);
    assert.deepEqual(efforts, ["low", "low", "low", "low", undefined]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a ledger from before the details gains them and keeps its calls", () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-ledger-"));
  const file = path.join(folder, "usage.db");
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE calls (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, account TEXT NOT NULL, backend TEXT NOT NULL,
      task TEXT NOT NULL, status TEXT NOT NULL, input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL, usd REAL NOT NULL, weight REAL NOT NULL,
      latency_ms INTEGER NOT NULL, estimated INTEGER NOT NULL)`);
    old
      .prepare("INSERT INTO calls VALUES (1, ?, 'main', 'b', 'chat', 'ok', 10, 20, 0, 1, 5, 0)")
      .run(NOW);
    old.close();

    const ledger = new UsageLedger(file);
    ledger.record(call({ job: "app:x", stage: "plan", cachedInputTokens: 3 }));
    const [added, kept] = ledger.recent(2);
    assert.deepEqual(kept, call());
    assert.equal(added?.cachedInputTokens, 3);
    ledger.close();
    // Opening it again finds the columns already there.
    new UsageLedger(file).close();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a used-up rolling cap resets when enough calls have left it, for each metric", () => {
  const ledger = new UsageLedger(":memory:");
  const account = makeAccount("main", {
    limits: [{ window: "hour", requests: 2, tokens: 100, usd: 50 }],
  });
  const minute = 60_000;
  const hour = 60 * minute;
  ledger.record(call({ ts: NOW, inputTokens: 1, outputTokens: 0, usd: 1 }));
  ledger.record(call({ ts: NOW + 50 * minute, inputTokens: 100, outputTokens: 0, usd: 1 }));
  const resets = ledger
    .headroom(account, NOW + 52 * minute)
    .limits.map(({ metric, resetsAt }) => [metric, resetsAt]);
  assert.deepEqual(resets, [
    ["requests", NOW + hour],
    ["tokens", NOW + 50 * minute + hour], // The first call leaving still leaves 100 of 100.
    ["usd", NOW + hour],
  ]);
  ledger.close();
});

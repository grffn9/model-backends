import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CallEffort } from "./effort.ts";
import type { Account, AccountHeadroom, LimitUsage, LimitWindow } from "./types.ts";

const ROLLING_MS: Record<Exclude<LimitWindow, "month">, number> = {
  minute: 60_000,
  hour: 3_600_000,
  "5h": 18_000_000,
  day: 86_400_000,
  week: 604_800_000,
};

/** How long to wait for another process that is writing to the same file. */
const BUSY_MS = 5_000;

/**
 * Calls whose reported usage counts, toward caps and in a job's totals alike. A failed call of any
 * kind is one if its provider reported some usage: with none reported, or zeros, it used no quota.
 */
const REPORTED = `(estimated = 0 AND (status IN ('ok','partial')
  OR input_tokens + output_tokens > 0 OR usd > 0 OR cost_usd > 0 OR credits > 0))`;
/** Calls that count toward caps, as a request too. One that answered counts even if unreported. */
const COUNTED = `(status IN ('ok','partial') OR ${REPORTED})`;
/** Calls that reported nothing but may have used quota: one cut off can be billed for its use. */
const UNREPORTED = "(estimated = 1 AND status IN ('ok','partial','cancelled','timeout'))";

export interface CallRecord {
  ts: number;
  account: string;
  backend: string;
  task: string;
  status: string;
  /** All input tokens, the cache included. */
  inputTokens: number;
  /** All output tokens, reasoning included. */
  outputTokens: number;
  usd: number;
  weight: number;
  latencyMs: number;
  /** The tokens are a guess, since the provider reported none. */
  estimated: boolean;
  /** Details the provider reported, as in TokenUsage. Unset when it didn't give them. */
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** The cost the provider or CLI put on the call, apart from usd, which is what counts. */
  costUsd?: number;
  credits?: number;
  /**
   * What the call was for, chosen by the app, such as one build it runs, and the part of that it
   * was, such as "plan". Labels only: never prompt text.
   */
  job?: string;
  stage?: string;
  /**
   * The effort the call ran at, from callEffort. Record what the adapter was given, not what was
   * first asked for. Unset when it wasn't recorded, as for calls made before 0.12.0.
   */
  effort?: CallEffort;
}

/** One stage of one job: what its calls reported, summed. */
export interface JobUsage {
  job: string;
  stage: string;
  /** Calls that reported their usage, failed ones that used some included. The sums cover these. */
  calls: number;
  /** Calls that used quota, or may have, and reported nothing, so they aren't in the sums. */
  unreported: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** Summed over the calls that reported one; null when none did. */
  costUsd: number | null;
  credits: number | null;
}

/** Columns added after the first release, so a ledger from before gains them when opened. */
const ADDED_COLUMNS: [string, string][] = [
  ["cached_input_tokens", "INTEGER"],
  ["cache_write_tokens", "INTEGER"],
  ["reasoning_tokens", "INTEGER"],
  ["cost_usd", "REAL"],
  ["credits", "REAL"],
  ["job", "TEXT"],
  ["stage", "TEXT"],
  ["effort", "TEXT"],
];

interface CallRow extends Omit<
  CallRecord,
  | "estimated"
  | "cachedInputTokens"
  | "cacheWriteTokens"
  | "reasoningTokens"
  | "costUsd"
  | "credits"
  | "job"
  | "stage"
  | "effort"
> {
  estimated: number;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  costUsd: number | null;
  credits: number | null;
  job: string | null;
  stage: string | null;
  effort: CallEffort | null;
}

const OPTIONAL = [
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "costUsd",
  "credits",
  "job",
  "stage",
  "effort",
] as const;

function fromRow(row: CallRow): CallRecord {
  const { estimated, ...rest } = row;
  const call: CallRecord = { ...rest, estimated: estimated === 1 } as CallRecord;
  for (const key of OPTIONAL) {
    if (row[key] === null) delete call[key];
  }
  return call;
}

const round = (value: number | undefined) => (value === undefined ? null : Math.round(value));

interface WindowRow {
  requests: number | null;
  tokens: number | null;
  usd: number | null;
  oldest: number | null;
}

export function windowStart(window: LimitWindow, now: number): number {
  if (window === "month") {
    const date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  }
  return now - ROLLING_MS[window];
}

function windowReset(window: LimitWindow, now: number, oldest: number | null): number | null {
  if (window === "month") {
    const date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
  }
  return oldest === null ? null : oldest + ROLLING_MS[window];
}

export class UsageLedger {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file, { timeout: BUSY_MS });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS calls (
        id INTEGER PRIMARY KEY,
        ts INTEGER NOT NULL,
        account TEXT NOT NULL,
        backend TEXT NOT NULL,
        task TEXT NOT NULL,
        status TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        usd REAL NOT NULL,
        weight REAL NOT NULL,
        latency_ms INTEGER NOT NULL,
        estimated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS calls_account_ts ON calls (account, ts);
      CREATE TABLE IF NOT EXISTS cooldowns (
        account TEXT PRIMARY KEY,
        until INTEGER NOT NULL,
        reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_cooldowns (
        backend TEXT PRIMARY KEY,
        until INTEGER NOT NULL,
        reason TEXT NOT NULL
      );
    `);
    if (this.missingColumns().length) this.addMissingColumns();
    this.db.exec("CREATE INDEX IF NOT EXISTS calls_job ON calls (job, stage)");
  }

  private missingColumns(): [string, string][] {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(calls)").all() as { name: string }[]).map(
        (column) => column.name,
      ),
    );
    return ADDED_COLUMNS.filter(([name]) => !columns.has(name));
  }

  /**
   * Upgrades the table in place. The columns can be null, so an older version can still use the
   * file. The write lock comes before the check, so of two processes upgrading it at once, the
   * second sees what the first added.
   */
  private addMissingColumns(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [name, type] of this.missingColumns()) {
        this.db.exec(`ALTER TABLE calls ADD COLUMN ${name} ${type}`);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  record(call: CallRecord): void {
    this.db
      .prepare(
        `INSERT INTO calls
          (ts, account, backend, task, status, input_tokens, output_tokens, usd, weight,
           latency_ms, estimated, cached_input_tokens, cache_write_tokens, reasoning_tokens,
           cost_usd, credits, job, stage, effort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        call.ts,
        call.account,
        call.backend,
        call.task,
        call.status,
        Math.round(call.inputTokens),
        Math.round(call.outputTokens),
        call.usd,
        call.weight,
        Math.round(call.latencyMs),
        call.estimated ? 1 : 0,
        round(call.cachedInputTokens),
        round(call.cacheWriteTokens),
        round(call.reasoningTokens),
        call.costUsd ?? null,
        call.credits ?? null,
        call.job ?? null,
        call.stage ?? null,
        call.effort ?? null,
      );
  }

  /** Pauses an account, replacing any pause it has. */
  setCooldown(account: string, until: number, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO cooldowns (account, until, reason) VALUES (?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
      )
      .run(account, until, reason);
  }

  /** Pauses an account unless it is already paused for at least as long. */
  extendCooldown(account: string, until: number, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO cooldowns (account, until, reason) VALUES (?, ?, ?)
         ON CONFLICT (account) DO UPDATE SET until = excluded.until, reason = excluded.reason
         WHERE excluded.until > cooldowns.until`,
      )
      .run(account, until, reason);
  }

  clearCooldown(account: string): void {
    this.db.prepare("DELETE FROM cooldowns WHERE account = ?").run(account);
  }

  /**
   * Pauses one backend's model, for providers that keep a separate quota per model. Replaces any
   * pause it has.
   */
  setModelCooldown(backend: string, until: number, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO model_cooldowns (backend, until, reason) VALUES (?, ?, ?)
         ON CONFLICT (backend) DO UPDATE SET until = excluded.until, reason = excluded.reason`,
      )
      .run(backend, until, reason);
  }

  /** Pauses one backend's model unless it is already paused for at least as long. */
  extendModelCooldown(backend: string, until: number, reason: string): void {
    this.db
      .prepare(
        `INSERT INTO model_cooldowns (backend, until, reason) VALUES (?, ?, ?)
         ON CONFLICT (backend) DO UPDATE SET until = excluded.until, reason = excluded.reason
         WHERE excluded.until > model_cooldowns.until`,
      )
      .run(backend, until, reason);
  }

  modelCooldown(
    backend: string,
    now: number = Date.now(),
  ): { until: number; reason: string } | null {
    const row = this.db
      .prepare("SELECT until, reason FROM model_cooldowns WHERE backend = ? AND until > ?")
      .get(backend, now) as { until: number; reason: string } | undefined;
    return row ? { until: row.until, reason: row.reason } : null;
  }

  clearModelCooldowns(backends: string[]): void {
    const statement = this.db.prepare("DELETE FROM model_cooldowns WHERE backend = ?");
    for (const backend of backends) statement.run(backend);
  }

  headroom(account: Account, now: number = Date.now()): AccountHeadroom {
    const query = this.db.prepare(
      `SELECT SUM(weight) AS requests, SUM(input_tokens + output_tokens) AS tokens,
              SUM(usd) AS usd, MIN(ts) AS oldest
       FROM calls WHERE account = ? AND ts >= ? AND ${COUNTED}`,
    );
    const limits: LimitUsage[] = [];
    for (const rule of account.limits) {
      const row = query.get(account.id, windowStart(rule.window, now)) as unknown as WindowRow;
      for (const metric of ["requests", "tokens", "usd"] as const) {
        const limit = rule[metric];
        if (limit === undefined) continue;
        const used = row[metric] ?? 0;
        limits.push({
          window: rule.window,
          metric,
          used,
          limit,
          remaining: Math.max(0, 1 - used / limit),
          resetsAt:
            used >= limit && rule.window !== "month"
              ? this.freedAt(account.id, rule.window, metric, used - limit, now)
              : windowReset(rule.window, now, row.oldest),
        });
      }
    }

    const cooldown = this.db
      .prepare("SELECT until, reason FROM cooldowns WHERE account = ? AND until > ?")
      .get(account.id, now) as { until: number; reason: string } | undefined;

    return {
      account: account.id,
      headroom: limits.length ? Math.min(...limits.map((limit) => limit.remaining)) : 1,
      limits,
      cooldownUntil: cooldown?.until ?? null,
      cooldownReason: cooldown?.reason ?? null,
    };
  }

  /** When enough calls have left a rolling window to bring a used-up cap below its limit. */
  private freedAt(
    account: string,
    window: Exclude<LimitWindow, "month">,
    metric: "requests" | "tokens" | "usd",
    over: number,
    now: number,
  ): number | null {
    const amount = { requests: "weight", tokens: "input_tokens + output_tokens", usd: "usd" };
    const calls = this.db
      .prepare(
        `SELECT ts, ${amount[metric]} AS amount FROM calls
         WHERE account = ? AND ts >= ? AND ${COUNTED} ORDER BY ts`,
      )
      .all(account, windowStart(window, now)) as unknown as { ts: number; amount: number }[];
    let left = 0;
    for (const call of calls) {
      left += call.amount;
      if (left > over) return call.ts + ROLLING_MS[window];
    }
    return windowReset(window, now, calls.at(-1)?.ts ?? null);
  }

  recent(limit = 20): CallRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ts, account, backend, task, status, input_tokens AS inputTokens,
                output_tokens AS outputTokens, usd, weight, latency_ms AS latencyMs, estimated,
                cached_input_tokens AS cachedInputTokens, cache_write_tokens AS cacheWriteTokens,
                reasoning_tokens AS reasoningTokens, cost_usd AS costUsd, credits, job, stage,
                effort
         FROM calls ORDER BY id DESC LIMIT ?`,
      )
      .all(limit) as unknown as CallRow[];
    return rows.map(fromRow);
  }

  /**
   * What each job's calls reported, by stage, for the jobs named or, with none named, every job.
   * Only calls that reported their usage are summed; ones that may have used quota
   * without reporting it are counted as unreported.
   */
  jobUsage(jobs?: string[]): JobUsage[] {
    if (jobs && !jobs.length) return [];
    const sum = (column: string) => `COALESCE(SUM(CASE WHEN ${REPORTED} THEN ${column} END), 0)`;
    return this.db
      .prepare(
        `SELECT job, COALESCE(stage, '') AS stage,
                SUM(CASE WHEN ${REPORTED} THEN 1 ELSE 0 END) AS calls,
                SUM(CASE WHEN ${UNREPORTED} THEN 1 ELSE 0 END) AS unreported,
                ${sum("input_tokens")} AS inputTokens,
                ${sum("cached_input_tokens")} AS cachedInputTokens,
                ${sum("cache_write_tokens")} AS cacheWriteTokens,
                ${sum("output_tokens")} AS outputTokens,
                ${sum("reasoning_tokens")} AS reasoningTokens,
                SUM(CASE WHEN ${REPORTED} THEN cost_usd END) AS costUsd,
                SUM(CASE WHEN ${REPORTED} THEN credits END) AS credits
         FROM calls
         WHERE job IS NOT NULL ${jobs ? `AND job IN (${jobs.map(() => "?").join(", ")})` : ""}
         GROUP BY job, COALESCE(stage, '')
         HAVING calls > 0 OR unreported > 0
         ORDER BY job, stage`,
      )
      .all(...(jobs ?? []))
      .map((row) => ({ ...row }) as unknown as JobUsage);
  }

  close(): void {
    this.db.close();
  }
}

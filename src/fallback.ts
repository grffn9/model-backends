import { checkBackend, findCommand, lookupOnce } from "./availability.ts";
import { callEffort, nearestEffort } from "./effort.ts";
import { modelHeadroom, providerHeadroom } from "./live-usage.ts";
import type { LiveUsage } from "./live-usage.ts";
import { keysInUse, redactError, redactKeys } from "./redact.ts";
import { BackendError } from "./types.ts";
import type {
  Account,
  Adapter,
  Backend,
  Effort,
  FailureKind,
  GenerateInput,
  LimitUsage,
  OutputEvent,
  SessionEvent,
  StepEvent,
  TokenUsage,
} from "./types.ts";
import type { UsageLedger } from "./usage.ts";

type Env = Record<string, string | undefined>;

/** How long a limit pauses an account or model when the provider gives no reset time. */
const DEFAULT_COOLDOWN_MS = 15 * 60_000;

export type RunEvent =
  | { type: "attempt"; backend: string; label: string }
  | { type: "skip"; backend: string; label: string; reason: string }
  | {
      type: "fallback";
      from: string;
      kind: FailureKind;
      reason: string;
      /** Text from the failed backend was already sent; the next one answers in full. */
      restart: boolean;
    }
  | StepEvent
  | SessionEvent
  | { type: "text"; text: string }
  | { type: "image"; mime: string; data: string }
  | {
      type: "done";
      backend: string;
      label: string;
      inputTokens: number;
      outputTokens: number;
      usd: number;
      latencyMs: number;
    };

export interface FallbackOptions {
  /** Tried in this order. */
  backends: Backend[];
  adapters: Record<string, Adapter>;
  input: Omit<GenerateInput, "signal"> & { signal?: AbortSignal };
  /** With accounts, backends over a cap you set or on cooldown are skipped. */
  accounts?: Map<string, Account>;
  /** Records each call (never the prompt) and remembers limit cooldowns between runs. */
  ledger?: UsageLedger;
  /** The provider's real usage. A used-up account or model is skipped. */
  live?: LiveUsage;
  /** A label for the ledger's task column, such as "chat". Never prompt text. */
  task?: string;
  env?: Env;
  hasCommand?: (command: string) => boolean;
  now?: () => number;
}

/** The counts of a call whose provider reported no usage. */
const NOTHING_REPORTED: TokenUsage = { inputTokens: 0, outputTokens: 0 };

/** Failures worth trying the next backend for. A cancel stops the run. */
const FALLS_BACK: ReadonlySet<FailureKind> = new Set([
  "rate_limit",
  "auth",
  "unavailable",
  "timeout",
  "bad_request",
  "refused",
]);

/**
 * A reading can outlive a window, which is full again once its reset time passes. It is kept, not
 * dropped, since an account with no windows is judged by its credit balance.
 */
function sinceReset(limit: LimitUsage, now: number): LimitUsage {
  const reset = limit.resetsAt !== null && limit.resetsAt <= now;
  return reset ? { ...limit, used: 0, remaining: 1 } : limit;
}

function skipReason(backend: Backend, options: FallbackOptions, now: number): string | null {
  const account = options.accounts?.get(backend.account);
  if (options.ledger) {
    const model = options.ledger.modelCooldown(backend.id, now);
    if (model) return model.reason;
    if (account) {
      const headroom = options.ledger.headroom(account, now);
      if (headroom.cooldownUntil !== null) return headroom.cooldownReason ?? "Paused";
      if (headroom.limits.length && headroom.headroom <= 0)
        return "Your cap for this account is used up";
    }
  }
  if (account && options.live) {
    const limits = options.live.get(account).limits?.map((limit) => sinceReset(limit, now));
    if (limits) {
      if (providerHeadroom(limits) <= 0) return "The provider reports no usage left";
      const own = modelHeadroom(limits, backend.model);
      if (own && own.remaining <= 0) return "The provider reports no usage left for this model";
    }
  }
  return null;
}

/**
 * Runs a prompt on the first backend that can take it, falling back to the next on a limit,
 * a sign-in problem or an outage. A limit pauses the account (or, for limitScope "model", the
 * model) until the provider's reset time, so later runs skip it too.
 *
 * Aborting the signal ends the run as cancelled. A caller can also just stop reading: the call
 * under way is closed and recorded with the usage it had reported.
 */
export async function* runWithFallback(options: FallbackOptions): AsyncGenerator<RunEvent> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const hasCommand = lookupOnce(
    options.hasCommand ?? ((command) => findCommand(command, env) !== null),
  );
  const signal = options.input.signal ?? new AbortController().signal;
  let input: GenerateInput = { ...options.input, signal };
  let lastError: BackendError | null = null;

  for (const backend of options.backends) {
    if (signal.aborted) throw cancelled();
    const check = checkBackend(backend, env, hasCommand);
    const reason = check.available ? skipReason(backend, options, now()) : check.reason;
    const adapter = options.adapters[backend.adapter];
    // Built-in adapters leave their keys out already. An app's own may read them from either.
    const keys = [...keysInUse(backend, env), ...keysInUse(backend)];
    if (reason || !adapter) {
      // A pause an earlier version stored may still name the key.
      const why = reason ? redactKeys(reason, keys) : `No adapter named ${backend.adapter}`;
      yield { type: "skip", backend: backend.id, label: backend.label, reason: why };
      input = forOtherBackends(input);
      continue;
    }

    yield { type: "attempt", backend: backend.id, label: backend.label };
    // The caller may have aborted while it held that event.
    if (signal.aborted) throw cancelled();
    const started = now();
    let sent = false;
    // True while the caller holds an event. If it stops reading, the code after the yield never runs.
    let held = false;
    let usage: TokenUsage | null = null;
    // Each backend gets the level nearest the one asked for, or none if it takes no setting.
    const effort = input.effort && nearestEffort(backend, input.effort);
    try {
      const request = { ...input, effort };
      for await (const event of adapter(backend, request) as AsyncIterable<OutputEvent>) {
        if (event.type === "usage") {
          usage = countsOf(event);
          continue;
        }
        if (event.type === "text" || event.type === "image") sent = true;
        held = true;
        yield event;
        held = false;
      }
      // An adapter may stop on an abort without an error, leaving its answer cut short.
      if (signal.aborted) throw cancelled();
    } catch (error) {
      // The caller has gone and the adapter failed to close, so there is no one to tell.
      if (held) return;
      const thrown = redactError(
        error instanceof BackendError
          ? error
          : new BackendError("unavailable", error instanceof Error ? error.message : "Failed"),
        keys,
      );
      const failure = signal.aborted && thrown.kind !== "cancelled" ? cancelled() : thrown;
      record(options, backend, effort, sent ? "partial" : failure.kind, usage, now() - started);
      // A limit the provider reported holds for later runs, even if this one was cancelled.
      if (thrown.kind === "rate_limit") pause(options, backend, thrown, now());
      if (!FALLS_BACK.has(failure.kind)) throw failure;
      lastError = failure;
      input = forOtherBackends(input);
      yield {
        type: "fallback",
        from: backend.id,
        kind: failure.kind,
        reason: failure.message,
        restart: sent,
      };
      continue;
    } finally {
      if (held) {
        record(options, backend, effort, sent ? "partial" : "cancelled", usage, now() - started);
      }
    }

    const latencyMs = now() - started;
    record(options, backend, effort, "ok", usage, latencyMs);
    const { inputTokens, outputTokens } = usage ?? NOTHING_REPORTED;
    const usd = (inputTokens * backend.price.input + outputTokens * backend.price.output) / 1e6;
    yield {
      type: "done",
      backend: backend.id,
      label: backend.label,
      inputTokens,
      outputTokens,
      usd,
      latencyMs,
    };
    return;
  }

  if (signal.aborted) throw cancelled();
  throw lastError ?? new BackendError("unavailable", "No backend is available");
}

function cancelled(): BackendError {
  return new BackendError("cancelled", "Request cancelled");
}

/** A usage event's counts, without its type. */
function countsOf(event: Extract<OutputEvent, { type: "usage" }>): TokenUsage {
  const counts: TokenUsage & { type?: string } = { ...event };
  delete counts.type;
  return counts;
}

/**
 * The input for the backends after the first: a session's id belongs to the backend that kept it,
 * the first one, so another starts a session of its own.
 */
function forOtherBackends(input: GenerateInput): GenerateInput {
  return input.session?.id ? { ...input, session: {} } : input;
}

/** Records a call. With no usage reported it is marked estimated, so its zeros aren't a report. */
function record(
  options: FallbackOptions,
  backend: Backend,
  effort: Effort | undefined,
  status: string,
  reported: TokenUsage | null,
  latencyMs: number,
): void {
  const usage = reported ?? NOTHING_REPORTED;
  options.ledger?.record({
    ts: (options.now ?? Date.now)(),
    account: backend.account,
    backend: backend.id,
    task: options.task ?? "chat",
    status,
    ...usage,
    usd:
      (usage.inputTokens * backend.price.input + usage.outputTokens * backend.price.output) / 1e6,
    weight: 1,
    latencyMs,
    estimated: reported === null,
    effort: callEffort(backend, effort),
  });
}

/** Never shortens a pause: a run that ends later may have been given a sooner reset, or none. */
function pause(options: FallbackOptions, backend: Backend, failure: BackendError, now: number) {
  if (!options.ledger) return;
  const until = now + (failure.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
  const reason = `Limit reached: ${failure.message}`;
  if (options.accounts?.get(backend.account)?.limitScope === "model") {
    options.ledger.extendModelCooldown(backend.id, until, reason);
  } else {
    options.ledger.extendCooldown(backend.account, until, reason);
  }
}

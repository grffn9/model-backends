import { redactKeys } from "../redact.ts";
import { BackendError } from "../types.ts";
import type { FailureKind } from "../types.ts";

export function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** The kind of failure an HTTP error status stands for. */
export function kindOfStatus(status: number): FailureKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 402 || status === 429) return "rate_limit";
  if (status === 404 || status === 408 || status >= 500) return "unavailable";
  return "bad_request";
}

const shorten = (detail: string): string => detail.replace(/\s+/g, " ").slice(0, 300);

/** The error a host sends inside a stream, once its HTTP status has already said 200. */
export interface StreamError {
  code?: number | string | null;
  status?: number | string | null;
  type?: string | null;
  message?: string;
  /** Sent by OpenRouter. https://openrouter.ai/docs/api/reference/errors-and-debugging */
  metadata?: {
    error_type?: unknown;
    /** Why moderation flagged the prompt, which flagged_input beside it quotes. */
    reasons?: unknown;
    /** What a guardrail found in the prompt. */
    patterns?: unknown;
    /** The budget or limit that is spent, and when it resets: null for one that never does. */
    limit_source?: unknown;
    resets_at?: unknown;
  } | null;
}

/**
 * The names OpenAI gives the failures it answers with a 429.
 * https://developers.openai.com/api/docs/guides/error-codes
 */
const LIMIT_NAMES: readonly unknown[] = [
  "rate_limit_exceeded",
  "rate_limit_error",
  "slow_down",
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
];

const namesLimit = ({ code, type }: StreamError): boolean =>
  [code, type].some((name) => LIMIT_NAMES.includes(name));

/** The HTTP status an error event names. A host's own numbering, such as 1302, isn't one. */
function statusOf(error: StreamError): number | undefined {
  const { code, status } = error;
  const named = [code, status].map(Number).find((n) => Number.isInteger(n) && n >= 400 && n < 600);
  return named ?? (namesLimit(error) ? 429 : undefined);
}

/**
 * The failure a status stands for. Groq answers a prompt that is by itself over its tokens-per-minute
 * limit with a 413 whose code is rate_limit_exceeded. Another provider or model may take it, and a
 * wait won't help, so its retryAfterMs is 0: nothing to pause, since a shorter prompt works now.
 */
function failureOf(
  status: number,
  detail: string,
  error: StreamError | null | undefined,
  retryAfter?: string | null,
): BackendError {
  const message = `HTTP ${status}: ${shorten(detail)}`;
  if (status === 413 && error && namesLimit(error)) {
    return new BackendError("rate_limit", message, 0);
  }
  const kind = kindOfStatus(status);
  return new BackendError(
    kind,
    message,
    kind === "rate_limit" ? parseRetryAfter(retryAfter) : undefined,
  );
}

/** The error in a body that is one JSON object, if it has one. */
export function errorIn(body: string): StreamError | string | null | undefined {
  try {
    return (JSON.parse(body) as { error?: StreamError | string | null } | null)?.error;
  } catch {
    return undefined;
  }
}

/**
 * The failure a provider's HTTP error stands for, with the first 300 characters of its reply. A
 * reply can quote the key, and a key cut in half no longer matches, so take it out first:
 * `errorFromStatus(status, redactKeys(text, keysInUse(backend)), retryAfter)`. Pass the whole reply,
 * since a 413 is a limit only when the error in it says so.
 */
export function errorFromStatus(
  status: number,
  detail: string,
  retryAfter?: string | null,
): BackendError {
  const error = status === 413 ? errorIn(detail) : undefined;
  return failureOf(status, detail, typeof error === "object" ? error : undefined, retryAfter);
}

/** The error's own message without the keys. Nothing else in it, since the rest may quote the prompt. */
function messageOf({ message }: StreamError, keys: readonly (string | undefined)[]): string {
  return redactKeys(typeof message === "string" ? message : "Stream error", keys);
}

/**
 * What OpenRouter's 403 stands for when it isn't a rejected key: a declined prompt or reply, or a
 * spent budget. Undefined for any other error.
 * https://openrouter.ai/docs/api/reference/errors-and-debugging
 */
export function errorFromForbidden(
  error: StreamError,
  keys: readonly (string | undefined)[],
): BackendError | undefined {
  const { error_type, reasons, patterns, limit_source, resets_at } = error.metadata ?? {};
  if (
    error_type === "content_policy_violation" ||
    error_type === "refusal" ||
    Array.isArray(reasons) ||
    Array.isArray(patterns)
  ) {
    return new BackendError("refused", shorten(messageOf(error, keys)));
  }
  if (typeof limit_source === "string" && /_(?:budget|key_limit)$/.test(limit_source)) {
    const resetsAt = typeof resets_at === "string" ? resets_at : undefined;
    const message = shorten(messageOf(error, keys));
    return new BackendError("rate_limit", message, parseRetryAfter(resetsAt));
  }
  return undefined;
}

/**
 * The failure an error event in a stream stands for, as errorFromStatus has it, without the keys.
 * Some hosts send only a message.
 */
export function errorFromEvent(
  event: StreamError | string,
  keys: readonly (string | undefined)[],
): BackendError {
  const error = typeof event === "string" ? { message: event } : event;
  // Whatever its code, which may be missing here.
  const forbidden = errorFromForbidden(error, keys);
  if (forbidden) return forbidden;
  const status = statusOf(error);
  const detail = messageOf(error, keys);
  return status ? failureOf(status, detail, error) : new BackendError("unavailable", detail);
}

/** The failure a thrown error stands for. Its message can hold the key: see redactError. */
export function errorFromFetch(error: unknown, signal: AbortSignal): BackendError {
  if (error instanceof BackendError) return error;
  if (signal.aborted) return new BackendError("cancelled", "Request cancelled");
  return new BackendError(
    "unavailable",
    error instanceof Error ? error.message : "Network request failed",
  );
}

/** Yields the data payload of each server-sent event. Stopping early cancels the body. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let data: string[] = [];
  const reader = body.getReader();

  const takeLine = (line: string): string | null => {
    if (line === "") {
      const payload = data.length ? data.join("\n") : null;
      data = [];
      return payload;
    }
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    return null;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? "" : (lines.pop() ?? "");
      if (done) lines.push("");
      for (const line of lines) {
        const payload = takeLine(line);
        if (payload !== null) yield payload;
      }
      if (done) return;
    }
  } finally {
    // Tells the host to stop generating; does nothing once the body has ended. Not awaited, and its
    // failure ignored, so it can't delay or replace the error that ended the loop.
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

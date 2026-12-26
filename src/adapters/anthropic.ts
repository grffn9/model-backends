import { inspect } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import type { Logger, Middleware } from "@anthropic-ai/sdk/client";
import { WorkloadIdentityError } from "@anthropic-ai/sdk/lib/credentials/types";
import { claudeCredential } from "../claude-auth.ts";
import { applyEffort } from "../effort.ts";
import { keysInUse, redactError, redactKeys } from "../redact.ts";
import { BackendError } from "../types.ts";
import type { Adapter, Effort, FailureKind, GenerateInput, OutputEvent } from "../types.ts";
import { kindOfStatus, parseRetryAfter } from "./http.ts";

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];
const isClaudeEffort = (effort: Effort): effort is ClaudeEffort =>
  CLAUDE_EFFORTS.includes(effort as ClaudeEffort);

/**
 * Models that accept the server-side refusal fallback. Mythos models do too, for the few
 * organizations that have them, but they aren't listed here.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/reference/fallback-models#permitted-fallback-models
 */
const HAS_SERVER_FALLBACK = /^claude-(opus-5(-[56])?|sonnet-5-[56]|fable-5(-[12])?)$/;

/**
 * Refusal categories billed even when Claude declines before any output. In any other, the reply
 * reports its tokens but isn't billed for them.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#how-refusals-are-billed
 */
const BILLED_REFUSALS: ReadonlySet<string> = new Set([
  "bio",
  "frontier_llm",
  "reasoning_extraction",
]);

type Counts = Pick<
  Anthropic.Beta.BetaUsage,
  | "input_tokens"
  | "cache_read_input_tokens"
  | "cache_creation_input_tokens"
  | "output_tokens"
  | "output_tokens_details"
>;

/** Merges a message_delta's counts, which are running totals, leaving out any it doesn't have. */
function addCounts(counts: Counts | null, delta: Anthropic.Beta.BetaMessageDeltaUsage): Counts {
  return {
    input_tokens: delta.input_tokens ?? counts?.input_tokens ?? 0,
    cache_read_input_tokens:
      delta.cache_read_input_tokens ?? counts?.cache_read_input_tokens ?? null,
    cache_creation_input_tokens:
      delta.cache_creation_input_tokens ?? counts?.cache_creation_input_tokens ?? null,
    output_tokens: delta.output_tokens,
    output_tokens_details: delta.output_tokens_details ?? counts?.output_tokens_details ?? null,
  };
}

/**
 * The counts so far. input_tokens leaves out the cache reads and writes, so they are added to it.
 * Thinking is already part of output_tokens. A detail Claude left out stays unset: unknown, not none.
 * https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance
 * https://platform.claude.com/docs/en/build-with-claude/thinking/pricing#how-usage-is-counted
 */
function usageEvent(counts: Counts): OutputEvent {
  const cached = counts.cache_read_input_tokens;
  const written = counts.cache_creation_input_tokens;
  const thinking = counts.output_tokens_details?.thinking_tokens;
  return {
    type: "usage",
    inputTokens: counts.input_tokens + (cached ?? 0) + (written ?? 0),
    outputTokens: counts.output_tokens,
    ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
    ...(typeof written === "number" ? { cacheWriteTokens: written } : {}),
    ...(typeof thinking === "number" ? { reasoningTokens: thinking } : {}),
  };
}

/**
 * The counts of every attempt billed for a reply that a refusal fallback took over. The reply's own
 * counts are for its last attempt alone, so these replace them. Null when no fallback ran, or the
 * attempts aren't listed one for each model, so which were billed can't be told.
 * https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/pricing
 */
function billedCounts({
  content,
  usage,
  stop_reason,
  stop_details,
}: Anthropic.Beta.BetaMessage): Counts | null {
  const declines = content.flatMap((block) => (block.type === "fallback" ? [block.trigger] : []));
  const attempts = (usage.iterations ?? []).filter(
    ({ type }) => type === "message" || type === "fallback_message",
  );
  if (!declines.length || attempts.length !== declines.length + 1) return null;
  if (stop_reason === "refusal") {
    declines.push({ type: "refusal", category: stop_details?.category ?? null });
  }
  const billed = attempts.filter((attempt, index) => {
    const decline = declines[index];
    return !decline || attempt.output_tokens > 0 || BILLED_REFUSALS.has(decline.category ?? "");
  });
  const sum = (count: "input_tokens" | "output_tokens") =>
    billed.reduce((total, attempt) => total + attempt[count], 0);
  const sumCache = (count: "cache_read_input_tokens" | "cache_creation_input_tokens") => {
    const known = billed.map((attempt) => attempt[count]).filter((n) => typeof n === "number");
    return known.length ? known.reduce((total, n) => total + n, 0) : null;
  };
  const output = sum("output_tokens");
  return {
    input_tokens: sum("input_tokens"),
    cache_read_input_tokens: sumCache("cache_read_input_tokens"),
    cache_creation_input_tokens: sumCache("cache_creation_input_tokens"),
    output_tokens: output,
    // Only the last attempt's thinking is reported, which is all of it if no other wrote anything.
    output_tokens_details:
      output === attempts.at(-1)?.output_tokens ? usage.output_tokens_details : null,
  };
}

export function buildMessages({
  messages,
  attachments,
}: GenerateInput): Anthropic.Beta.BetaMessageParam[] {
  return messages.map((message, index) => {
    if (index !== messages.length - 1 || !attachments.length) {
      return { role: message.role, content: message.content };
    }
    const content: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const file of attachments) {
      if (IMAGE_TYPES.includes(file.mime as ImageType)) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: file.mime as ImageType, data: file.data },
        });
      } else if (file.mime === "application/pdf") {
        content.push({
          type: "document",
          title: file.name,
          source: { type: "base64", media_type: "application/pdf", data: file.data },
        });
      } else if (file.mime.startsWith("text/")) {
        const text = Buffer.from(file.data, "base64").toString("utf8");
        content.push({ type: "text", text: `File ${file.name}:\n${text}` });
      } else {
        throw new BackendError("unavailable", `Claude cannot read ${file.mime} files`);
      }
    }
    content.push({ type: "text", text: message.content });
    return { role: message.role, content };
  });
}

/**
 * The HTTP status of each error type that isn't `unavailable`. An error event in a stream has only
 * the type, since the stream's own status was 200.
 * https://platform.claude.com/docs/en/api/errors#http-errors
 */
const STATUS_OF_TYPE: ReadonlyMap<string | null, number> = new Map([
  ["invalid_request_error", 400],
  ["authentication_error", 401],
  ["billing_error", 402],
  ["permission_error", 403],
  ["request_too_large", 413],
  ["rate_limit_error", 429],
]);

function kindOfApiError({ status, type }: InstanceType<typeof Anthropic.APIError>): FailureKind {
  // A conflict passes, and the SDK has already tried again.
  if (status === 409) return "unavailable";
  const known = status ?? STATUS_OF_TYPE.get(type);
  return known ? kindOfStatus(known) : "unavailable";
}

function toBackendError(error: unknown): BackendError {
  if (error instanceof BackendError) return error;
  if (error instanceof Anthropic.APIUserAbortError) {
    return new BackendError("cancelled", "Request cancelled");
  }
  // An `ant auth login` token that has expired and can no longer be refreshed.
  if (error instanceof WorkloadIdentityError) return new BackendError("auth", error.message);
  if (error instanceof Anthropic.APIError) {
    const kind = kindOfApiError(error);
    return new BackendError(
      kind,
      error.message,
      kind === "rate_limit" ? parseRetryAfter(error.headers?.get("retry-after")) : undefined,
    );
  }
  if (error instanceof Error && error.cause instanceof SyntaxError) {
    // The parser's own message quotes a piece of the event, which may be a piece of a key.
    return new BackendError("unavailable", "Claude sent a stream event that isn't JSON");
  }
  return new BackendError("unavailable", error instanceof Error ? error.message : "Claude failed");
}

/**
 * The console without the keys, for the SDK, which logs a stream event it can't parse whole. With
 * ANTHROPIC_LOG=debug it also logs replies and their headers, as objects.
 */
function consoleWithout(keys: (string | undefined)[]): Logger {
  const clean = (arg: unknown): unknown => {
    if (typeof arg === "string") return redactKeys(arg, keys);
    // As the console would print it, but uncut, since a key cut in half isn't found.
    const printed = inspect(arg, { maxStringLength: Infinity });
    const cleaned = redactKeys(printed, keys);
    return cleaned === printed ? arg : cleaned;
  };
  const at =
    (level: keyof Logger) =>
    (...args: unknown[]) =>
      console[level](...args.map(clean));
  return { error: at("error"), warn: at("warn"), info: at("info"), debug: at("debug") };
}

/** The longest wait Claude can ask for before the one retry. */
const MAX_RETRY_WAIT_MS = 2000;

/**
 * Stops the SDK from retrying a 429, or any failure that asks for a long wait. The SDK sleeps for
 * all of `retry-after`, however long, while another backend could answer.
 */
const failFast: Middleware = async (request, next) => {
  const response = await next(request);
  if (response.ok) return response;
  // The order the SDK reads them in.
  const waitMs =
    Number(response.headers.get("retry-after-ms")) ||
    parseRetryAfter(response.headers.get("retry-after")) ||
    0;
  if (response.status !== 429 && waitMs <= MAX_RETRY_WAIT_MS) return response;
  const headers = new Headers(response.headers);
  headers.set("x-should-retry", "false");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

export const anthropicAdapter: Adapter = async function* (backend, input) {
  const credential = claudeCredential(backend);
  if (credential.type === "none") throw new BackendError("auth", credential.reason);
  const keys = keysInUse(backend);
  // Only the SDK reads a sign-in's token, so it is learned from the requests that carry it.
  const fetchAndLearnToken: typeof fetch = (url, init) => {
    keys.push(new Headers(init?.headers).get("authorization")?.replace(/^Bearer /i, ""));
    return fetch(url, init);
  };
  const client = new Anthropic({
    // Naming the profile keeps the SDK from reading ANTHROPIC_API_KEY or another credential instead.
    ...(credential.type === "api-key"
      ? { apiKey: credential.apiKey }
      : { profile: credential.profile, fetch: fetchAndLearnToken }),
    maxRetries: 1,
    middleware: [failFast],
    logger: consoleWithout(keys),
  });
  const { model, effort } = applyEffort(backend, input.effort);
  if (effort && !isClaudeEffort(effort)) {
    throw new BackendError("bad_request", `Claude does not accept ${effort} effort`);
  }
  // Models without effort levels, such as Haiku 4.5, take neither adaptive thinking nor effort.
  const thinking = effort ? { thinking: { type: "adaptive" as const } } : {};
  const outputConfig = {
    ...(effort ? { effort } : {}),
    ...(input.replySchema
      ? { format: { type: "json_schema" as const, schema: input.replySchema } }
      : {}),
  };

  try {
    const stream = client.beta.messages.stream(
      {
        model,
        max_tokens: input.maxOutputTokens ?? 64_000,
        ...thinking,
        ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
        ...(input.instructions?.trim() ? { system: input.instructions.trim() } : {}),
        messages: buildMessages(input),
        ...(HAS_SERVER_FALLBACK.test(model)
          ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
          : {}),
      },
      { signal: input.signal },
    );
    // Usage goes out as it arrives, so a caller that cancels still has what was reported by then.
    let counts: Counts | null = null;
    for await (const event of stream) {
      if (event.type === "message_start") {
        counts = event.message.usage;
        yield usageEvent(counts);
      } else if (event.type === "message_delta") {
        counts = addCounts(counts, event.usage);
        yield usageEvent(counts);
      } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield { type: "text", text: event.delta.text };
      }
    }
    const final = await stream.finalMessage();
    const billed = billedCounts(final);
    if (billed) yield usageEvent(billed);
    if (final.stop_reason === "refusal") {
      // A fallback block marks where a model declined, and isn't output.
      const wrote = final.content.some((block) => block.type !== "fallback");
      if (!billed && !wrote && !BILLED_REFUSALS.has(final.stop_details?.category ?? "")) {
        yield { type: "usage", inputTokens: 0, outputTokens: 0 };
      }
      throw new BackendError("refused", "Claude declined this request");
    }
    // From Claude 5.6 on. The reply is billed but can't be used, though the same request may work.
    // https://platform.claude.com/docs/en/build-with-claude/structured-outputs/troubleshooting#schema-enforcement-failed
    if (final.stop_reason === "schema_enforcement_failed") {
      throw new BackendError("unavailable", "Claude's reply didn't match the reply schema");
    }
  } catch (error) {
    const failure = redactError(toBackendError(error), keys);
    if (credential.type === "sign-in" && failure.kind === "auth") {
      throw new BackendError(
        "auth",
        `${failure.message} (run "ant auth login --profile ${credential.profile}" to sign in again)`,
      );
    }
    throw failure;
  }
};

import { applyEffort } from "../effort.ts";
import { isLocalBackend } from "../local-servers.ts";
import { keysInUse, redactError, redactKeys } from "../redact.ts";
import { BackendError } from "../types.ts";
import type { Adapter, Attachment, GenerateInput, OutputEvent } from "../types.ts";
import {
  errorFromEvent,
  errorFromFetch,
  errorFromForbidden,
  errorFromStatus,
  readSse,
} from "./http.ts";
import type { StreamError } from "./http.ts";

/** A part of a reply that Mistral's reasoning models send as a list, as they think and just after. */
type ReplyPart = { type?: string; text?: unknown } | null;

interface StreamChunk {
  choices?: {
    delta?: { content?: string | ReplyPart[] | null; refusal?: string | null };
    finish_reason?: string | null;
  }[];
  usage?: ChunkUsage | null;
  error?: StreamError | string | null;
}

/**
 * The input tokens that were read from the cache or written to it are part of prompt_tokens, and
 * reasoning is part of completion_tokens, except at xAI (see outputTokensOf).
 * https://developers.openai.com/api/docs/guides/reasoning
 */
interface ChunkUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number | null;
    cache_write_tokens?: number | null;
  } | null;
  completion_tokens_details?: { reasoning_tokens?: number | null } | null;
  /** Sent by OpenRouter: see costOf. */
  cost?: unknown;
}

/**
 * All output tokens, reasoning included. xAI leaves reasoning out of completion_tokens, which shows
 * in its total: the prompt, the completion and the reasoning.
 * https://docs.x.ai/docs/api-reference
 */
function outputTokensOf(usage: ChunkUsage): number {
  const output = usage.completion_tokens ?? 0;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  const separate = usage.total_tokens === (usage.prompt_tokens ?? 0) + output + reasoning;
  return separate ? output + reasoning : output;
}

/**
 * What OpenRouter charged the account for the call, in US dollars. On a person's own provider key
 * that is only its fee: the provider bills them the rest. Another host's `cost` may be in any unit.
 * https://openrouter.ai/docs/cookbook/administration/usage-accounting.md
 */
function costOf({ cost }: ChunkUsage, baseUrl: string | undefined): number | undefined {
  if (!baseUrl || !URL.canParse(baseUrl)) return undefined;
  if (new URL(baseUrl).hostname !== "openrouter.ai") return undefined;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** The counts the host gave. A detail it left out stays unset: unknown, not none. */
function usageEvent(usage: ChunkUsage, baseUrl: string | undefined): OutputEvent {
  const cached = usage.prompt_tokens_details?.cached_tokens;
  const written = usage.prompt_tokens_details?.cache_write_tokens;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  const costUsd = costOf(usage, baseUrl);
  return {
    type: "usage",
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: outputTokensOf(usage),
    ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
    ...(typeof written === "number" ? { cacheWriteTokens: written } : {}),
    ...(typeof reasoning === "number" ? { reasoningTokens: reasoning } : {}),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

/**
 * The finish reasons that mean the host failed partway: DeepSeek's first two, and the one OpenRouter
 * and Mistral use. Any other ends an answer, since hosts add names of their own.
 * https://api-docs.deepseek.com/api/create-chat-completion
 * https://openrouter.ai/docs/api/reference/overview
 * https://docs.mistral.ai/api/endpoint/chat
 */
const FAILED: readonly string[] = ["insufficient_system_resource", "aborted", "error"];

/**
 * The answer's text in a piece of a reply, without the thinking a list may also hold.
 * https://docs.mistral.ai/capabilities/reasoning
 */
function textIn(content: string | ReplyPart[] | null | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : ""))
    .join("");
}

type ContentPart =
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

function attachmentPart({ name, mime, data }: Attachment, label: string): ContentPart {
  // Hosts differ in the image types they take, and answer one they don't with an error.
  if (mime.startsWith("image/")) {
    return { type: "image_url", image_url: { url: `data:${mime};base64,${data}` } };
  }
  if (mime.startsWith("text/")) {
    const text = Buffer.from(data, "base64").toString("utf8");
    return { type: "text", text: `File ${name}:\n${text}` };
  }
  throw new BackendError("unavailable", `${label} cannot read ${mime} files`);
}

function buildMessages(
  { messages, attachments, instructions }: GenerateInput,
  label: string,
): unknown[] {
  const files = attachments.map((file) => attachmentPart(file, label));
  const turns = messages.map((message, index) => {
    if (index !== messages.length - 1 || !files.length) return message;
    const parts: ContentPart[] = [...files, { type: "text", text: message.content }];
    const texts = parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
    // Parts are only needed for images, so text goes as the plain string a text-only host expects.
    const content = texts.length === parts.length ? texts.join("\n\n") : parts;
    return { role: message.role, content };
  });
  const system = instructions?.trim();
  return system ? [{ role: "system", content: system }, ...turns] : turns;
}

/** Whether a URL is OpenAI's own API, or one of its regional hosts such as eu.api.openai.com. */
function isOpenAi(baseUrl: string | undefined): boolean {
  if (!baseUrl || !URL.canParse(baseUrl)) return false;
  return /^(?:[a-z0-9-]+\.)?api\.openai\.com$/.test(new URL(baseUrl).hostname);
}

/**
 * The output limit in the field the host takes. OpenAI deprecated max_tokens and its reasoning
 * models refuse it, while other hosts and local servers may know only that one.
 */
function outputLimit(baseUrl: string | undefined, limit: number | undefined) {
  if (!limit) return {};
  // The undefined drops a max_tokens from extraBody, which would be refused beside the limit.
  return isOpenAi(baseUrl)
    ? { max_completion_tokens: limit, max_tokens: undefined }
    : { max_tokens: limit };
}

/** The body, with `onChunk` shown each piece as it is read. */
function watched(body: ReadableStream<Uint8Array>, onChunk: (chunk: Uint8Array) => void) {
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onChunk(chunk);
        controller.enqueue(chunk);
      },
    }),
  );
}

/** The error in a body that is one JSON object, if it has one. */
function errorIn(body: string): StreamError | string | null | undefined {
  try {
    return (JSON.parse(body) as StreamChunk | null)?.error;
  } catch {
    return undefined;
  }
}

/** Works with any OpenAI-compatible host: DeepSeek, OpenRouter, Groq, Together and others, or a local server. */
export const openaiAdapter: Adapter = async function* (backend, input) {
  const apiKey = backend.apiKey ?? (backend.apiKeyEnv ? process.env[backend.apiKeyEnv] : undefined);
  const local = isLocalBackend(backend);
  // Only a server on this computer may have no key, and only when the config names none.
  if (!apiKey && (backend.apiKeyEnv || !local)) {
    throw new BackendError("auth", `${backend.apiKeyEnv ?? "An API key"} is not set`);
  }
  const keys = keysInUse(backend);
  const { model, effort } = applyEffort(backend, input.effort);

  try {
    const response = await fetch(`${backend.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      // A prompt for a local server stays on this computer, so a redirect is a failure.
      ...(local ? { redirect: "error" as const } : {}),
      body: JSON.stringify({
        // Extras go first so they can add fields but never replace the ones below.
        ...backend.extraBody,
        model,
        messages: buildMessages(input, backend.label),
        stream: true,
        stream_options: { include_usage: true },
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(input.replySchema
          ? {
              response_format: {
                type: "json_schema",
                json_schema: { name: "reply", strict: true, schema: input.replySchema },
              },
            }
          : {}),
        ...outputLimit(backend.baseUrl, input.maxOutputTokens),
      }),
      signal: input.signal,
    });
    if (!response.ok || !response.body) {
      // Read whole, since an error keeps only the start of it.
      const body = redactKeys(await response.text(), keys);
      const error = response.status === 403 ? errorIn(body) : undefined;
      const forbidden =
        error && typeof error === "object" ? errorFromForbidden(error, keys) : undefined;
      if (forbidden) throw forbidden;
      throw errorFromStatus(response.status, body, response.headers.get("retry-after"));
    }

    // A host may answer 200 with a JSON error in place of the stream. The type alone doesn't say
    // so, since a stream can be mislabeled, so the body is kept until an event is found in it.
    const isJson = /^application\/json\b/i.test(response.headers.get("content-type") ?? "");
    let streaming = !isJson;
    const start: Uint8Array[] = [];
    const body = isJson
      ? watched(response.body, (chunk) => {
          if (!streaming) start.push(chunk);
        })
      : response.body;

    let refused = false;
    let ended = false;
    let failure: string | undefined;
    for await (const payload of readSse(body)) {
      streaming = true;
      if (payload === "[DONE]") {
        ended = true;
        break;
      }
      let chunk: StreamChunk;
      try {
        chunk = JSON.parse(payload) as StreamChunk;
      } catch {
        continue; // Hosts may send keep-alive comments as data.
      }
      if (chunk.error) throw errorFromEvent(chunk.error, keys);
      const choice = chunk.choices?.[0];
      const { content, refusal } = choice?.delta ?? {};
      const text = textIn(content);
      const finishReason = choice?.finish_reason;
      if (finishReason) ended = true;
      // Usage comes in a later chunk, so a refusal or failure waits for the end of the stream.
      if (refusal || finishReason === "content_filter") refused = true;
      if (finishReason && FAILED.includes(finishReason)) failure = finishReason;
      if (text) yield { type: "text", text };
      if (chunk.usage) yield usageEvent(chunk.usage, backend.baseUrl);
    }
    const error = streaming ? undefined : errorIn(Buffer.concat(start).toString("utf8"));
    if (error) throw errorFromEvent(error, keys);
    // A content filter stopped the reply, or OpenAI refused one with a schema, which it sends apart
    // from the reply.
    if (refused) throw new BackendError("refused", `${backend.label} declined this request`);
    if (failure) {
      throw new BackendError("unavailable", `${backend.label} stopped early: ${failure}`);
    }
    // A connection a host or proxy closes cleanly partway looks like the end of the reply.
    if (!ended) {
      throw new BackendError("unavailable", `${backend.label} ended its reply before it was done`);
    }
  } catch (error) {
    throw redactError(errorFromFetch(error, input.signal), keys);
  }
};

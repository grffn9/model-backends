import { applyEffort } from "../effort.ts";
import { keysInUse, redactError, redactKeys } from "../redact.ts";
import { BackendError } from "../types.ts";
import type { Adapter, GenerateInput } from "../types.ts";
import { errorFromEvent, errorFromFetch, errorFromStatus, readSse } from "./http.ts";
import type { StreamError } from "./http.ts";

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

interface Part {
  text?: string;
  thought?: boolean;
  inlineData?: { mimeType: string; data: string };
}

/**
 * Running totals for the call. cachedContentTokenCount is part of promptTokenCount, while
 * candidatesTokenCount leaves out thinking, billed as output.
 * https://ai.google.dev/api/generate-content#UsageMetadata
 */
interface UsageMetadata {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}

interface StreamChunk {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: UsageMetadata;
  error?: StreamError;
}

/**
 * The finish reasons that mean Gemini blocked its answer.
 * https://ai.google.dev/api/generate-content#FinishReason
 */
const BLOCKED: readonly (string | undefined)[] = [
  "SAFETY",
  "RECITATION",
  "LANGUAGE",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "ESCALATION",
  "PUP_LIMITED_DISABLED",
];

/** The ones that mean the answer failed. Any reason in neither list ends an answer. */
const FAILED: readonly (string | undefined)[] = [
  "OTHER",
  "MALFORMED_FUNCTION_CALL",
  "IMAGE_OTHER",
  "NO_IMAGE",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS",
  "MISSING_THOUGHT_SIGNATURE",
  "MALFORMED_RESPONSE",
];

function buildContents({ messages, attachments }: GenerateInput): unknown[] {
  return messages.map((message, index) => {
    const parts: Part[] = [];
    if (index === messages.length - 1) {
      for (const file of attachments) {
        parts.push({ inlineData: { mimeType: file.mime, data: file.data } });
      }
    }
    parts.push({ text: message.content });
    return { role: message.role === "assistant" ? "model" : "user", parts };
  });
}

function parseChunk(payload: string): StreamChunk {
  try {
    return JSON.parse(payload) as StreamChunk;
  } catch {
    // The parser's own message quotes a piece of the payload, which may be a piece of a key.
    throw new BackendError("unavailable", "Gemini sent a stream event that isn't JSON");
  }
}

export const geminiAdapter: Adapter = async function* (backend, input) {
  const apiKey = backend.apiKey ?? (backend.apiKeyEnv ? process.env[backend.apiKeyEnv] : undefined);
  if (!apiKey) throw new BackendError("auth", `${backend.apiKeyEnv} is not set`);
  const keys = keysInUse(backend);
  const { model, effort } = applyEffort(backend, input.effort);
  const generationConfig: Record<string, unknown> = {};
  if (input.images) generationConfig.responseModalities = ["TEXT", "IMAGE"];
  if (input.maxOutputTokens) generationConfig.maxOutputTokens = input.maxOutputTokens;
  if (effort) generationConfig.thinkingConfig = { thinkingLevel: effort };

  try {
    const url = `${BASE_URL}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        ...(input.instructions?.trim()
          ? { systemInstruction: { parts: [{ text: input.instructions.trim() }] } }
          : {}),
        contents: buildContents(input),
        generationConfig,
      }),
      signal: input.signal,
    });
    if (!response.ok || !response.body) {
      throw errorFromStatus(
        response.status,
        redactKeys(await response.text(), keys),
        response.headers.get("retry-after"),
      );
    }

    let usage: UsageMetadata = {};
    let first = true;
    let ended = false;
    for await (const payload of readSse(response.body)) {
      const chunk = parseChunk(payload);
      if (chunk.error) throw errorFromEvent(chunk.error, keys);
      if (chunk.promptFeedback?.blockReason) {
        // A blocked prompt may come with token counts, but it isn't billed, so they aren't usage.
        throw new BackendError("refused", `Blocked by Gemini: ${chunk.promptFeedback.blockReason}`);
      }
      const candidate = chunk.candidates?.[0];
      const finishReason = candidate?.finishReason;
      const blocked = BLOCKED.includes(finishReason);
      const failed = FAILED.includes(finishReason);
      const stopped = blocked || failed;
      // A block or failure bills the prompt and the chunks before it, but not its own output. In the
      // first chunk, only a safety stop bills the prompt.
      // https://ai.google.dev/gemini-api/docs/billing
      const unbilled = stopped && first && finishReason !== "SAFETY";
      first = false;
      if (chunk.usageMetadata && !unbilled) {
        const {
          promptTokenCount = usage.promptTokenCount,
          cachedContentTokenCount = usage.cachedContentTokenCount,
        } = chunk.usageMetadata;
        usage = stopped
          ? { ...usage, promptTokenCount, cachedContentTokenCount }
          : { ...usage, ...chunk.usageMetadata };
        const cached = usage.cachedContentTokenCount;
        const thoughts = usage.thoughtsTokenCount;
        // Goes out as it arrives, so a caller that cancels still has what was reported by then.
        yield {
          type: "usage",
          inputTokens: usage.promptTokenCount ?? 0,
          outputTokens: (usage.candidatesTokenCount ?? 0) + (thoughts ?? 0),
          // A count Gemini left out stays unset: unknown, not none.
          ...(typeof cached === "number" ? { cachedInputTokens: cached } : {}),
          ...(typeof thoughts === "number" ? { reasoningTokens: thoughts } : {}),
        };
      }
      for (const part of candidate?.content?.parts ?? []) {
        if (part.thought) continue;
        if (part.text) yield { type: "text", text: part.text };
        if (part.inlineData) {
          yield { type: "image", mime: part.inlineData.mimeType, data: part.inlineData.data };
        }
      }
      if (blocked) throw new BackendError("refused", `Blocked by Gemini: ${finishReason}`);
      if (failed) throw new BackendError("unavailable", `Gemini stopped early: ${finishReason}`);
      if (finishReason) ended = true;
    }
    // A connection closed cleanly partway looks like the end of the reply.
    if (!ended) throw new BackendError("unavailable", "Gemini ended its reply before it was done");
  } catch (error) {
    throw redactError(errorFromFetch(error, input.signal), keys);
  }
};

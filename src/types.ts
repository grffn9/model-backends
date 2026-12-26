/** Reasoning effort levels, lowest first. Each backend lists the ones its model accepts. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export type LimitWindow = "minute" | "hour" | "5h" | "day" | "week" | "month";

/** The adapters this package ships. Apps may register more under their own names. */
export const BUILTIN_ADAPTERS = [
  "copilot",
  "agy",
  "claude-cli",
  "codex",
  "openai",
  "gemini",
  "anthropic",
] as const;
export type BuiltinAdapter = (typeof BUILTIN_ADAPTERS)[number];
/** A built-in adapter name, or one an app registered itself. */
export type AdapterName = BuiltinAdapter | (string & {});

/** The adapters that drive a subscription's CLI rather than calling an HTTP API. */
export const CLI_ADAPTERS: readonly string[] = ["copilot", "agy", "claude-cli", "codex"];

/** A cap the user chose, such as a monthly API budget. Never a guess at a provider's limit. */
export interface LimitRule {
  window: LimitWindow;
  requests?: number;
  tokens?: number;
  usd?: number;
}

/** The providers whose usage the package can read, one reader each. */
export const LIVE_USAGE_SOURCES = ["copilot", "claude", "codex", "antigravity"] as const;
export type LiveUsageSource = (typeof LIVE_USAGE_SOURCES)[number];

/** Where to read an account's real usage from its provider, instead of estimating it. */
export interface LiveUsageConfig {
  source: LiveUsageSource;
  /**
   * Claude and Codex: the CLAUDE_CONFIG_DIR or CODEX_HOME folder whose sign-in to read.
   * Empty means the CLI's default, ~/.claude or ~/.codex.
   */
  configDir?: string;
  /**
   * Set at run time by forUser and never read from a config file: this usage is one person's own,
   * so it is read with `token` or not at all, never with a sign-in of the host's.
   */
  person?: boolean;
  /**
   * That person's GitHub token, for Copilot. forUser makes it non-enumerable, so printing,
   * copying or sending the account leaves it out; the copy then reads nothing.
   */
  token?: string;
}

/** Something that pays for tokens: a subscription, a metered API key or a free tier. */
export interface Account {
  id: string;
  label: string;
  kind: "subscription" | "api" | "free";
  /** Caps the user set, which the ledger checks. Empty means none. */
  limits: LimitRule[];
  liveUsage?: LiveUsageConfig;
  /**
   * What a provider limit error pauses: the whole account, or only the model that hit it, for
   * providers that keep a separate quota per model, as Antigravity does.
   */
  limitScope: "account" | "model";
}

/** One model reachable through one account, and how to reach it. */
export interface Backend {
  id: string;
  label: string;
  account: string;
  adapter: AdapterName;
  /** May contain {effort}, for providers whose model ids name the effort level. */
  model: string;
  /** Effort levels the model accepts, lowest first. Empty means the provider's default only. */
  efforts: Effort[];
  /** USD per million tokens. Zero for subscriptions and free tiers. */
  price: { input: number; output: number };
  /** Variables that must be set before the backend counts as available. */
  requiresEnv: string[];
  /** Added to a CLI's environment, such as CLAUDE_CONFIG_DIR for a second sign-in. */
  env: Record<string, string>;
  command?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  /** OpenAI-compatible only: extra request fields, such as OpenRouter's provider. */
  extraBody?: Record<string, unknown>;
  /**
   * One person's own API key, bound at run time by forUser and never read from a config file.
   * Used instead of the apiKeyEnv variable.
   */
  apiKey?: string;
  /**
   * One person's own CLI sign-in, bound at run time by forUser and never read from a config
   * file: variables the CLI gets, such as CLAUDE_CONFIG_DIR or COPILOT_GITHUB_TOKEN. An empty
   * value removes that variable. With a login, the host's GitHub tokens never reach the CLI.
   */
  login?: Record<string, string>;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface Attachment {
  name: string;
  mime: string;
  /** Base64 without a data: prefix. */
  data: string;
}

/** An MCP server started over stdio. */
export interface McpServer {
  name: string;
  command: string;
  args: string[];
  /** Its own variables. They can be secrets, so they never go on a command line. */
  env?: Record<string, string>;
}

/**
 * Settings for one agent run, for the CLIs that take them. They are used over the CLI's own for
 * that run only, and never written to its settings or to the folder it works in.
 */
export interface CliSettings {
  /** Claude Code: settings as in its settings.json, such as `hooks`, which add to the user's. */
  claude?: Record<string, unknown>;
  /**
   * Codex: settings by their key in its config.toml, such as tool_output_token_limit. Numbers and
   * switches only, since they go on a command line, which each system quotes its own way.
   */
  codex?: Record<string, number | boolean>;
}

export interface GenerateInput {
  messages: ChatMessage[];
  attachments: Attachment[];
  /** One of the backend's efforts, or undefined for the provider's default. */
  effort?: Effort;
  signal: AbortSignal;
  maxOutputTokens?: number;
  /**
   * Chats only: a JSON Schema the reply must match, so it can be parsed. Claude Code, Codex and
   * the Anthropic and OpenAI-compatible APIs hold the reply to it; the others ignore it, so the
   * prompt should still describe the format. Providers take only part of JSON Schema: to fit them
   * all, make the top level an object rather than a union, list every property in `required` (one
   * that may be missing takes null instead) and set `additionalProperties: false` on every object.
   * A provider or model that can't take the schema fails the call rather than ignoring it.
   */
  replySchema?: Record<string, unknown>;
  /** Gemini only: ask for images as well as text. */
  images?: boolean;
  /**
   * CLI backends only: the folder to work in, with tools on. Unset, the CLI runs tool-free in
   * an empty sandbox folder.
   */
  folder?: string;
  /**
   * Agent runs only: no one is reading this run, as in an automated build. Claude Code then runs
   * lean (see buildInvocation): its default output style, only the folder's own .mcp.json, and
   * a system prompt runs in other folders can share a cache with. Hooks and CLAUDE.md still load.
   * Copilot runs without its built-in MCP servers, and Codex is asked for cached web search,
   * though with full access it searches live pages where that is allowed.
   */
  unattended?: boolean;
  /**
   * Agent runs only: MCP servers to give the agent on top of those its CLI loads itself, without
   * writing to the folder or the CLI's own settings. Claude Code and Copilot use these over their
   * own of the same name. Codex keeps its own, and gets no server whose variables or arguments it
   * can't be passed safely (see codexServers). Antigravity can't take any. Chats never get one.
   */
  mcpServers?: McpServer[];
  /** Agent runs only: settings for this run, where its CLI takes them. Chats ignore it. */
  cliSettings?: CliSettings;
  /** Sent as the system prompt; CLIs, which take none, get it ahead of the prompt. */
  instructions?: string;
  /**
   * CLI agent runs only: keep the CLI's own session, so a later turn can carry it on. `{}` starts
   * one and `{ id }` carries on one an earlier run reported, sending the CLI only the last message.
   * An id belongs to the backend that reported it. Unset, the CLI keeps nothing and is sent the
   * whole conversation each time. Remove a kept session with forgetCliSession once it's done.
   */
  session?: { id?: string };
}

/**
 * One thing an agent did, such as "Edited src/login.ts", or what it said between tool calls
 * (tool "message"). Progress only: never part of the answer or sent back to a model.
 */
export interface StepEvent {
  type: "step";
  tool: string;
  summary: string;
}

/**
 * Tokens a call used, as its provider reports them. The details are set only where the provider
 * gives them, so a missing one is unknown rather than none.
 */
export interface TokenUsage {
  /** Every input token, including those read from or written to the prompt cache. */
  inputTokens: number;
  /** Every output token, including reasoning. */
  outputTokens: number;
  /** Input tokens read from the prompt cache, out of inputTokens. */
  cachedInputTokens?: number;
  /** Input tokens written to the prompt cache, out of inputTokens. */
  cacheWriteTokens?: number;
  /** Reasoning or thinking tokens, out of outputTokens. */
  reasoningTokens?: number;
  /**
   * The cost the provider or CLI puts on the call, in USD. Claude Code gives it at list price,
   * even on a plan that bills nothing per call.
   */
  costUsd?: number;
  /** Copilot AI credits the call used. */
  credits?: number;
}

/** The id of the CLI session an agent run keeps, reported when it is known. Not output. */
export interface SessionEvent {
  type: "session";
  id: string;
}

export type OutputEvent =
  | StepEvent
  | SessionEvent
  | { type: "text"; text: string }
  | { type: "image"; mime: string; data: string }
  /**
   * Tokens used by the call so far, as its provider reports them. A running total that may come
   * several times, so keep only the last one. After a call is cut off it can be short of what the
   * provider bills: Claude, for one, reports its thinking only at the end.
   */
  | ({ type: "usage" } & TokenUsage);

export type Adapter = (backend: Backend, input: GenerateInput) => AsyncIterable<OutputEvent>;

export type FailureKind =
  "rate_limit" | "auth" | "unavailable" | "timeout" | "bad_request" | "refused" | "cancelled";

export class BackendError extends Error {
  readonly kind: FailureKind;
  readonly retryAfterMs?: number;

  constructor(kind: FailureKind, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "BackendError";
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * A provider limit's window. "balance" is a prepaid credit balance with no total, such as Codex
 * credits: limit is the amount left, nothing counts as used, and remaining is 1 until it is gone.
 */
export type UsageWindow = LimitWindow | "balance";

export interface LimitUsage {
  window: UsageWindow;
  /** credits and percent come only from providers; the ledger counts requests, tokens and usd. */
  metric: "requests" | "tokens" | "usd" | "credits" | "percent";
  used: number;
  limit: number;
  remaining: number;
  resetsAt: number | null;
  /**
   * Set when the limit belongs to one model, by the provider's id for it, such as one of
   * Codex's per-model limits. It stops only that model; unset, it covers the whole account.
   */
  model?: string;
  /**
   * Set when model is a family name rather than an id, such as Claude's "Fable" weekly limit
   * or the Gemini quota in Antigravity. It then covers every model whose id names that family,
   * such as claude-fable-5-2.
   */
  modelFamily?: boolean;
}

export interface AccountHeadroom {
  account: string;
  /** Lowest remaining share across the account's limits, from 0 to 1. */
  headroom: number;
  limits: LimitUsage[];
  cooldownUntil: number | null;
  cooldownReason: string | null;
}

/** The accounts and backends read from a connections file. */
export interface Connections {
  accounts: Map<string, Account>;
  backends: Backend[];
}

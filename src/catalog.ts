/**
 * The AI providers a person can connect their own account to, how each one's key looks, and a
 * request that checks a key without billing anything. An app keeps each person's keys itself
 * (encrypted, per user); this module only recognizes and checks them.
 */

/** How a provider connects besides, or instead of, a pasted key. */
export type ConnectMethod =
  /** A pasted API key or token. */
  | "key"
  /** A redirect sign-in that comes back with a code: OpenRouter's OAuth PKCE. */
  | "oauth"
  /** A code the person types at the provider: GitHub's device flow, for Copilot. */
  | "device"
  /** The provider's own CLI sign-in, run in a terminal: `claude auth login`. */
  | "terminal";

export type CatalogId = "claude" | "anthropic" | "openrouter" | "copilot" | "openai" | "gemini";

export interface CatalogProvider {
  id: CatalogId;
  label: string;
  /** The variable a key is for backends' apiKeyEnv (or the CLI's token variable); "" for none. */
  env: string;
  /** Matches a whole key. Never matches for a provider that takes no pasted key. */
  pattern: RegExp;
  /** Where the person makes a key, or gets the plan. */
  keyUrl: string;
  /** A GET that bills no tokens, to check a key with; "" for no check. */
  checkUrl: string;
  /** The header the key goes in. */
  auth: "x-api-key" | "x-goog-api-key" | "bearer";
  /** Check statuses that mean the key is refused. Anything else means it couldn't be checked. */
  refused: number[];
  /** What a key starts with, for a placeholder. */
  placeholder: string;
  /** The ways it connects, the preferred first. */
  methods: ConnectMethod[];
  note: string;
}

const NEVER = /(?!)/;

/**
 * Plan sign-ins are offered only where the provider allows another app to use them: Anthropic
 * allows hosting unmodified Claude Code that people sign in to through Anthropic's own flow, and
 * GitHub documents apps signing each user in to Copilot. Google forbids Gemini CLI and
 * Antigravity sign-ins in other apps, and OpenAI (ChatGPT through Codex) and xAI (SuperGrok)
 * haven't approved it, so those connect by API key only.
 */
export const PROVIDER_CATALOG: readonly CatalogProvider[] = [
  {
    id: "claude",
    label: "Claude Pro or Max",
    env: "",
    pattern: NEVER,
    keyUrl: "https://claude.ai/upgrade",
    checkUrl: "",
    auth: "bearer",
    refused: [],
    placeholder: "",
    methods: ["terminal"],
    note:
      "Your Claude plan, through Claude Code, signed in with Anthropic's own sign-in. It shares " +
      "the plan's usage limits with your own Claude use.",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    env: "ANTHROPIC_API_KEY",
    // sk-ant-oat… is a Claude subscription sign-in token, which isn't an API key.
    pattern: /^sk-ant-(?!oat)[A-Za-z0-9_-]{20,500}$/,
    keyUrl: "https://console.anthropic.com/settings/keys",
    checkUrl: "https://api.anthropic.com/v1/models?limit=1",
    auth: "x-api-key",
    refused: [401, 403],
    placeholder: "sk-ant-…",
    methods: ["key"],
    note: "Claude models, billed per token. For a Claude Pro or Max plan, sign in to Claude instead.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    env: "OPENROUTER_API_KEY",
    pattern: /^sk-or-[A-Za-z0-9_-]{20,500}$/,
    keyUrl: "https://openrouter.ai/settings/keys",
    checkUrl: "https://openrouter.ai/api/v1/key",
    auth: "bearer",
    refused: [401, 403],
    placeholder: "sk-or-…",
    methods: ["oauth", "key"],
    note: "One account for Claude, GPT, Gemini and more, billed to your OpenRouter credit.",
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    env: "COPILOT_GITHUB_TOKEN",
    pattern: /^(?:gho_|ghu_|github_pat_)[A-Za-z0-9_]{20,300}$/,
    keyUrl: "https://github.com/settings/personal-access-tokens/new",
    checkUrl: "https://api.github.com/user",
    auth: "bearer",
    refused: [401, 403],
    placeholder: "github_pat_…",
    methods: ["device", "key"],
    note:
      "Your Copilot plan, through GitHub's Copilot CLI. Or paste a fine-grained token with the " +
      "Copilot Requests permission.",
  },
  {
    id: "openai",
    label: "OpenAI",
    env: "OPENAI_API_KEY",
    pattern: /^sk-(?!ant-|or-)[A-Za-z0-9_-]{20,500}$/,
    keyUrl: "https://platform.openai.com/api-keys",
    checkUrl: "https://api.openai.com/v1/models",
    auth: "bearer",
    refused: [401, 403],
    placeholder: "sk-…",
    methods: ["key"],
    note: "GPT models, billed per token.",
  },
  {
    id: "gemini",
    label: "Google Gemini",
    env: "GEMINI_API_KEY",
    pattern: /^AIza[A-Za-z0-9_-]{30,100}$/,
    keyUrl: "https://aistudio.google.com/apikey",
    checkUrl: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
    auth: "x-goog-api-key",
    // Gemini refuses a bad key with 400 API_KEY_INVALID, not 401.
    refused: [400, 401, 403],
    placeholder: "AIza…",
    methods: ["key"],
    note: "Gemini models. On the free tier Google may use what is sent to improve its products.",
  },
];

export const ANTHROPIC_VERSION = "2023-06-01";
const CHECK_TIMEOUT_MS = 10_000;
/** GitHub's API refuses a request without a User-Agent. */
export const USER_AGENT = "model-backends";

export type ConnectErrorKind =
  /** Not a key for that provider, or another provider's. */
  | "wrong_key"
  /** The provider refused the key, code or token. */
  | "refused"
  /** A sign-in that expired, was already used, or doesn't match. */
  | "expired"
  /** The person declined the sign-in. */
  | "denied"
  /** The provider couldn't be reached. */
  | "unreachable"
  /** This machine can't connect that way, such as no Claude Code installed. */
  | "unavailable";

export class ConnectError extends Error {
  readonly kind: ConnectErrorKind;

  constructor(kind: ConnectErrorKind, message: string) {
    super(message);
    this.name = "ConnectError";
    this.kind = kind;
  }
}

/** Whether an HTTP status means the provider is down or busy, rather than refusing. */
export const isOutage = (status: number) => status === 429 || status >= 500;

export type FetchFn = typeof fetch;

export interface CheckOptions {
  fetch?: FetchFn;
  timeoutMs?: number;
}

/** The provider called id. ConnectError for one this package doesn't know. */
export function catalogProvider(id: string): CatalogProvider {
  const found = PROVIDER_CATALOG.find((provider) => provider.id === id);
  if (!found) {
    const known = PROVIDER_CATALOG.map((provider) => provider.id).join(", ");
    throw new ConnectError("unavailable", `${id} isn't a provider to connect (${known})`);
  }
  return found;
}

const withArticle = (label: string) => `${/^[AEIOU]/.test(label) ? "an" : "a"} ${label}`;

/** The provider a key belongs to, by its pattern, or null. */
export function providerForKey(key: string): CatalogProvider | null {
  const trimmed = key.trim();
  return PROVIDER_CATALOG.find((provider) => provider.pattern.test(trimmed)) ?? null;
}

/**
 * The trimmed key, if it looks like one of this provider's. Otherwise a ConnectError that says
 * whose key it looks like ("that looks like an Anthropic key…") or where to get a real one.
 */
export function validateKey(id: string, key: string): string {
  const wanted = catalogProvider(id);
  const trimmed = key.trim();
  if (!wanted.methods.includes("key")) {
    throw new ConnectError(
      "wrong_key",
      `${wanted.label} connects only through its own sign-in, not a pasted key`,
    );
  }
  if (wanted.pattern.test(trimmed)) return trimmed;
  const other = providerForKey(trimmed);
  if (other && other.id !== wanted.id) {
    throw new ConnectError(
      "wrong_key",
      `That looks like ${withArticle(other.label)} key, not ${withArticle(wanted.label)} one: ` +
        `connect it as ${other.label}`,
    );
  }
  const subscription =
    wanted.id === "anthropic" && trimmed.startsWith("sk-ant-oat")
      ? " (a Claude subscription sign-in token won't work)"
      : "";
  throw new ConnectError(
    "wrong_key",
    `That isn't ${withArticle(wanted.label)} key: make one at ${wanted.keyUrl}${subscription}`,
  );
}

function checkHeaders(provider: CatalogProvider, key: string): Record<string, string> {
  const headers: Record<string, string> = { "user-agent": USER_AGENT };
  if (provider.auth === "bearer") headers.authorization = `Bearer ${key}`;
  else headers[provider.auth] = key;
  if (provider.id === "anthropic") headers["anthropic-version"] = ANTHROPIC_VERSION;
  return headers;
}

/**
 * Checks a key with its provider by a request that bills no tokens: listing models, or reading
 * the key's own limits on OpenRouter, or the token's user on GitHub. "accepted" when the
 * provider took it, "unchecked" when it couldn't be asked (offline, a timeout, a busy or failing
 * API), so an app can save it anyway and say so. A ConnectError when the key is malformed or
 * the provider refuses it. The key is never logged or put in an error.
 */
export async function checkKey(
  id: string,
  key: string,
  options: CheckOptions = {},
): Promise<"accepted" | "unchecked"> {
  const provider = catalogProvider(id);
  const valid = validateKey(id, key);
  if (!provider.checkUrl) return "unchecked";
  const fetchFn = options.fetch ?? fetch;
  let status: number;
  try {
    const response = await fetchFn(provider.checkUrl, {
      method: "GET",
      headers: checkHeaders(provider, valid),
      signal: AbortSignal.timeout(options.timeoutMs ?? CHECK_TIMEOUT_MS),
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    return "unchecked";
  }
  if (status >= 200 && status < 300) return "accepted";
  if (!provider.refused.includes(status)) return "unchecked";
  throw new ConnectError(
    "refused",
    provider.id === "anthropic"
      ? "Anthropic refused that key: check it was copied whole, hasn't been revoked, and " +
          "belongs to an organization with API access"
      : `${provider.label} refused that key: check it was copied whole and hasn't been revoked`,
  );
}

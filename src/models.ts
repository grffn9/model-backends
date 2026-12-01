/**
 * The models each provider says an account can use right now, read from the provider itself:
 * agy's `agy models`, and each API's models endpoint. Listing bills nothing. The other CLIs
 * (Claude Code, Copilot, Codex) have no command that lists models, so they have no lister.
 */
import crossSpawn from "cross-spawn";
import { childEnv } from "./adapters/cli.ts";
import { claudeCredential } from "./claude-auth.ts";
import { EFFORT_SLOT } from "./effort.ts";
import { EFFORTS } from "./types.ts";
import type { Backend, Effort } from "./types.ts";

type Env = Record<string, string | undefined>;

/** One model a provider lists. */
export interface ListedModel {
  /**
   * The id to request. Where the provider lists one id per effort level, as agy does, they
   * collapse into one id with an {effort} slot, such as "gemini-4-hydrogen-{effort}".
   */
  id: string;
  /** The provider's own name for it, or the id when it gives none. */
  label: string;
  /** The effort levels the provider lists for it, lowest first. Empty when it lists none. */
  efforts: Effort[];
  /**
   * Whether it answers chat: false for embeddings, speech, image generators, moderation and the
   * like, judged from what the provider says about it and, failing that, its id.
   */
  chat: boolean;
}

/** Lists what one account can use, reached through one of its backends. */
export type ModelLister = (backend: Backend, signal: AbortSignal) => Promise<ListedModel[]>;

export class ModelListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelListError";
  }
}

/** Seams for tests. Each defaults to the real thing. */
export interface ListerDeps {
  fetch?: typeof fetch;
  env?: Env;
  /** Runs a command in the given environment and resolves to its output; rejects if it fails. */
  run?: (
    command: string,
    args: string[],
    signal: AbortSignal,
    env: Record<string, string>,
  ) => Promise<string>;
}

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000";
const ANTHROPIC_URL = "https://api.anthropic.com/v1/models?limit=1000";
const ANTHROPIC_VERSION = "2023-06-01";

/**
 * Lines `agy models` prints: the id, a tab, and its name, with the effort level in brackets
 * when the id names one, as in "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)".
 */
export function parseAgyModels(output: string): ListedModel[] {
  const byId = new Map<string, ListedModel>();
  for (const line of output.split(/\r?\n/)) {
    const [rawId, rawLabel] = line.split("\t");
    const id = rawId?.trim();
    if (!id || rawLabel === undefined) continue;
    const label = rawLabel.trim() || id;
    const named = /^(.*\S)\s*\(([^)]+)\)$/.exec(label);
    const level = named?.[2]?.toLowerCase() as Effort | undefined;
    if (named && level && EFFORTS.includes(level) && id.toLowerCase().endsWith(`-${level}`)) {
      const slotted = `${id.slice(0, -level.length - 1)}-${EFFORT_SLOT}`;
      const entry = byId.get(slotted) ?? {
        id: slotted,
        label: named[1] as string,
        efforts: [],
        chat: true,
      };
      if (!entry.efforts.includes(level)) entry.efforts.push(level);
      byId.set(slotted, entry);
    } else if (!byId.has(id)) {
      byId.set(id, { id, label, efforts: [], chat: true });
    }
  }
  for (const entry of byId.values()) {
    entry.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
  }
  return [...byId.values()];
}

/** Ids of models that never chat: embeddings, speech, video, moderation and the like. */
const MEDIA_ONLY =
  /(embed|whisper|tts|transcribe|dall-e|moderation|rerank|speech|audio|realtime|guard|imagen|veo|lyria|davinci|babbage|aqa|computer-use)/i;
/** An image model, which on an OpenAI-compatible host usually returns only images. */
const IMAGE = /image/i;

interface OpenAiModel {
  id?: unknown;
  name?: unknown;
  /** OpenRouter: what the model takes and returns. */
  architecture?: { output_modalities?: unknown };
  /** Mistral: what the model can do. */
  capabilities?: { completion_chat?: unknown };
}

const nameOr = (name: unknown, id: string) =>
  typeof name === "string" && name.trim() ? name.trim() : id;

/**
 * Whether an OpenAI-compatible model chats. What the provider says about it wins: Mistral's
 * completion_chat, then OpenRouter's output modalities. Only without either is the id judged.
 */
function openAiChat(raw: OpenAiModel & { id: string }): boolean {
  const chat = raw.capabilities?.completion_chat;
  if (chat === false) return false;
  const outputs = raw.architecture?.output_modalities;
  if (Array.isArray(outputs)) return outputs.includes("text");
  if (chat === true) return true;
  return !MEDIA_ONLY.test(raw.id) && !IMAGE.test(raw.id);
}

/** An OpenAI-compatible /models list. */
export function parseOpenAiModels(body: unknown): ListedModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new ModelListError("The provider sent no model list");
  const models: ListedModel[] = [];
  for (const raw of data as OpenAiModel[]) {
    if (typeof raw?.id !== "string" || !raw.id) continue;
    const model = raw as OpenAiModel & { id: string };
    models.push({
      id: model.id,
      label: nameOr(model.name, model.id),
      efforts: [],
      chat: openAiChat(model),
    });
  }
  return models;
}

/**
 * The Gemini API's model list. Models that can't generate content don't chat. Gemini's image
 * models, such as gemini-3-pro-image, answer in text as well, so they chat.
 */
export function parseGeminiModels(body: unknown): ListedModel[] {
  const list = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(list)) throw new ModelListError("Gemini sent no model list");
  const models: ListedModel[] = [];
  for (const raw of list as {
    name?: unknown;
    displayName?: unknown;
    supportedGenerationMethods?: unknown;
  }[]) {
    if (typeof raw?.name !== "string") continue;
    const id = raw.name.replace(/^models\//, "");
    const methods = raw.supportedGenerationMethods;
    const chat =
      Array.isArray(methods) && methods.includes("generateContent") && !MEDIA_ONLY.test(id);
    models.push({ id, label: nameOr(raw.displayName, id), efforts: [], chat });
  }
  return models;
}

/** Anthropic's model list. Every Claude model chats. */
export function parseAnthropicModels(body: unknown): ListedModel[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new ModelListError("Anthropic sent no model list");
  const models: ListedModel[] = [];
  for (const raw of data as { id?: unknown; display_name?: unknown }[]) {
    if (typeof raw?.id !== "string" || !raw.id) continue;
    models.push({ id: raw.id, label: nameOr(raw.display_name, raw.id), efforts: [], chat: true });
  }
  return models;
}

/** Runs a CLI in the environment it is given, which childEnv has already stripped of keys. */
function runCommand(
  command: string,
  args: string[],
  signal: AbortSignal,
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = crossSpawn(command, args, {
      env,
      signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.on("error", (error) => reject(new ModelListError(`${command} failed: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else {
        const detail = err.trim().split(/\r?\n/)[0] || `exit code ${code}`;
        reject(new ModelListError(`${command} models failed: ${detail}`));
      }
    });
  });
}

async function getJson(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  provider: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchFn(url, { headers, signal });
  } catch {
    throw new ModelListError(`Could not reach ${provider}`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ModelListError(`${provider} returned HTTP ${response.status} for its model list`);
  }
  return response.json().catch(() => {
    throw new ModelListError(`${provider} sent a model list that isn't JSON`);
  });
}

function apiKeyOf(backend: Backend, env: Env): string {
  const key = backend.apiKey ?? (backend.apiKeyEnv ? env[backend.apiKeyEnv] : undefined);
  if (!key?.trim()) throw new ModelListError(`${backend.apiKeyEnv ?? "An API key"} is not set`);
  return key.trim();
}

/**
 * The lister for a backend's adapter, or undefined for one that can't list its models. Keys go
 * only in request headers, never in a URL or an error.
 */
export function modelLister(adapter: string, deps: ListerDeps = {}): ModelLister | undefined {
  const fetchFn = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const env = deps.env ?? process.env;
  const run = deps.run ?? runCommand;
  switch (adapter) {
    case "agy":
      return async (backend, signal) => {
        // The same environment a prompt to this backend gets: its env, its own sign-in, no keys.
        const childEnvironment = childEnv(backend, env);
        const output = await run(backend.command ?? "agy", ["models"], signal, childEnvironment);
        const models = parseAgyModels(output);
        if (!models.length) {
          throw new ModelListError("agy listed no models. Run agy once to check its sign-in");
        }
        return models;
      };
    case "openai":
      return async (backend, signal) => {
        if (!backend.baseUrl) throw new ModelListError("No baseUrl to list models from");
        const headers = { authorization: `Bearer ${apiKeyOf(backend, env)}` };
        const url = `${backend.baseUrl.replace(/\/+$/, "")}/models`;
        const host = new URL(url).host;
        return parseOpenAiModels(await getJson(fetchFn, url, headers, signal, host));
      };
    case "gemini":
      return async (backend, signal) => {
        const headers = { "x-goog-api-key": apiKeyOf(backend, env) };
        return parseGeminiModels(await getJson(fetchFn, GEMINI_URL, headers, signal, "Gemini"));
      };
    case "anthropic":
      return async (backend, signal) => {
        const credential = claudeCredential(backend, env);
        // An `ant auth login` sign-in is read only by the Anthropic SDK, so only a key lists.
        if (credential.type !== "api-key") {
          throw new ModelListError("Anthropic's model list needs an API key");
        }
        const headers = { "x-api-key": credential.apiKey, "anthropic-version": ANTHROPIC_VERSION };
        const body = await getJson(fetchFn, ANTHROPIC_URL, headers, signal, "Anthropic");
        return parseAnthropicModels(body);
      };
    default:
      return undefined;
  }
}

/** Every adapter's lister that this package ships. */
export function defaultListers(deps: ListerDeps = {}): Record<string, ModelLister> {
  const listers: Record<string, ModelLister> = {};
  for (const adapter of ["agy", "openai", "gemini", "anthropic"]) {
    listers[adapter] = modelLister(adapter, deps) as ModelLister;
  }
  return listers;
}

export interface ModelList {
  /** The last list the provider gave, or null before one arrives. */
  models: ListedModel[] | null;
  checkedAt: number | null;
  error: string | null;
}

export interface ModelListsOptions {
  /** How long a list is reused before the provider is asked again. */
  ttlMs?: number;
  /** How long one read may take. */
  timeoutMs?: number;
  now?: () => number;
}

interface Entry extends ModelList {
  attemptedAt: number;
  pending: Promise<void> | null;
}

/**
 * Caches each account's model list. A list stays until a new one replaces it, so a provider
 * that can't be reached for a while leaves the last list in place rather than none.
 */
export class ModelLists {
  private readonly listers: Record<string, ModelLister>;
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(listers: Record<string, ModelLister>, options: ModelListsOptions = {}) {
    this.listers = listers;
    this.ttlMs = options.ttlMs ?? 60 * 60_000;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
  }

  /** Whether an account's models can be listed through this backend's adapter. */
  canList(backend: Backend): boolean {
    return Boolean(this.listers[backend.adapter]);
  }

  /**
   * Lists the models of each account the given backends belong to, through the first of its
   * backends whose adapter has a lister, when the last list is stale or with force. Pass only
   * backends that are set up. Failures are kept per account, never thrown.
   */
  async refresh(backends: Backend[], force = false): Promise<void> {
    const byAccount = new Map<string, Backend>();
    for (const backend of backends) {
      if (!byAccount.has(backend.account) && this.canList(backend)) {
        byAccount.set(backend.account, backend);
      }
    }
    await Promise.all([...byAccount.values()].map((backend) => this.refreshOne(backend, force)));
  }

  private refreshOne(backend: Backend, force: boolean): Promise<void> {
    const lister = this.listers[backend.adapter] as ModelLister;
    const now = this.now();
    const entry = this.entries.get(backend.account) ?? {
      models: null,
      checkedAt: null,
      error: null,
      attemptedAt: -Infinity,
      pending: null,
    };
    if (entry.pending) return entry.pending;
    if (!force && now - entry.attemptedAt < this.ttlMs) return Promise.resolve();
    entry.attemptedAt = now;
    this.entries.set(backend.account, entry);

    // The deadline rejects on its own, so a lister that ignores the abort can't hold refresh up.
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Rejected before the abort, so this message wins over the lister's own abort error.
        reject(new ModelListError("The provider did not list its models in time"));
        controller.abort();
      }, this.timeoutMs);
      timer.unref();
    });
    entry.pending = Promise.race([lister(backend, controller.signal), deadline])
      .then(
        (models) => {
          entry.models = models;
          entry.checkedAt = this.now();
          entry.error = null;
        },
        (error: unknown) => {
          entry.error = error instanceof Error ? error.message : "Could not list models";
        },
      )
      .finally(() => {
        clearTimeout(timer);
        entry.pending = null;
      });
    return entry.pending;
  }

  get(accountId: string): ModelList {
    const entry = this.entries.get(accountId);
    if (!entry) return { models: null, checkedAt: null, error: null };
    return { models: entry.models, checkedAt: entry.checkedAt, error: entry.error };
  }
}

/**
 * Whether a backend's model is listed: the same id, {effort} slot and all, or one effort level
 * of a listed model with a slot, such as "gemini-4-hydrogen-low" for a listed
 * "gemini-4-hydrogen-{effort}" with low among its efforts.
 */
export function listsModel(models: ListedModel[], model: string): boolean {
  return models.some(
    (listed) =>
      listed.id === model ||
      (listed.id.includes(EFFORT_SLOT) &&
        listed.efforts.some((level) => listed.id.replaceAll(EFFORT_SLOT, level) === model)),
  );
}

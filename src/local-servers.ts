/**
 * Model servers on this computer, such as Ollama and LM Studio, reached through the openai
 * adapter. They need no key, so what makes one usable is that it's running.
 */
import type { Backend } from "./types.ts";

/** The server that uses each port by default, so a message can name it. */
const DEFAULT_PORTS: Record<string, string> = { "11434": "Ollama", "1234": "LM Studio" };

/** A URL on a loopback address, or null for any other host and for text that isn't a URL. */
function loopbackUrl(baseUrl: string | undefined): URL | null {
  if (!baseUrl || !URL.canParse(baseUrl)) return null;
  const url = new URL(baseUrl);
  // URL has already lowercased the name and written any IPv4 address in its dotted form.
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  return loopback ? url : null;
}

/** Whether a backend is a server on this computer, which may leave out apiKeyEnv. */
export function isLocalBackend(backend: Pick<Backend, "adapter" | "baseUrl">): boolean {
  return backend.adapter === "openai" && loopbackUrl(backend.baseUrl) !== null;
}

const portOf = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");

function notRunning(url: URL): string {
  const port = portOf(url);
  const name = DEFAULT_PORTS[port];
  return name
    ? `${name} isn't running on port ${port}`
    : `No local server is running on port ${port}`;
}

function notAnswering(url: URL): string {
  const port = portOf(url);
  return `${DEFAULT_PORTS[port] ?? "The local server"} on port ${port} isn't answering`;
}

export interface LocalServersOptions {
  fetch?: typeof fetch;
  /** How long an answer is reused before the server is asked again. */
  ttlMs?: number;
  /** How long a server gets to answer. */
  timeoutMs?: number;
  now?: () => number;
}

interface Entry {
  /** Why the server can't be used, or null when it answered. */
  reason: string | null;
  checkedAt: number;
  pending: Promise<void> | null;
}

/**
 * Remembers which local servers answer. `refresh` asks them, and `reason` gives the last answer
 * at once, for checkBackend and describeProviders, which don't wait on anything.
 */
export class LocalServers {
  private readonly entries = new Map<string, Entry>();
  private readonly fetch: typeof fetch;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: LocalServersOptions = {}) {
    this.fetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    this.ttlMs = options.ttlMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * Asks each local server among these backends whether it's there, when its last answer is stale
   * or with force. Remote backends are skipped. Never throws.
   */
  async refresh(backends: Backend[], force = false): Promise<void> {
    const urls = new Set(
      backends.filter(isLocalBackend).map((backend) => backend.baseUrl as string),
    );
    await Promise.all([...urls].map((url) => this.refreshOne(url, force)));
  }

  private refreshOne(baseUrl: string, force: boolean): Promise<void> {
    const entry = this.entries.get(baseUrl);
    if (entry?.pending) return entry.pending;
    if (entry && !force && this.now() - entry.checkedAt < this.ttlMs) return Promise.resolve();
    const next: Entry = entry ?? { reason: null, checkedAt: -Infinity, pending: null };
    if (!entry) {
      next.reason = `${new URL(baseUrl).host} hasn't been checked yet`;
      this.entries.set(baseUrl, next);
    }
    next.pending = this.ask(baseUrl).then((reason) => {
      next.reason = reason;
      next.checkedAt = this.now();
      next.pending = null;
    });
    return next.pending;
  }

  private async ask(baseUrl: string): Promise<string | null> {
    try {
      // Any status means a server is there: one that wants a key answers 401 without it.
      const response = await this.fetch(`${baseUrl}/models`, {
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      await response.body?.cancel();
      return null;
    } catch (error) {
      const url = new URL(baseUrl);
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return timedOut ? notAnswering(url) : notRunning(url);
    }
  }

  /** Why a local backend's server can't be used, or null when it answered or isn't local. */
  readonly reason = (backend: Backend): string | null => {
    if (!isLocalBackend(backend)) return null;
    const baseUrl = backend.baseUrl as string;
    const entry = this.entries.get(baseUrl);
    return entry ? entry.reason : `${new URL(baseUrl).host} hasn't been checked yet`;
  };
}

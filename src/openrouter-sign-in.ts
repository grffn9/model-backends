import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ConnectError, isOutage } from "./catalog.ts";
import type { FetchFn } from "./catalog.ts";

/**
 * Connecting OpenRouter by signing in, with OAuth PKCE: the person approves at OpenRouter, which
 * comes back to the app's callback with a one-time code, and the app exchanges the code and its
 * verifier for a key OpenRouter makes for this app. The person can see and revoke that key in
 * their OpenRouter settings. https://openrouter.ai/docs/use-cases/oauth-pkce
 */
export const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
export const OPENROUTER_KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
/** OpenRouter's codes last 10 minutes, so a sign-in left longer is dropped. */
export const SIGN_IN_TTL_MS = 10 * 60_000;
const EXCHANGE_TIMEOUT_MS = 10_000;
const CODE = /^[A-Za-z0-9._~-]{1,500}$/;

/** What an app keeps, privately, between sending the person to OpenRouter and the callback. */
export interface PendingSignIn {
  state: string;
  verifier: string;
  createdAt: number;
  /** Whose sign-in it is, such as a user id, so another user's callback can't finish it. */
  owner?: string;
}

export interface StartOptions {
  now?: number;
  owner?: string;
  /** For tests: the random bytes the verifier and state are made from. */
  random?: (size: number) => Buffer;
}

const base64url = (bytes: Buffer) => bytes.toString("base64url");

/** The S256 code challenge for a PKCE verifier. */
export function codeChallenge(verifier: string): string {
  return base64url(createHash("sha256").update(verifier).digest());
}

function checkCallback(callbackUrl: string): void {
  let url: URL;
  try {
    url = new URL(callbackUrl);
  } catch {
    throw new ConnectError("unavailable", "The sign-in callback must be a full http(s) URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ConnectError("unavailable", "The sign-in callback must be a full http(s) URL");
  }
}

/**
 * Begins a sign-in: a fresh verifier, its S256 challenge and a state, and the OpenRouter link to
 * send the person to. OpenRouter accepts any localhost port as the callback, and an https one.
 * Keep `pending` where only the app can read it until the callback comes back.
 */
export function startOpenRouterSignIn(
  callbackUrl: string,
  options: StartOptions = {},
): { url: string; pending: PendingSignIn } {
  checkCallback(callbackUrl);
  const random = options.random ?? randomBytes;
  const verifier = base64url(random(48));
  const state = base64url(random(24));
  const query = new URLSearchParams({
    callback_url: callbackUrl,
    code_challenge: codeChallenge(verifier),
    code_challenge_method: "S256",
    state,
  });
  return {
    url: `${OPENROUTER_AUTH_URL}?${query}`,
    pending: {
      state,
      verifier,
      createdAt: options.now ?? Date.now(),
      ...(options.owner === undefined ? {} : { owner: options.owner }),
    },
  };
}

/** Exchanges a callback's code and the sign-in's verifier for an OpenRouter key. */
export async function exchangeOpenRouterCode(
  code: string,
  verifier: string,
  options: { fetch?: FetchFn; timeoutMs?: number } = {},
): Promise<string> {
  if (!CODE.test(code)) {
    throw new ConnectError("refused", "OpenRouter sent back no sign-in code: connect again");
  }
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(OPENROUTER_KEYS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
      signal: AbortSignal.timeout(options.timeoutMs ?? EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    throw new ConnectError("unreachable", "Couldn't reach OpenRouter to finish signing in");
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (isOutage(response.status)) {
      throw new ConnectError(
        "unreachable",
        `OpenRouter couldn't finish the sign-in (HTTP ${response.status}): connect again`,
      );
    }
    throw new ConnectError(
      "refused",
      `OpenRouter refused the sign-in (HTTP ${response.status}): connect again`,
    );
  }
  let key: unknown;
  try {
    key = ((await response.json()) as { key?: unknown } | null)?.key;
  } catch {
    key = undefined;
  }
  if (typeof key !== "string" || !key.trim()) {
    throw new ConnectError("refused", "OpenRouter sent back no key: connect again");
  }
  return key.trim();
}

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/**
 * Checks a callback against the sign-in it should finish: the same state, the same owner, and
 * not older than SIGN_IN_TTL_MS. A ConnectError ("expired") otherwise. The caller deletes the
 * pending sign-in before calling this, so each is used once whatever the outcome.
 */
export function checkCallbackState(
  pending: PendingSignIn | undefined,
  state: string,
  options: { now?: number; owner?: string } = {},
): PendingSignIn {
  const again = "That sign-in has expired or was already used: connect again";
  const age = (options.now ?? Date.now()) - (pending?.createdAt ?? Number.NaN);
  if (
    !pending ||
    !sameText(state, pending.state) ||
    (pending.owner ?? "") !== (options.owner ?? "") ||
    !(age >= 0 && age <= SIGN_IN_TTL_MS)
  ) {
    throw new ConnectError("expired", again);
  }
  return pending;
}

/**
 * Sign-ins under way, kept in memory for an app whose callback lands in the same process, such
 * as a local server or a CLI's localhost callback. Each is used once and lasts 10 minutes. An
 * app with several processes keeps PendingSignIn itself and calls the functions above.
 */
export class OpenRouterSignIns {
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly now: () => number;
  private readonly fetchFn: FetchFn | undefined;

  constructor(options: { now?: () => number; fetch?: FetchFn } = {}) {
    this.now = options.now ?? Date.now;
    this.fetchFn = options.fetch;
  }

  /** The link to send the person to. */
  start(callbackUrl: string, owner?: string): string {
    const now = this.now();
    for (const [state, sign] of this.pending) {
      if (now - sign.createdAt > SIGN_IN_TTL_MS) this.pending.delete(state);
    }
    const { url, pending } = startOpenRouterSignIn(callbackUrl, {
      now,
      ...(owner === undefined ? {} : { owner }),
    });
    this.pending.set(pending.state, pending);
    return url;
  }

  /** The key for a callback's code and state. The sign-in is used up either way. */
  async finish(code: string, state: string, owner?: string): Promise<string> {
    const found = this.pending.get(state);
    this.pending.delete(state);
    const pending = checkCallbackState(found, state, {
      now: this.now(),
      ...(owner === undefined ? {} : { owner }),
    });
    return exchangeOpenRouterCode(code, pending.verifier, {
      ...(this.fetchFn ? { fetch: this.fetchFn } : {}),
    });
  }
}

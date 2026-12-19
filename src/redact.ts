import { GITHUB_TOKEN_ENVS } from "./github-device.ts";
import { BackendError } from "./types.ts";
import type { Backend } from "./types.ts";

type Env = Record<string, string | undefined>;
type Keys = readonly (string | undefined)[];

/** What an error shows in place of a key. */
const PLACEHOLDER = "[key]";
/** Anything shorter is a stand-in for a server that needs no key, such as "ollama", and is a word. */
const SHORTEST_KEY = 8;
/** The variables that sign a CLI in, whose values it may print. */
const SIGN_IN_ENVS = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", ...GITHUB_TOKEN_ENVS];

/** Every key or token a backend's calls may carry: its own, then any a CLI signs in with. */
export function keysInUse(backend: Backend, env: Env = process.env): (string | undefined)[] {
  return [
    backend.apiKey ?? (backend.apiKeyEnv ? env[backend.apiKeyEnv] : undefined),
    ...SIGN_IN_ENVS.flatMap((name) => [backend.login?.[name], backend.env[name], env[name]]),
  ];
}

/**
 * The text with [key] in place of each key, also where one is written as in a URL or in JSON.
 * Providers do quote keys: Google names a suspended one in full. Call it before shortening a
 * text, since a key cut in half no longer matches.
 */
export function redactKeys(text: string, keys: Keys): string {
  const forms = new Set<string>();
  for (const value of keys) {
    const key = value?.trim().toWellFormed();
    if (!key || key.length < SHORTEST_KEY) continue;
    forms.add(key).add(encodeURIComponent(key)).add(JSON.stringify(key).slice(1, -1));
  }
  // Longest first, so a key that contains another is replaced whole.
  return [...forms]
    .sort((a, b) => b.length - a.length)
    .reduce((clean, form) => clean.replaceAll(form, PLACEHOLDER), text);
}

/** The same failure without the keys. Its kind and the rest of its text stay as they were. */
export function redactError(error: BackendError, keys: Keys): BackendError {
  const message = redactKeys(error.message, keys);
  return message === error.message
    ? error
    : new BackendError(error.kind, message, error.retryAfterMs);
}

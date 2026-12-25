import { GITHUB_TOKEN_ENVS } from "./github-device.ts";
import { addressSecrets, headerSecrets } from "./mcp-secrets.ts";
import { BackendError } from "./types.ts";
import type { Backend } from "./types.ts";

type Env = Record<string, string | undefined>;
type Keys = readonly (string | undefined)[];

/** What an error shows in place of a key. */
const PLACEHOLDER = "[key]";
/** Anything shorter is a stand-in for a server that needs no key, such as "ollama", and is a word. */
const SHORTEST_KEY = 8;
/** The variables that sign a CLI in, whose values it may print. */
const SIGN_IN_ENVS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_ACCESS_TOKEN",
  "CODEX_API_KEY",
  ...GITHUB_TOKEN_ENVS,
];
/**
 * A name that says its value is a secret. A CLI can be given any variable, and Codex's config can
 * name any for a provider's key, so the list above can't have them all. CLAUDE_CODE_CLIENT_KEY is
 * the path of a key file, PWD the working folder and GIT_ASKPASS a program. A number may follow, as
 * in OPENAI_API_KEY_2.
 */
const SECRET_NAME =
  /(?:(?:^|_)(?:TOKEN|SECRET|PASSPHRASE|PASS|PAT|(?<!_CLIENT_)KEY)|PASSWORD|PASSWD|_PWD|APIKEY)(?:_?\d+)?$/i;
/** Holds a header on each line, and a CLI may quote one header's value alone. */
const HEADERS_NAME = /^ANTHROPIC_CUSTOM_HEADERS$/i;

/** Whether a variable signs a CLI in, or its name says it is a secret. */
export function isSecretName(name: string): boolean {
  return SIGN_IN_ENVS.includes(name.toUpperCase()) || SECRET_NAME.test(name);
}

/**
 * The values in a set of variables that sign a CLI in, or whose names say they are secrets, and
 * the password in any address, as in DATABASE_URL or HTTPS_PROXY.
 */
export function secretsIn(variables: unknown): string[] {
  return Object.entries(variables ?? {}).flatMap(([name, value]) =>
    typeof value !== "string"
      ? []
      : [
          ...(isSecretName(name) ? [value] : []),
          ...(HEADERS_NAME.test(name) ? headerSecrets(value) : []),
          ...addressSecrets(value),
        ],
  );
}

/**
 * Every key or token a backend's calls may carry: its own, then any a CLI signs in with. Pass
 * them to redactKeys or redactError.
 */
export function keysInUse(backend: Backend, env: Env = process.env): (string | undefined)[] {
  return [
    backend.apiKey ?? (backend.apiKeyEnv ? env[backend.apiKeyEnv] : undefined),
    ...secretsIn(backend.login),
    ...secretsIn(backend.env),
    ...secretsIn(Object.fromEntries(SIGN_IN_ENVS.map((name) => [name, env[name]]))),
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

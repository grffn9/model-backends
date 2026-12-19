import { GITHUB_TOKEN_ENVS } from "./github-device.ts";
import { BackendError } from "./types.ts";
import type { Backend, McpServer } from "./types.ts";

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
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CODEX_ACCESS_TOKEN",
  "CODEX_API_KEY",
  ...GITHUB_TOKEN_ENVS,
];
/**
 * A name that says its value is a secret. A CLI can be given any variable, and Codex's config can
 * name any for a provider's key, so the list above can't have them all. CLAUDE_CODE_CLIENT_KEY is
 * the path of a key file.
 */
const SECRET_NAME = /_(TOKEN|SECRET|PASSWORD|PASSPHRASE|(?<!_CLIENT_)KEY)$/i;

/** The values in a set of variables that sign a CLI in, or whose names say they are secrets. */
export function secretsIn(variables: unknown): string[] {
  return Object.entries(variables ?? {}).flatMap(([name, value]) =>
    typeof value === "string" && (SIGN_IN_ENVS.includes(name) || SECRET_NAME.test(name))
      ? [value]
      : [],
  );
}

/** A flag that takes a value, and one given where a value was expected. */
const FLAG = /^--?[A-Za-z][\w-]*$/;
const ONLY_FLAG = /^(?:--[a-z][a-z-]*|-[A-Za-z]{1,2})$/;
/** Flags, headers and settings whose value is, or may be, a password or token. */
const SECRET_LABEL = /key|token|secret|pass|pwd|auth(?!or)|cred|bearer|header|cookie|session|pat$/i;
const SECRET_SHORT_FLAG = /^-[Hkpu]$/;
const VARIABLE = /^[A-Z][A-Z0-9_]*$/;
/**
 * Each `name=value` and `name: value`, without a header's scheme. It takes up no characters, so a
 * name inside another's value is found too, as in a URL's query.
 */
const NAMED =
  /(?<![\w-])(?=([\w-]+)["']?\s*[=:]\s*(?!\/\/)["']?(?:(?:basic|bearer|token)\s+)?([^\s"'&;,]+))/gi;
/** The password in an address, such as a database's. */
const URL_PASSWORD = /:\/\/[^\s/:@]*:([^\s/]+)@/g;

/** Whether letters and digits are mixed as in a token, and not as in `claude-opus-5` or `n8n`. */
const looksRandom = (piece: string) =>
  piece
    .split(/[-._]/)
    .some((word) => word.length >= SHORTEST_KEY && /\d[A-Za-z]|[A-Za-z]\d{5}/.test(word));

/** A value as it is, and as it reads when it was written for a URL. */
function decoded(value: string): string[] {
  try {
    return [value, decodeURIComponent(value)];
  } catch {
    return [value];
  }
}

/** What may be secret in one argument. `labelled` when the flag or name before it says it is. */
function secretsInArg(arg: string, labelled: boolean): string[] {
  const [, name = "", value] = /^([\w-]+)=([^]*)$/.exec(arg) ?? [];
  if (value !== undefined && !labelled) {
    return secretsInArg(value, SECRET_LABEL.test(name) || VARIABLE.test(name));
  }
  // An address is no secret itself, only what is in it.
  const secret = labelled && !/^https?:\/\/\S+$/i.test(arg);
  return [
    ...(secret ? [arg] : []),
    ...[...arg.matchAll(NAMED)].flatMap(([, label = "", own = ""]) =>
      secret || SECRET_LABEL.test(label) ? decoded(own) : [],
    ),
    ...[...arg.matchAll(URL_PASSWORD)].flatMap(([, password = ""]) => decoded(password)),
    ...arg.split(/[^\w.-]+/).filter(looksRandom),
  ];
}

function secretsInArgs(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => {
    const before = args[index - 1] ?? "";
    const named = SECRET_SHORT_FLAG.test(before) || SECRET_LABEL.test(before);
    const labelled = FLAG.test(before) && named && !ONLY_FLAG.test(arg);
    // A whole command in one argument, as in `sh -c "server --token abc"`.
    const words = arg.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, ""));
    return [...secretsInArg(arg, labelled), ...(words.length > 1 ? secretsInArgs(words) : [])];
  });
}

/**
 * What an MCP server is started with that is, or may be, a secret: all its variables, and the
 * tokens on its command line, where many servers take theirs. The rest of the command line, such
 * as a package or folder, stays readable.
 */
export function secretsOf({ command, args, env }: McpServer): string[] {
  return [...Object.values(env ?? {}), ...secretsInArgs([command, ...args])];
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
    ...SIGN_IN_ENVS.map((name) => env[name]),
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

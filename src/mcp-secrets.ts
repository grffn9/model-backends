import type { McpServer } from "./types.ts";

/** What a flag, variable, header or setting is called when its value is a password or token. */
const SECRET_NAME =
  /key|token|secret|pass|phrase|pw|auth(?!or(?!iz))|cred|bearer|cookie|session|jwt|mnemonic|private|seed|pat$|^(?:code|sig)$/i;
/** The same words in a name for something about the secret, as in `--auth-type` or `KEY_FILE`. */
const ABOUT_SECRET =
  /(?:mode|type|method|scheme|provider|name|limit|timeout|file|dir|path|host|port|ur[il]|env)$/i;
const ONLY_FLAG = /^(?:--[a-z][a-z-]*|-[A-Za-z]{1,2})$/;
const HEADER_FLAG = /^(?:--?headers?|-H)$/;
const USER_FLAG = /^(?:--user|-u)$/;
/** A shell's flag for the command to run, which then comes as one argument. */
const RUNS_COMMAND = /^(?:-l?c|\/[ck])$/i;
const HARMLESS_HEADER = /^(?:accept|content|host|origin|referer|user-agent)/i;

/** An address shows where a server connects, so only the secrets inside one are removed. */
const ADDRESS = /^[a-z][a-z\d+.-]*:\/\/\S+$/i;
const ADDRESS_PASSWORD = /:\/\/([^\s/:@]*):(?!\d+[?#])([^\s/]+)@/g;
/** A database's address without `://`: `me:pass@tcp(host)/db`, `me:pass@host`, `me/pass@host:1/db`. */
const SHORT_ADDRESS =
  /^(?!(?:[a-z]|docker|file|git|github|gitlab|jsr|npm|workspace):)(?:([^\s/:@]+):(?!\/\/)(\S+)@(?!sha\d+:)[\w.([-]+|([^\s/:@]+)\/(\S+)@[\w.-]+:\d+\/)/;

/** A folder or file in full. A token can start with a slash too, but then often has + or = in it. */
const PATH = /^(?:[a-z]:[\\/]|\\\\|~?\/|~\\|\.{1,2}[\\/])[^+=]*$/i;
const FILE = /^[\w.-]+\.(?:[cm]?[jt]s|db|env|jar|json|pem|py|sqlite3?|toml|ya?ml)$/i;
/** A variable's name or a placeholder for it, as in `--api-key-env NOTES_KEY` or `${NOTES_KEY}`. */
const VARIABLE = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|\$\{?[A-Z][A-Z0-9_]*\}?)$/;
/** Ports, and a host or address with them, as in `8080:8080` and `127.0.0.1:3000`. */
const NETWORK = /^(?:[\w.-]+:)?\d{1,5}(?:[.:]\d{1,5})*$/;
/** What runs a package, whose own `-p` names one. */
const RUNS_PACKAGE = /(?:^|[\\/])(?:bunx|npx|pnpx|uvx)(?:\.(?:cmd|exe))?$/i;
const PACKAGE = /^(?:@[\w.-]+\/[\w.-]+(?:@[\w.-]+)?|[\w.-]+@\d[\w.-]*)$/;
/** Everything packages, hosts, versions, models and lists of them are written with. */
const PLAIN = /^[\w@.,/\\:~^*-]*$/;
/** A value with no flag's name to say what it is: a password seldom has only two of the three. */
const MIXED = /^(?=[^/]*[a-z])(?=[^/]*[A-Z])(?=[^/]*\d)[^/]*$/;
/** An ordinary setting, such as `production`, `us-east-1` or `notes,tasks`. */
const ORDINARY = /^(?:[a-z]+(?:[-_.,/:][a-z\d]+)*|\d+)$/;
/** What databases are first set up with: no secret, and words that other text needs. */
const DEFAULT_PASSWORD = /^(?:changeme|minioadmin|password|postgres(?:ql)?)$/i;

/**
 * Each `name=value` and `name: value`, with the value in quotes or not. It takes up no characters,
 * so a name inside another's value is found too, as in an address's query.
 */
const PAIR =
  /(?<![\w-])(?=([\w-]+)(?:\\*["'])?\s*[=:]\s*(?!\/\/)(?:(\\*["'])(.{1,4096}?)\2|((?:[\w-]*(?:basic|bearer|key|token)\s+)?[^\s"'&;,]+)))/gis;
/** The token in a header's value, as in `Bearer abc`. */
const AFTER_SCHEME = /^[\w-]*(?:basic|bearer|key|token)\s+(\S+)$/i;
/** `NAME=value`, and not the end of a token such as `YWJj==`. */
const ASSIGNED = /^(-{0,2}[\w-]+)=([^=][^]*)$/;

const isSecretName = (name: string) => SECRET_NAME.test(name) && !ABOUT_SECRET.test(name);

/** Whether letters and digits are mixed as in a token, and not as in `web3dashboard` or `k8s`. */
function looksRandom(word: string): boolean {
  const runs = word.split(/(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)/i).length;
  return word.length >= 16 ? runs > 1 : word.length >= 8 && runs > 3;
}
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const randomPieces = (text: string) =>
  text
    .split(/[^\w.-]+/)
    .filter((piece) => UUID.test(piece) || piece.split(/[-._]/).some(looksRandom));

/** Whether a value says where something is, and so can't be the secret itself. */
const isPlace = (value: string) =>
  (PATH.test(value) || FILE.test(value) || VARIABLE.test(value)) && !randomPieces(value).length;

/** Whether a value is plainly no secret, when its name doesn't say that it is one. */
function isPlain(name: string, value: string): boolean {
  if (name && !name.startsWith("-")) return ORDINARY.test(value) || NETWORK.test(value);
  return PLAIN.test(value) && (name !== "" || !MIXED.test(value));
}

/** A secret as it is given, and the forms of it that may be quoted by themselves. */
function formsOf(secret: string): string[] {
  const forms = [secret, AFTER_SCHEME.exec(secret)?.[1] ?? secret];
  try {
    return [...forms, decodeURIComponent(secret)];
  } catch {
    return forms;
  }
}

/** The secrets written inside a longer value, such as an address, a header or JSON. */
function secretsWithin(text: string): string[] {
  const pairs = [...text.matchAll(PAIR)].flatMap(([, name = "", , quoted, bare = ""]) => {
    const value = quoted ?? bare;
    return isSecretName(name) && !ADDRESS.test(value) && !isPlace(value) ? formsOf(value) : [];
  });
  const [, user, password, owner, ownerPassword] = SHORT_ADDRESS.exec(text) ?? [];
  const passwords = [
    ...[...text.matchAll(ADDRESS_PASSWORD)].map(([, name, value]) => [name, value]),
    [user, password],
    [owner, ownerPassword],
  ].flatMap(([name, value]) => (value && value !== name ? formsOf(value) : []));
  // A token in an address's path, where its signs are written as %2F and the like.
  const encoded = text
    .split(/[\s"'/?&=#]+/)
    .filter((part) => /%[\da-f]{2}/i.test(part) && looksRandom(part.replace(/%[\da-f]{2}/gi, "")));
  return [...pairs, ...passwords, ...encoded.flatMap(formsOf), ...randomPieces(text)];
}

/** Everything that may be secret in a value given for `name`: a flag, a variable or nothing. */
function secretsInValue(name: string, value: string): string[] {
  // `--env=NOTES_KEY=abc` is NOTES_KEY's value.
  let inner = ASSIGNED.exec(value);
  while (inner && !isSecretName(name)) {
    [, name = "", value = ""] = inner;
    inner = ASSIGNED.exec(value);
  }
  let secret = isSecretName(name);
  const [, label = "", rest = ""] = /^([\w-]+):\s*([^]+)$/.exec(value) ?? [];
  const isHeader = HEADER_FLAG.test(name);
  if (rest && (isHeader || USER_FLAG.test(name)) && !NETWORK.test(value) && !isPlace(value)) {
    if (isHeader && HARMLESS_HEADER.test(label)) return [];
    // The header's name, or the user's, stays readable.
    secret = true;
    value = rest;
  } else if (name === "-p" || name === "-k") {
    secret = !NETWORK.test(value) && !PACKAGE.test(value);
  } else if (!secret && /\s--?[a-z]/i.test(value)) {
    return secretsInCommand(value);
  }
  if (isPlace(value) || (!secret && PATH.test(value))) return [];
  const within = secretsWithin(value);
  const isAddress = ADDRESS.test(value) || SHORT_ADDRESS.test(value);
  return isAddress || (!secret && isPlain(name, value)) ? within : [...formsOf(value), ...within];
}

function secretsInArgs(command: string, args: string[]): string[] {
  const own = args.findIndex((arg) => !arg.startsWith("-"));
  return args.flatMap((arg, index) => {
    const before = args[index - 1] ?? "";
    if (before === "-p" && index === own && RUNS_PACKAGE.test(command)) return [];
    if (RUNS_COMMAND.test(before)) return secretsInCommand(arg);
    if (ONLY_FLAG.test(arg)) return [];
    // `--headers NAME VALUE` gives the name as an argument of its own.
    const isName = before.startsWith("-") || HEADER_FLAG.test(args[index - 2] ?? "");
    return secretsInValue(isName ? before : "", arg);
  });
}

/** Everything that may be secret in a whole command, as in `sh -c "notes --token abc"`. */
function secretsInCommand(command: string): string[] {
  const words = command.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? [];
  const unquoted = words.map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
  const [program = "", ...args] = unquoted;
  return [...secretsWithin(command), ...secretsInArgs(program, args)];
}

/**
 * What an MCP server is started with that is, or may be, a secret, for redactKeys: in its
 * variables, and on its command line, where many servers take a token. Anything that isn't plainly
 * something else counts as one. Flags, packages, folders, hosts and ordinary names don't, so a
 * text that quotes the command can still be followed.
 */
export function mcpSecrets({ command, args, env }: McpServer): string[] {
  const found = [
    ...secretsInCommand(command),
    // From a config file these may be missing, or numbers, whatever their type says.
    ...secretsInArgs(command, (args ?? []).map(String)),
    ...Object.entries(env ?? {}).flatMap(([name, value]) => secretsInValue(name, String(value))),
  ];
  return [...new Set(found)].filter((secret) => !DEFAULT_PASSWORD.test(secret));
}

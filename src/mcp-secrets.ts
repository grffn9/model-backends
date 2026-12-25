import type { McpServer } from "./types.ts";

/** A word that says a name's value is a secret, as in NOTES_API_KEY, --db-password or accessToken. */
const SECRET_WORD =
  /^(?:auth|authorization|bearer|cookies?|cred(?:ential)?s?|jwt|mnemonic|oauth|pat|phrase|pw|session)$|(?:key|token|secret|password|passwd|passphrase|passcode|pwd|(?<!by|com)pass)s?$/i;
/** A last word that makes it a name for something about the secret, as in --auth-type or KEY_FILE. */
const ABOUT_WORD =
  /^(?:audience|dir|domain|enabled|endpoint|env|environment|file|flow|header|host|id|issuer|limit|mechanism|method|mode|name|path|port|prefix|provider|realm|region|scheme|scope|server|source|timeout|ttl|type|ur[il]|user(?:name)?)s?$/i;
/** Before `key`, a word that makes it an identifier, as in SONARQUBE_PROJECT_KEY. */
const IDENTIFIER = /^(?:partition|primary|project|public|sort|space)$/i;
const HEADER_FLAG = /^(?:--?headers?|-H)$/;
const USER_FLAG = /^(?:--user|-u)$/;
const FLAG = /^--?[A-Za-z][\w.-]*$/;
/** A flag and not a token that starts with a dash, where either could stand. */
const ONLY_FLAG = /^(?:--[A-Za-z][A-Za-z-]*|-[A-Za-z]{1,2})$/;
/** A shell's flag for the command to run, which then comes as one argument. */
const RUNS_COMMAND = /^(?:-l?c|\/[ck])$/i;
/** Programs that start others. Their own -p is a port, a project, a version or a package. */
const STARTS_OTHERS = /(?:^|[\\/])(?:bunx|docker|npx|pnpx|podman|uvx?)(?:\.(?:cmd|exe))?$/i;
const HARMLESS_HEADER =
  /^(?:accept|content|host|origin|referer|user-agent)|(?:beta|environment|org(?:anization)?|project|region|toolsets?|version)$/i;

/** Only the secrets inside an address are removed, so that a text still shows where it goes. */
const ADDRESS = /[a-z][a-z\d+.-]*:\/\/[^\s"']+/gi;
const ADDRESS_PASSWORD = /:\/\/([^\s/?#:@]*):([^\s/?#]*)@/;
/** The same with a /, ? or # in the password, which has to be written as %2F and the like. */
const BROKEN_PASSWORD = /:\/\/([^\s:@]*):(\S*)@/;
/** A database's address without `://`: `me:pass@tcp(host)/db`, `me:pass@host`, `me/pass@host:1/db`. */
const SHORT_ADDRESS =
  /^(?!(?:[a-z]|docker|file|git|github|gitlab|jsr|npm|workspace):)(?:(?!jdbc:)([^\s/:@]+):(?!\/\/)(\S+)@(?!sha\d+:)[\w.([-]+|(?:jdbc:oracle:\w+:)?([^\s/:@]+)\/(\S+)@(?:\/\/)?[\w.-]+:\d+[/:])/i;

const FILE = /^[\w.-]+\.(?:[cm]?[jt]s|db|env|jar|json|pem|py|sqlite3?|toml|ya?ml)$/i;
/** A file or folder in full: a name with an ending, or at least two folders deep. */
const PATH =
  /^(?:[a-z]:|~|\.{1,2})?[\\/](?:[\w\s.@()~-]*[\\/]){0,40}(?:[\w\s@()~-]+\.\w{1,6}|(?<=[\\/][\w\s.@()~-]+[\\/])[\w\s.@()~-]*)$/i;
/** Where a value will go, as in `Bearer ${NOTES_TOKEN}`, `$env:NOTES_TOKEN` or `$(cat token.txt)`. */
const PLACEHOLDER = /^(?:\w+\s+)?\$(?:\{[^}]*\}|\([^()]*\)|env:\w+|[A-Z_][A-Z\d_]*)$/;
/** Ports, and a host or address with them, as in `8080:8080` and `127.0.0.1:3000`. */
const NETWORK = /^(?:[\w.-]+:)?\d{1,5}(?:[.:]\d{1,5})*(?:\/(?:tcp|udp))?$/;
/** What databases are first set up with: no secret, and words that other text needs. */
const DEFAULT_PASSWORD = /^(?:changeme|minioadmin|password|postgres(?:ql)?)$/i;

/**
 * Each `name=value` and `name: value`, with the value in quotes or not. It takes up no characters,
 * so a name inside another's value is found too, as in an address's query. A value may have & or ,
 * in it, unless another name follows.
 */
const PAIR =
  /(?<![\w-])(?=([\w-]+)(?:\\*["'])?\s*[=:]\s*(?!\/\/)(?:(\\*["'])(.{1,4096}?)\2|((?:[\w-]*(?:basic|bearer|key|token)\s+)?(?:[^\s"'&;,]|[&,](?=[^\s"'&;,])(?![\w.-]+[=:])){1,4096})))/gis;
/** The token in a header's value, as in `Bearer abc`, but not a word in a sentence. */
const AFTER_SCHEME =
  /(?:(?:^|["':=]\s*)[\w-]*(?:basic|bearer|key|token)|\sbearer)\s+([^\s"',;]+)/gi;
/** `NAME=value`, and not the end of a token such as `YWJj==`. */
const ASSIGNED = /^(-{0,2}[\w-]+)=([^=][^]*)$/;

const BASE64 = /^(?=.*\d)[\w+/-]{16,}={1,2}$/;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
/** One word with letters, digits and a sign that names, versions and paths don't have. */
const LIKE_PASSWORD = /^(?=.*\d)(?=.*[a-z])(?=.*[!#$%&])[^\s/=<>(){}[\]]+$/i;

/** Whether a name says its value is a secret: a flag's, a variable's, a header's or a setting's. */
function isSecretName(name: string): boolean {
  const words = name.split(/[-_.]+|(?<=[a-z\d])(?=[A-Z])/).filter(Boolean);
  // `code` and `sig` are what some addresses call the key in their query.
  if (/^(?:code|sig)$/i.test(name)) return true;
  return (
    words.some((word) => SECRET_WORD.test(word)) &&
    !ABOUT_WORD.test(words.at(-1) ?? "") &&
    !(/^keys?$/i.test(words.at(-1) ?? "") && IDENTIFIER.test(words.at(-2) ?? "")) &&
    words[0] !== "no"
  );
}

/** Whether it is words and one number, as in `adventofcode2025` and `WebShop2Tools`. */
const isNumberedName = (word: string) =>
  /^[a-z]+\d{1,4}[a-z]*$/i.test(word) && !/[A-Z](?![a-z]{2})/.test(word);

/** Whether letters and digits are mixed as in a token, and not as in `web3dashboard` or `k8s`. */
function looksRandom(word: string): boolean {
  const runs = word.split(/(?<=\d)(?=[a-z])|(?<=[a-z])(?=\d)/i).length;
  if (word.length < 16) return word.length >= 8 && runs > 3;
  return runs > 1 && !isNumberedName(word);
}
const randomPieces = (text: string) =>
  text
    // A \n written out, as between a key's lines, isn't part of what follows it.
    .split(/\\[nrt]|[^\w.-]+/)
    .filter((piece) => UUID.test(piece) || piece.split(/[-._]/).some(looksRandom));

const isPlace = (value: string) =>
  (PATH.test(value) || FILE.test(value)) && !randomPieces(value).length;

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A value that its name says is a secret, unless it only says where one is. */
function secretIn(value: string): string[] {
  if (PLACEHOLDER.test(value) || isPlace(value) || /^[a-z][a-z\d+.-]*:\/\//i.test(value)) return [];
  // Parts that may be quoted alone: a password after its user, and the lines of a private key.
  return [value, decoded(value), value.replace(/^[^\s:/]*[:/]/, ""), ...value.split(/(?:\\r)?\\n/)];
}

/** The password and tokens in an address. Its other parts stay readable. */
function secretsInAddress(address: string): string[] {
  const [, user, password = ""] =
    ADDRESS_PASSWORD.exec(address) ??
    (URL.canParse(address) ? null : BROKEN_PASSWORD.exec(address)) ??
    [];
  // A part of the path or query can be a token, whose signs may be written as %2F and the like.
  const tokens = address.split(/[/?&=#]+/).filter((part) => {
    const letters = part.replace(/%[\da-f]{2}|[-_]/gi, "");
    return /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])\w{16,}$/.test(letters) && !isNumberedName(letters);
  });
  return [...(password === user ? [] : [password]), ...tokens].flatMap((own) => [
    own,
    decoded(own),
  ]);
}

/** The secrets written inside a longer text, such as an address, a header or JSON. */
function secretsWithin(text: string): string[] {
  const [, user, password, owner, ownerPassword] = SHORT_ADDRESS.exec(text) ?? [];
  return [
    ...[...text.matchAll(PAIR)].flatMap(([, name = "", , quoted, bare = ""]) =>
      isSecretName(name) ? [quoted ?? bare, bare.replace(/[&,].*/s, "")].flatMap(secretIn) : [],
    ),
    ...[...text.matchAll(AFTER_SCHEME)].flatMap(([, token = ""]) => secretIn(token)),
    ...(text.match(ADDRESS) ?? []).flatMap(secretsInAddress),
    ...(password && password !== user ? [password] : []),
    ...(ownerPassword && ownerPassword !== owner ? [ownerPassword] : []),
    ...randomPieces(text),
  ];
}

/** Everything that may be secret in a value given for `name`: a flag, a variable or nothing. */
function secretsInValue(name: string, value: string): string[] {
  const isShort = name === "-p" || name === "-k";
  // `--env=NOTES_KEY=abc` is NOTES_KEY's value, but some tokens have an = in them too.
  let inner = ASSIGNED.exec(value);
  while (inner && !isShort && !isSecretName(name) && !randomPieces(inner[1] ?? "").length) {
    [, name = "", value = ""] = inner;
    inner = ASSIGNED.exec(value);
  }
  let isSecret = isSecretName(name);
  const [, label = "", rest = ""] = /^([\w.+@-]+):(?!\/\/)\s*([^]+)$/.exec(value) ?? [];
  if (rest && (HEADER_FLAG.test(name) || USER_FLAG.test(name))) {
    // The header's name, or the user's, stays readable. A host or a script can stand here too.
    isSecret = !HARMLESS_HEADER.test(label) && !NETWORK.test(value) && !isPlace(value);
    if (isSecret) value = rest;
  } else if (isShort) {
    isSecret = !NETWORK.test(value);
  }
  if (!isSecret && /\s--?[a-z]/i.test(value)) return secretsInCommand(value);
  const whole = isSecret || BASE64.test(value) || LIKE_PASSWORD.test(value);
  return [...(whole ? secretIn(value) : []), ...secretsWithin(value)];
}

/** Whether a -p after these words is a starting program's own, and not the started server's. */
function isStarters(words: string[]): boolean {
  const program = words.findLastIndex((word) => STARTS_OTHERS.test(word));
  if (program === -1) return false;
  const given = words.slice(program + 1);
  const compose = given.indexOf("compose");
  if (compose !== -1) return !given.slice(compose).some((word) => /^(?:exec|run)$/.test(word));
  return given.every((word, index) => {
    const before = given[index - 1] ?? "";
    return (
      /^(?:-.*|run|tool)$/.test(word) ||
      /^(?:-p|--from|--with)$/.test(before) ||
      // A flag's folder or file, and not the script to run.
      (before.startsWith("-") && isPlace(word))
    );
  });
}

function secretsInArgs(command: string, args: string[]): string[] {
  return args.flatMap((arg, index) => {
    const before = args[index - 1] ?? "";
    if (RUNS_COMMAND.test(before)) return secretsInCommand(arg);
    if (ONLY_FLAG.test(arg)) return [];
    // `--headers NAME VALUE` gives the name as an argument of its own.
    const isNamed = FLAG.test(before) || HEADER_FLAG.test(args[index - 2] ?? "");
    const own =
      /^--?[A-Za-z][\w.-]*=/.test(arg) ||
      (before === "-p" && isStarters([command, ...args.slice(0, index - 1)]));
    return secretsInValue(isNamed && !own ? before : "", arg);
  });
}

/** A command's words, without the quotes around them. */
const wordsOf = (command: string) =>
  (command.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"),
  );

/** Everything that may be secret in a whole command, as in `sh -c "notes --token abc"`. */
function secretsInCommand(command: string): string[] {
  const [program = "", ...args] = wordsOf(command);
  return [
    ...secretsWithin(command),
    ...secretsInArgs(program, args),
    ...secretsInValue("", program),
  ];
}

/**
 * The secrets an MCP server is started with, for redactKeys: in its variables, and on its command
 * line, where many servers take a token. They are known by their name, or else by looking like a
 * password or token, so that a text can still name the server's package, folder, host or repo.
 */
export function mcpSecrets({ command, args, env }: McpServer): string[] {
  const found = [
    ...secretsInCommand(command),
    // From a config file these may be missing, or numbers, whatever their type says.
    ...secretsInArgs(command, (args ?? []).map(String)),
    ...Object.entries(env ?? {}).flatMap(([name, value]) => secretsInValue(name, String(value))),
  ];
  return [...new Set(found)].filter(
    (secret) => secret && !DEFAULT_PASSWORD.test(secret) && !PLACEHOLDER.test(secret),
  );
}

/** The passwords in the addresses a text holds, and a token in one, such as a webhook's. */
export function addressSecrets(text: string): string[] {
  if (!text.includes("://")) return [];
  return (text.match(ADDRESS) ?? [])
    .flatMap((address) => [
      ...secretsInAddress(address),
      // A token can stand alone before the host, as in `https://abc@github.com`.
      ...randomPieces(/:\/\/([^\s/?#@]*)@/.exec(address)?.[1] ?? ""),
    ])
    .filter((secret) => secret && !DEFAULT_PASSWORD.test(secret) && !PLACEHOLDER.test(secret));
}

/** The secrets in a text with a `Name: value` header on each line. */
export function headerSecrets(text: string): string[] {
  return text
    .split(/\r?\n/)
    .flatMap((line) => secretsInValue("--header", line.trim()))
    .filter((secret) => secret && !PLACEHOLDER.test(secret));
}

/** Tokens known by how they start: Anthropic's, OpenAI's and OpenRouter's, GitHub's and Google's. */
const KNOWN_TOKEN =
  /\b(?:sk-(?=[\w-]*\d)[\w-]{20,}|gh[opsur]_\w{30,}|github_pat_\w{20,}|AIza[\w-]{30,})/g;

/**
 * The secrets typed into a command an agent runs, for redactKeys. Fewer things count than in
 * mcpSecrets, since a command is any text: `mkdir -p` takes a folder, and a commit's hash looks
 * like a token. So a secret here follows a name that says so, or has the form of a known token.
 */
export function typedSecrets(command: string): string[] {
  const words = wordsOf(command);
  const flagged = words.flatMap((word, index) => {
    const flag = words[index - 1] ?? "";
    const isNamed = /^--/.test(flag) && isSecretName(flag) && !word.startsWith("-");
    const isLabelled = (HEADER_FLAG.test(flag) || USER_FLAG.test(flag)) && /^[^\s:]+:/.test(word);
    return isNamed || isLabelled ? secretsInValue(flag, word) : [];
  });
  const isWord = (text: string) => /^[a-z]+$/i.test(text);
  const named = [...command.matchAll(PAIR)]
    .flatMap(([, name = "", , quoted, bare = ""]) =>
      isSecretName(name) ? [quoted ?? bare, bare.replace(/[&,].*/s, "")].flatMap(secretIn) : [],
    )
    // As in a commit message: "Fix token: handling of old ones".
    .filter((secret) => !(isWord(secret) && command.includes(`: ${secret}`)));
  const afterScheme = [...command.matchAll(AFTER_SCHEME)].flatMap(([, token = ""]) =>
    isWord(token) ? [] : secretIn(token),
  );
  return [
    ...flagged,
    ...named,
    ...afterScheme,
    ...(command.match(KNOWN_TOKEN) ?? []),
    ...addressSecrets(command),
  ].filter((secret) => secret && !PLACEHOLDER.test(secret));
}

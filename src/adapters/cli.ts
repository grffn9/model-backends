import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { spawn as crossSpawn } from "cross-spawn";
import { commandOf } from "../commands.ts";
import { applyEffort } from "../effort.ts";
import { mcpSecrets } from "../mcp-secrets.ts";
import { keysInUse, redactKeys, secretsIn } from "../redact.ts";
import { withoutSecrets } from "../secret-env.ts";
import { prepareMcp } from "./cli-mcp.ts";
import type { McpInvocation, PreparedMcp } from "./cli-mcp.ts";
import { codexFlags, withCodexFlags } from "./codex-flags.ts";
import {
  privateFolder,
  privateFolders,
  privateRepository,
  removeLeftoverJson,
  writePrivateJson,
} from "./private-file.ts";
import { TREE_OPTIONS, processTree } from "./process-tree.ts";
import type { PrivateFile } from "./private-file.ts";
import { AgentStream, parseCopilotUsage, usageSince } from "./agent-stream.ts";
import type { StreamEvent } from "./agent-stream.ts";
import { BackendError } from "../types.ts";
import type {
  Adapter,
  Attachment,
  Backend,
  ChatMessage,
  CliSettings,
  Effort,
  GenerateInput,
  OutputEvent,
  TokenUsage,
} from "../types.ts";

/**
 * The longest command line, as Windows would escape it, that carries its prompt as an argument.
 * Windows' own limit is 32,767 UTF-16 units. One of those is at most 3 bytes of UTF-8, so this
 * also keeps every argument under the 128 KiB Linux allows one.
 */
const COMMAND_LINE_LIMIT = 32_000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
/** Working in a folder can mean implementing a feature end to end, so it gets far longer. */
const AGENT_TIMEOUT_MS = 2 * 60 * 60_000;
/**
 * An agent run is one `claude -p` turn: a command left running in the background is never
 * reported back, because the CLI exits when the turn ends. So Claude Code runs every command in
 * the foreground, and a long one, such as a full test suite, gets up to an hour to finish.
 */
const CLAUDE_COMMAND_TIMEOUT_MS = String(60 * 60_000);
const CLAUDE_AGENT_ENV = {
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  BASH_DEFAULT_TIMEOUT_MS: CLAUDE_COMMAND_TIMEOUT_MS,
  BASH_MAX_TIMEOUT_MS: CLAUDE_COMMAND_TIMEOUT_MS,
};
/** Flag settings outrank the user's own, so an unattended run gets the default style. */
const CLAUDE_LEAN = { outputStyle: "default" };

/** A run's settings (see CliSettings) in the form its CLI takes them. */
export interface SettingsInvocation {
  /** Claude Code: a settings file to pass by path, in place of the ones a lean run passes. */
  claudeFile?: string;
  codex?: CliSettings["codex"];
}

/** Held back so a short "limit reached" reply on exit 0 is not shown as an answer. */
const HOLD_BACK_CHARS = 400;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");
/**
 * Antigravity says "Individual quota reached … RESOURCE_EXHAUSTED (code 429)". Claude Code says
 * "You've hit your session limit", "You've hit your Opus limit" or "You've reached your Fable limit
 * for this week" (test/fixtures/claude-limit-errors.json).
 */
const RATE_LIMIT =
  /usage limit|rate limit|limit reached|(?:hit|reached) your [\w' -]{0,30}?\blimit\b|quota (?:exceeded|exhausted|reached)|resource_exhausted|exceeded your [\w -]{0,30}(?:quota|limit)|too many requests|out of (?:credits|premium requests)|spend cap/i;
/** What a limit message says, each as the whole of its first sentence. */
const LIMIT_SENTENCES = [
  // "You've hit your Opus limit", "You have exceeded your monthly quota", "You hit your spend cap set…"
  String.raw`you(?:['’]ve| have)? (?:hit|reached|exceeded) your [\w.' -]{0,30}?\b(?:limit|quota|spend cap)(?: (?:for|until|set)\b[^\n]*)?`,
  String.raw`(?:you(?:['’]re| are)|your [\w -]{1,20} is) out of (?:credits|premium requests)`,
  // "Usage limit reached", "Individual quota reached", or a model's name: "Fable limit reached"
  String.raw`(?:(?:(?:claude|ai|individual|usage|rate|session|daily|weekly|monthly|spend) )*|[\w.-]+ )(?:limit|quota) (?:reached|exceeded|exhausted)(?: (?:for|until)\b[^\n]*)?`,
  "too many requests",
  "resource_exhausted",
];
/**
 * A CLI's own limit message, printed as the answer of a run that succeeded. The text has to open
 * with one, and the sentence has to end there, since an answer can mention a limit too: "Added
 * rate limit handling", "Rate limit exceeded errors are now retried".
 */
const LIMIT_NOTICE = new RegExp(
  String.raw`^\s*(?:(?:api )?error:?\s+)?(?:\d{3}\s+)?(?:${LIMIT_SENTENCES.join("|")})` +
    // A detail in brackets, then the end, punctuation, or what to do next.
    String.raw`(?:\s*\([^)]*\))?\s*(?:$|[\n|:;·∙•–—]|[.!?](?:\s|$)|-\s|,?\s*(?:please|try|retry|resets?|wait)\b)`,
  "i",
);
/** Copilot's "monthly quota" and Claude Code's "monthly spend limit". */
const MONTHLY_LIMIT = /monthly (?:spend )?(?:quota|limit)/i;
/** A Go-style duration, as in Antigravity's "Resets in 4h48m33s". */
const RESETS_IN = /resets in (?=\d)(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?/i;
/**
 * Codex's reset time, in the machine's local time: "try again at 3:04 PM" when it is today, else
 * "try again at Jan 5th, 2027 3:04 PM" (`format_retry_timestamp` in codex-rs/protocol/src/error.rs).
 */
const TRY_AGAIN_AT =
  /try again at (?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) )?(\d{1,2}):(\d{2}) ([AP]M)\b/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const AUTH =
  /not logged in|please log ?in|sign in again|run .*login|unauthori[sz]ed|authentication (?:failed|required)|invalid api key/i;

/** agy has no flag to disable tools and auto-approves edits in -p runs, so deny them per session. */
const AGY_DENY_ALL_TOOLS = JSON.stringify({
  permissions: {
    deny: ["command(*)", "write_file(*)", "read_file(*)", "read_url(*)", "mcp(*)", "mcp(*/*)"],
  },
});
/**
 * Codex has no single switch for tools, so every default-on feature that gives the model a tool
 * is turned off. Set with -c rather than --disable, which fails on a name a release doesn't have
 * (still so in 0.180.0). From 0.178.0, -c takes only the names that release knew, these among them,
 * so a feature added here later may need --disable.
 */
const CODEX_TOOL_FEATURES = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "sleep_tool",
  "code_mode_host",
  "multi_agent",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "image_generation",
  "tool_suggest",
  "skill_search",
  "hooks",
];
const CODEX_TOOLS_OFF = [
  ...CODEX_TOOL_FEATURES.map((feature) => `features.${feature}=false`),
  "web_search=disabled",
  // Some models get the tools that start subagents even with features.multi_agent off.
  "agents.enabled=false",
];
/**
 * The image types Codex reads, with the extension each is saved under. Codex drops an image of any
 * other type and answers as if nothing had been attached, so no other type is sent to it.
 */
const CODEX_IMAGES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export type SpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcessWithoutNullStreams;

/**
 * A CLI's environment: no secrets (Copilot keeps the host's GitHub token, unless the backend
 * has a person's own login), then the backend's own variables, then its login. A key that Codex's
 * own config names, and that is some backend's apiKeyEnv, has to be among the backend's variables.
 *
 * A Claude Code backend with a baseUrl runs on that Anthropic-compatible host, such as
 * OpenRouter's https://openrouter.ai/api, signed in with its own key: ANTHROPIC_BASE_URL, the
 * key as ANTHROPIC_AUTH_TOKEN, and ANTHROPIC_API_KEY explicitly empty, as OpenRouter asks.
 */
export function childEnv(
  backend: Backend,
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {
    NO_COLOR: "1",
    ...withoutSecrets(base, {
      keepGithubTokens: backend.adapter === "copilot" && !backend.login,
      keepBedrockKey: backend.adapter === "claude-cli" && !backend.login && !backend.baseUrl,
    }),
  };
  for (const [key, value] of Object.entries(backend.env)) {
    if (value) env[key] = value;
  }
  if (backend.adapter === "claude-cli" && backend.baseUrl) {
    const key = backend.apiKey ?? (backend.apiKeyEnv ? base[backend.apiKeyEnv] : undefined);
    env.ANTHROPIC_BASE_URL = backend.baseUrl;
    if (key) env.ANTHROPIC_AUTH_TOKEN = key;
    env.ANTHROPIC_API_KEY = "";
  }
  for (const [key, value] of Object.entries(backend.login ?? {})) {
    if (value) env[key] = value;
    else delete env[key];
  }
  return env;
}

/** The prompt a CLI reads on stdin. CLIs take no system prompt, so instructions lead it. */
export function flatten(messages: ChatMessage[], instructions?: string): string {
  const preamble = instructions?.trim()
    ? `Follow these instructions from the user:\n${instructions.trim()}\n\n`
    : "";
  if (messages.length === 1) return preamble + (messages[0]?.content ?? "");
  const turns = messages.map(
    (message) => `${message.role === "user" ? "User" : "Assistant"}:\n${message.content}`,
  );
  return `${preamble}Continue this conversation. Reply only as the assistant.\n\n${turns.join("\n\n")}`;
}

/**
 * A chat invocation disables tools, so a routed prompt can only produce text. An agent
 * invocation runs in a folder the user picked, with tools on and approvals skipped, since no
 * one is there to approve them; it uses the CLI's own setup, as running it there by hand would.
 * Agents print JSON lines, so each step can be shown as it happens (see agent-stream.ts);
 * `json` says the CLI will print them. Claude Code, Codex and Antigravity chats print JSON too, for
 * the usage it carries. Claude Code and Codex print their answer whole either way, and Antigravity's
 * comes in parts. Copilot writes its usage to `usageFile`.
 * `env` is added to the CLI's environment.
 *
 * Chats read no instructions files from the folders above the sandbox. Antigravity has no setting
 * for that, so its chats run in a sandbox of their own that is a repository (see chatDir).
 *
 * `unattended` is for an agent run no one reads, such as an automated build. Claude Code then
 * uses its default output style rather than one the user wrote for chat, loads MCP servers only
 * from `mcpConfig` (the folder's own .mcp.json, or none), and moves the per-folder parts of its
 * system prompt into the first message, so runs in different folders share a prompt cache.
 * Hooks, settings and CLAUDE.md still load. Copilot drops its built-in MCP servers, such as
 * GitHub's, and Codex is asked to search the web from OpenAI's cache. With approvals and the
 * sandbox off, as they are here, Codex turns that into live pages wherever those are allowed (so
 * in 0.172.0 and 0.180.0). Antigravity and chats ignore it.
 *
 * An agent given `session` keeps the CLI's session, or carries on the one with its id; chats never
 * keep one. `sessionId` is the session's id when it is known up front: Claude Code and Copilot
 * start a new one under an id they are given, while Codex and Antigravity name their own and
 * print it (see agent-stream.ts).
 *
 * `images` are the paths of image files to attach. Only Codex takes them.
 *
 * `mcp` is what prepareMcp made of the servers an agent gets besides its CLI's own. Claude Code
 * and Copilot take a config file and Codex takes settings; a chat ignores it, and `settings` too.
 *
 * `reply` is the JSON Schema a chat's reply must match, and the file it was written to. Claude Code
 * takes the schema itself and Codex the file. The other CLIs, and agents, ignore it.
 */
export function buildInvocation(
  backend: Backend,
  prompt: string,
  requestedEffort?: Effort,
  agent = false,
  unattended?: { mcpConfig?: string },
  session?: GenerateInput["session"],
  usageFile?: string,
  images: string[] = [],
  mcp: McpInvocation = {},
  settings: SettingsInvocation = {},
  reply?: { schema: Record<string, unknown>; file?: string },
): {
  args: string[];
  stdin?: string;
  json: boolean;
  env?: Record<string, string>;
  sessionId?: string;
} {
  const { model, effort } = applyEffort(backend, requestedEffort);
  const effortArgs = (flag: string) => (effort ? [flag, effort] : []);
  const lean = agent && unattended ? unattended : null;
  const kept = agent ? session : undefined;
  const resume = kept?.id;
  const mcpFile = agent ? mcp.configFile : undefined;
  const format = agent ? undefined : reply;
  /** The id a CLI that takes one is started or carried on under. */
  const named = kept ? (resume ?? randomUUID()) : undefined;
  switch (backend.adapter) {
    case "copilot":
      return {
        args: [
          ...(agent ? ["--output-format", "json"] : ["-s"]),
          "--no-auto-update",
          ...(agent
            ? ["--allow-all-tools"]
            : ["--no-custom-instructions", "--disable-builtin-mcps", "--available-tools="]),
          // A run no one reads skips the built-in servers, whose tools ride along on every call.
          ...(lean ? ["--disable-builtin-mcps"] : []),
          ...(mcpFile ? ["--additional-mcp-config", `@${mcpFile}`] : []),
          "--model",
          model,
          ...effortArgs("--reasoning-effort"),
          ...(named ? ["--session-id", named] : []),
          ...(usageFile ? ["--usage-output-file", usageFile] : []),
        ],
        stdin: prompt,
        json: agent,
        ...(named ? { sessionId: named } : {}),
      };
    case "claude-cli": {
      // Claude Code takes one --settings, so the file holds the lean run's settings too.
      const claudeSettings =
        (agent && settings.claudeFile) || (lean ? JSON.stringify(CLAUDE_LEAN) : undefined);
      const mcpFiles = [lean?.mcpConfig, mcpFile].filter((file) => file !== undefined);
      return {
        args: [
          "-p",
          "--model",
          model,
          ...effortArgs("--effort"),
          ...(agent
            ? ["--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]
            : [
                "--output-format",
                "json",
                "--tools",
                "",
                "--strict-mcp-config",
                "--disable-slash-commands",
                // Otherwise CLAUDE.md, AGENTS.md and rules load from every folder above the
                // sandbox, and other users can write to a shared temp folder. "user" keeps the
                // person's own settings and CLAUDE.md. A sign-in works the same either way.
                "--setting-sources",
                "user",
              ]),
          ...(format ? ["--json-schema", JSON.stringify(format.schema)] : []),
          ...(lean ? ["--exclude-dynamic-system-prompt-sections"] : []),
          ...(claudeSettings ? ["--settings", claudeSettings] : []),
          ...(lean ? ["--strict-mcp-config"] : []),
          // Of two servers with one name, the last file's is used.
          ...(mcpFiles.length ? ["--mcp-config", ...mcpFiles] : []),
          // Unless the session is kept, keeps these runs out of the user's own session list.
          ...(!named
            ? ["--no-session-persistence"]
            : resume
              ? ["--resume", resume]
              : ["--session-id", named]),
        ],
        stdin: prompt,
        json: true,
        ...(agent ? { env: CLAUDE_AGENT_ENV } : {}),
        ...(named ? { sessionId: named } : {}),
      };
    }
    case "codex":
      // -c values that aren't valid TOML are read as plain strings, so no quotes are needed.
      // Newer releases call -c deprecated. A CLI that has flags of its own for the effort, speed
      // and web search gets those instead when it is run (see withCodexFlags).
      // `exec resume` takes the run's options as its own, all but --color, which stays exec's.
      return {
        args: [
          "exec",
          ...(resume ? ["--color", "never", "resume"] : []),
          "--model",
          model,
          ...(effort ? ["-c", `model_reasoning_effort=${effort}`] : []),
          "--json",
          ...(agent
            ? ["--dangerously-bypass-approvals-and-sandbox"]
            : [
                ...CODEX_TOOLS_OFF.flatMap((setting) => ["-c", setting]),
                // Otherwise a .git in the shared temp folder makes it the project, and Codex
                // reads the AGENTS.md there.
                "-c",
                "project_root_markers=[]",
                "--sandbox",
                "read-only",
                "--ignore-user-config",
                "--ignore-rules",
              ]),
          // Codex still searches live pages where it may, since full access promotes cached to live.
          ...(lean ? ["-c", "web_search=cached"] : []),
          ...(agent ? (mcp.settings ?? []) : []).flatMap((setting) => ["-c", setting]),
          ...Object.entries(agent ? (settings.codex ?? {}) : {}).flatMap(([key, value]) => [
            "-c",
            `${key}=${value}`,
          ]),
          // Standard speed: some models default to Fast, which spends credits twice as fast.
          "-c",
          "service_tier=default",
          "--skip-git-repo-check",
          // Unless the session is kept, keeps these runs out of the user's own session list.
          ...(kept ? [] : ["--ephemeral"]),
          ...(format?.file ? ["--output-schema", format.file] : []),
          // --image takes every argument that follows it, so = keeps each to its own path.
          ...images.map((image) => `--image=${image}`),
          ...(resume ? [resume] : ["--color", "never"]),
          "-",
        ],
        stdin: prompt,
        json: true,
        ...(resume ? { sessionId: resume } : {}),
      };
    case "agy": {
      // agy reports its usage only in stream-json, which also carries a chat's text in parts as it
      // comes, so every run asks for it. The prompt goes as an argument, or when it can't be one,
      // such as a long conversation or text with a zero byte, on stdin as a stream-json message.
      const flags = [
        "--model",
        model,
        ...effortArgs("--effort"),
        "--output-format",
        "stream-json",
        ...(agent
          ? ["--dangerously-skip-permissions"]
          : ["--disable-slash-commands", "--settings", AGY_DENY_ALL_TOOLS]),
        ...(resume ? ["--conversation", resume] : []),
      ];
      const withPrompt = [...flags, "-p", prompt];
      const onStdin =
        prompt.includes("\0") ||
        commandLineLength(commandOf(backend) ?? backend.adapter, withPrompt) > COMMAND_LINE_LIMIT;
      return {
        args: onStdin ? [...flags, "--input-format", "stream-json", "-p", ""] : withPrompt,
        ...(onStdin
          ? { stdin: `${JSON.stringify({ event: "user", message: { content: prompt } })}\n` }
          : {}),
        json: true,
        ...(resume ? { sessionId: resume } : {}),
      };
    }
    default:
      throw new BackendError("bad_request", `${backend.adapter} is not a CLI adapter`);
  }
}

/**
 * The length of the command line Windows gets, which Node makes for an .exe such as agy's. Each
 * argument is counted as quoted, though Node leaves the quotes off one that doesn't need them. A
 * double quote gains a backslash, and backslashes are doubled before one or at the end.
 */
function commandLineLength(command: string, args: string[]): number {
  let length = 0;
  for (const arg of [command, ...args]) {
    length += arg.length + 3; // The quotes around it, and a space or the final zero.
    let backslashes = 0;
    for (let index = 0; index < arg.length; index++) {
      const char = arg[index];
      if (char === "\\") {
        backslashes++;
        continue;
      }
      if (char === '"') length += backslashes + 1;
      backslashes = 0;
    }
    length += backslashes;
  }
  return length;
}

/** An empty folder of this user's own, so CLIs pick up no repo files or project instructions. */
function sandboxDir(): string {
  return privateFolder("sandbox");
}

/**
 * The folder a CLI's chats run in. Antigravity reads AGENTS.md, GEMINI.md and .agents/rules from
 * every folder up to the repository root, and other users can write to a shared temp folder, so its
 * own is a repository, where that search ends. The other CLIs treat a repository differently.
 */
function chatDir(backend: Backend): string {
  return backend.adapter === "agy" ? privateRepository("agy-sandbox") : sandboxDir();
}

/** A new file for one of a prompt's images, in the sandbox folder. */
function imageFilePath(image: Attachment): string {
  return path.join(sandboxDir(), `${randomUUID()}.${CODEX_IMAGES[image.mime]}`);
}

/** An image file's name, as imageFilePath makes it. */
const IMAGE_FILE = new RegExp(
  `^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\\.(?:${Object.values(CODEX_IMAGES).join("|")})$`,
);
/** Image files this process still needs, however long their runs take. */
const imagesInUse = new Set<string>();
/** How much longer than the longest run its files are kept, for a run that is slow to stop. */
const LEFTOVER_GRACE_MS = 60 * 60_000;

/**
 * Deletes image files left by a process that was killed before it could, and its config files with
 * them. Another process's run may still be using a newer file, so only one older than any run can
 * last goes. A file that can't be deleted is left.
 */
function removeLeftoverImages(longestRunMs: number): void {
  const cutoff = Date.now() - longestRunMs - LEFTOVER_GRACE_MS;
  removeLeftoverJson(cutoff);
  for (const folder of privateFolders("sandbox")) {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(folder, name);
      if (!IMAGE_FILE.test(name) || imagesInUse.has(file)) continue;
      try {
        const stat = lstatSync(file);
        if (stat.isFile() && stat.mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        // Already gone, or can't be deleted.
      }
    }
  }
}

/** A new file for Copilot to write one run's usage to, outside the folder it works in. */
function usageFilePath(): string {
  return path.join(privateFolder("usage"), `${randomUUID()}.json`);
}

/**
 * Each kept session's last reported usage. A CLI carrying on a session reports the whole session's
 * usage, earlier runs included, so a run's own share is what it added since the last total. The
 * most recent sessions are kept, and a session whose last total isn't here reports no usage.
 */
const sessionUsage = new Map<string, TokenUsage>();
const SESSIONS_REMEMBERED = 500;

function rememberUsage(id: string, total: TokenUsage): void {
  sessionUsage.delete(id);
  sessionUsage.set(id, total);
  if (sessionUsage.size > SESSIONS_REMEMBERED) {
    sessionUsage.delete(sessionUsage.keys().next().value as string);
  }
}

/** The Copilot commands that have refused `--usage-output-file`, for as long as this process runs. */
const withoutUsageFile = new Set<string>();
/** An older Copilot's error for the flag, such as "error: unknown option '--usage-output-file'". */
const USAGE_FILE_REFUSED =
  /(?:unknown|unrecogni[sz]ed|unexpected|invalid)\b[^\n]{0,40}--usage-output-file/i;

/** Copilot refused the usage flag before doing anything, so the run can start again without it. */
class UsageFileRefused extends Error {
  /** The id the run was started under, already reported when its session is kept. */
  readonly sessionId: string | undefined;

  constructor(sessionId: string | undefined) {
    super("This Copilot CLI doesn't know --usage-output-file");
    this.sessionId = sessionId;
  }
}

/** The usage Copilot wrote, or null when it wrote none. The file is removed either way. */
function readUsageFile(file: string): TokenUsage | null {
  try {
    return parseCopilotUsage(readFileSync(file, "utf8"));
  } catch {
    return null;
  } finally {
    rmSync(file, { force: true });
  }
}

function msUntilNextMonth(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - now;
}

/** How long until a limit resets, when the CLI says, as in "Resets in 4h48m33s". */
function resetsInMs(output: string): number | undefined {
  const match = RESETS_IN.exec(output);
  if (!match) return undefined;
  const [, hours = "0", minutes = "0", seconds = "0"] = match;
  const ms = ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
  return ms > 0 ? Math.round(ms) : undefined;
}

/**
 * How long until the local time Codex gives, as in "try again at 3:04 PM". A time alone that has
 * already passed today means tomorrow; a past or impossible date, or any other form, gives nothing.
 */
function tryAgainAtMs(output: string, now: number): number | undefined {
  const match = TRY_AGAIN_AT.exec(output);
  if (!match) return undefined;
  const [, monthName, day, year, hourText, minuteText, meridiem = ""] = match;
  const hour12 = Number(hourText);
  const minute = Number(minuteText);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0);
  if (monthName === undefined) {
    const reset = new Date(now);
    reset.setHours(hour, minute, 0, 0);
    if (reset.getTime() <= now) reset.setDate(reset.getDate() + 1);
    return reset.getTime() - now;
  }
  const month = MONTHS.indexOf(monthName.toLowerCase());
  const reset = new Date(Number(year), month, Number(day), hour, minute);
  const valid = month >= 0 && reset.getMonth() === month && reset.getDate() === Number(day);
  return valid && reset.getTime() > now ? reset.getTime() - now : undefined;
}

/**
 * A CLI's output, read as it is written rather than as the caller asks for it, so a slow caller
 * doesn't hold the CLI up. Ends once `closed` settles and everything read has been taken.
 */
function readEagerly(stdout: Readable, closed: Promise<unknown>): AsyncIterable<string> {
  const chunks: string[] = [];
  let ended = false;
  let wake = () => {};
  stdout.setEncoding("utf8").on("data", (chunk: string) => {
    chunks.push(chunk);
    wake();
  });
  void closed.then(() => {
    ended = true;
    wake();
  });
  return (async function* () {
    for (;;) {
      const chunk = chunks.shift();
      if (chunk !== undefined) yield chunk;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  })();
}

/** Whether a successful run's text is a limit message, which classifyFailure then calls one too. */
function isLimitNotice(text: string): boolean {
  return LIMIT_NOTICE.test(text) && RATE_LIMIT.test(text);
}

export function classifyFailure(
  output: string,
  command: string,
  code: number | null,
  now: number = Date.now(),
) {
  const detail = output.replace(ANSI, "").trim().replace(/\s+/g, " ").slice(0, 300);
  const message = `${command} exited with ${code}: ${detail || "no output"}`;
  if (RATE_LIMIT.test(output)) {
    return new BackendError(
      "rate_limit",
      message,
      resetsInMs(output) ??
        tryAgainAtMs(output, now) ??
        (MONTHLY_LIMIT.test(output) ? msUntilNextMonth(now) : undefined),
    );
  }
  if (AUTH.test(output)) return new BackendError("auth", message);
  return new BackendError("unavailable", message);
}

export function createCliAdapter(
  spawn: SpawnFn = crossSpawn as unknown as SpawnFn,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  agentTimeoutMs: number = AGENT_TIMEOUT_MS,
): Adapter {
  async function* run(
    backend: Backend,
    input: GenerateInput,
    images: string[],
    mcp: PreparedMcp,
    settings: SettingsInvocation,
    flags: ReadonlySet<string>,
    schemaFile?: string,
    refused?: UsageFileRefused,
  ): AsyncGenerator<OutputEvent> {
    const agent = Boolean(input.folder);
    const command = commandOf(backend) ?? backend.adapter;
    const usageFile =
      backend.adapter === "copilot" && !withoutUsageFile.has(command) ? usageFilePath() : undefined;
    const mcpConfig = input.folder ? path.join(input.folder, ".mcp.json") : "";
    const session = agent ? input.session : undefined;
    // A session carried on has the conversation and instructions already, so it gets the new turn.
    const text = session?.id
      ? (input.messages.at(-1)?.content ?? "")
      : flatten(input.messages, input.instructions);
    // Codex refuses an empty prompt, even with an image to look at.
    const prompt =
      images.length && !text.trim()
        ? `See the attached image${images.length > 1 ? "s" : ""}.`
        : text;
    const invocation = buildInvocation(
      backend,
      prompt,
      input.effort,
      agent,
      input.unattended ? { mcpConfig: existsSync(mcpConfig) ? mcpConfig : undefined } : undefined,
      // Started again, a new session keeps the id it was reported under.
      refused?.sessionId ? { id: refused.sessionId } : session,
      usageFile,
      images,
      mcp,
      settings,
      input.replySchema && { schema: input.replySchema, file: schemaFile },
    );
    const { stdin, json, env, sessionId } = invocation;
    const args = withCodexFlags(invocation.args, flags, [
      ...Object.keys((agent && settings.codex) || {}),
      // `exec resume` refuses --service-tier.
      ...(session?.id ? ["service_tier"] : []),
    ]);
    const childVariables = { ...childEnv(backend), ...env, ...mcp.env };
    const servers = agent ? (input.mcpServers ?? []) : [];
    const secrets = [
      ...keysInUse(backend),
      // The host's own secrets too, such as AWS_SECRET_ACCESS_KEY, which a CLI inherits.
      ...secretsIn(childVariables),
      ...secretsIn(input.cliSettings?.claude?.env),
      ...servers.flatMap(mcpSecrets),
    ];
    // All of a server's variables, since an error can do without a harmless one's value.
    const keys = [
      ...secrets,
      ...servers.flatMap((server) => Object.values(server.env ?? {}).map(String)),
    ];
    // Colours go first, since one can start in the middle of a key.
    const failed = (output: string, code: number | null) =>
      classifyFailure(redactKeys(output.replace(ANSI, ""), keys), command, code);
    const cwd = input.folder || chatDir(backend);
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, { cwd, env: childVariables, ...TREE_OPTIONS });
    } catch (error) {
      // Only its code, since the message can quote an argument, such as the prompt.
      const code = (error as NodeJS.ErrnoException).code;
      throw new BackendError(
        "unavailable",
        `Could not start ${command}${code ? ` (${code})` : ""}`,
      );
    }
    const tree = processTree(child);

    let spawnError: Error | undefined;
    let stderr = "";
    let timedOut = false;
    const closed = new Promise<number | null>((resolve) => {
      child.on("error", (error) => {
        spawnError = error;
        resolve(null);
      });
      child.on("close", (code) => resolve(code));
      // Something that got away may still hold its output open.
      void tree.stopped.then(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        resolve(null);
      });
    });
    const output = readEagerly(child.stdout, closed);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 8000) stderr += chunk;
    });
    child.stdin.on("error", () => {}); // The CLI may exit before reading all of stdin.
    child.stdin.end(stdin ?? "");

    const stop = () => tree.stop();
    const timer = setTimeout(
      () => {
        timedOut = true;
        stop();
      },
      agent ? agentTimeoutMs : timeoutMs,
    );
    timer.unref();
    // A caller still working through the output of a run that has ended isn't a timeout.
    void closed.then(() => clearTimeout(timer));
    input.signal.addEventListener("abort", stop, { once: true });
    if (input.signal.aborted) stop();

    const clean = (text: string) => redactKeys(text, secrets);
    const stream = json ? new AgentStream(backend.adapter, input.folder, !agent, clean) : null;
    /** The session's id once it has been reported, reported only for a session that is kept. */
    let reported = sessionId;
    const events = (parsed: StreamEvent[]): OutputEvent[] =>
      parsed.filter((event) => {
        if (event.type !== "session") return true;
        if (!session || reported) return false;
        reported = event.id;
        return true;
      });
    let printed = false;
    let held = "";
    let released = false;
    /** The text to send now: none until there is too much for it to be a limit message. */
    const say = (text: string): OutputEvent[] => {
      if (released) return [{ type: "text", text }];
      held += text;
      if (held.length <= HOLD_BACK_CHARS) return [];
      released = true;
      return [{ type: "text", text: held }];
    };
    const show = (parsed: StreamEvent[]): OutputEvent[] =>
      events(parsed).flatMap((event) => (event.type === "text" ? say(event.text) : [event]));
    // Usage goes out as it arrives, so a caller that cancels still has what was reported by then.
    let lastUsage: TokenUsage | null = null;
    const earlier = session?.id ? sessionUsage.get(session.id) : undefined;
    const usageEvent = (usage: TokenUsage | null) => {
      if (!usage || usage === lastUsage) return [];
      lastUsage = usage;
      const own = !session?.id ? usage : earlier ? usageSince(usage, earlier) : null;
      return own ? [{ type: "usage" as const, ...own }] : [];
    };
    try {
      if (sessionId && !refused) yield { type: "session", id: sessionId };
      for await (const chunk of output) {
        const clean = chunk.replace(ANSI, "");
        if (clean.trim()) printed = true;
        if (stream) {
          yield* show(stream.push(clean));
          const reports = usageEvent(stream.usage);
          // Kept before it goes out: a caller may stop at it, and the session's next run would
          // then count it again.
          if (stream.usage && reported) rememberUsage(reported, stream.usage);
          yield* reports;
        } else {
          yield* say(clean);
        }
      }
      const code = await closed;
      const outcome = stream?.finish();
      // Copilot's file has every model's tokens and its credits; its stream has neither.
      const total = (usageFile && readUsageFile(usageFile)) || (outcome?.usage ?? null);
      if (total && reported) rememberUsage(reported, total);
      yield* usageEvent(total);

      if (input.signal.aborted) throw new BackendError("cancelled", "Request cancelled");
      if (timedOut) throw new BackendError("timeout", `${command} timed out`);
      if (spawnError) throw new BackendError("unavailable", `Could not start ${command}`);
      if (usageFile && code !== 0 && !printed && USAGE_FILE_REFUSED.test(stderr)) {
        throw new UsageFileRefused(sessionId);
      }
      if (outcome) {
        yield* show(outcome.steps);
        // Text already sent is an answer, so what it says is no sign of why the run failed.
        const text = released ? outcome.text : held + outcome.text;
        const empty = !released && !text.trim();
        if (code !== 0 || outcome.fatal || (empty && outcome.errors.length)) {
          const unsent = released ? "" : text;
          throw failed(`${outcome.errors.join("\n")}\n${stderr}\n${unsent}`, code);
        }
        if (released) {
          if (text) yield { type: "text", text };
          return;
        }
        if (text.length <= HOLD_BACK_CHARS && isLimitNotice(text)) {
          throw failed(text, code);
        }
        if (empty) throw new BackendError("unavailable", `${command} returned no output`);
        yield { type: "text", text };
        return;
      }
      if (code !== 0) throw failed(`${stderr}\n${held}`, code);
      if (!released) {
        if (isLimitNotice(held)) throw failed(held, code);
        if (!held.trim()) throw new BackendError("unavailable", `${command} returned no output`);
        yield { type: "text", text: held };
      }
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", stop);
      if (child.exitCode === null && child.signalCode === null) stop();
      child.stdout.destroy();
      if (usageFile) rmSync(usageFile, { force: true });
    }
  }

  return async function* (backend, input) {
    for (const { mime } of input.attachments) {
      if (backend.adapter !== "codex" || !Object.hasOwn(CODEX_IMAGES, mime)) {
        throw new BackendError("unavailable", `${backend.label} cannot read ${mime} files`);
      }
    }
    const flags =
      backend.adapter === "codex"
        ? await readCodexFlags(spawn, backend, input.signal)
        : new Set<string>();
    removeLeftoverImages(Math.max(timeoutMs, agentTimeoutMs, AGENT_TIMEOUT_MS));
    const images: string[] = [];
    // A chat stays tool-free, so it never gets a server.
    const mcp = prepareMcp(
      backend,
      input.folder ? (input.mcpServers ?? []) : [],
      childEnv(backend),
      input.folder ?? "",
    );
    let settingsFile: PrivateFile | undefined;
    let schemaFile: PrivateFile | undefined;
    try {
      for (const image of input.attachments) {
        const file = imageFilePath(image);
        images.push(file);
        imagesInUse.add(file);
        // Readable only by this user, since the temp folder is shared on Linux.
        writeFileSync(file, Buffer.from(image.data, "base64"), { mode: 0o600 });
      }
      const claude = input.folder && backend.adapter === "claude-cli" && input.cliSettings?.claude;
      if (claude) {
        // A file, since other users can read a command line, and Windows can't pass every
        // setting on one safely.
        settingsFile = writePrivateJson("settings", {
          ...(input.unattended ? CLAUDE_LEAN : {}),
          ...claude,
        });
      }
      const settings = { claudeFile: settingsFile?.file, codex: input.cliSettings?.codex };
      if (backend.adapter === "codex" && input.replySchema && !input.folder) {
        // Codex reads a schema only from a file.
        schemaFile = writePrivateJson("schema", input.replySchema);
      }
      try {
        yield* run(backend, input, images, mcp, settings, flags, schemaFile?.file);
      } catch (error) {
        if (!(error instanceof UsageFileRefused)) throw error;
        // An older Copilot: it runs without the flag, and reports no usage.
        withoutUsageFile.add(backend.command ?? backend.adapter);
        yield* run(backend, input, images, mcp, settings, flags, schemaFile?.file, error);
      }
    } finally {
      mcp.remove();
      settingsFile?.remove();
      schemaFile?.remove();
      for (const image of images) {
        rmSync(image, { force: true });
        imagesInUse.delete(image);
      }
    }
  };
}

/** What a session id may look like, so one can never name a path outside a CLI's folders. */
const SESSION_ID = /^[\w-]{1,128}$/;
/** How long a CLI gets to delete a session. */
const FORGET_TIMEOUT_MS = 30_000;

export interface ForgetOptions {
  spawn?: SpawnFn;
  /** The environment the CLI ran in, before the backend's own variables. */
  env?: Record<string, string | undefined>;
  /** The home folder, where a CLI keeps its state unless its variable says otherwise. */
  home?: string;
}

/**
 * Runs a CLI to its end, or to its timeout, and resolves to what it printed, or null when it
 * failed: this never rejects. When `signal` aborts, it resolves at once and the CLI is stopped.
 */
function runQuietly(
  spawn: SpawnFn,
  command: string,
  args: string[],
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, { cwd: sandboxDir(), env, ...TREE_OPTIONS });
    } catch {
      resolve(null);
      return;
    }
    const tree = processTree(child);
    const timer = setTimeout(() => tree.stop(), FORGET_TIMEOUT_MS);
    timer.unref();
    let printed = "";
    const done = (output: string | null) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(output);
    };
    const abort = () => {
      tree.stop();
      done(null);
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", () => done(null));
    child.on("close", (code) => done(code === 0 ? printed : null));
    void tree.stopped.then(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      done(null);
    });
    child.stdin.on("error", () => {});
    child.stdin.end();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
    child.stderr.resume();
  });
}

/** The newer flags the backend's Codex has (see codexFlags), or a `cancelled` error. */
async function readCodexFlags(
  spawn: SpawnFn,
  backend: Backend,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const command = backend.command ?? backend.adapter;
  const env = childEnv(backend);
  const flags = await codexFlags(spawn, command, env, signal, (stop) =>
    runQuietly(spawn, command, ["exec", "--help"], env, stop),
  );
  if (signal.aborted) throw new BackendError("cancelled", "Request cancelled");
  return flags;
}

/**
 * Deletes a session an agent run kept (see GenerateInput's `session`), so it doesn't stay in the
 * user's own resume lists. Claude Code's and Copilot's are files in their state folders; Codex and
 * Antigravity delete their own. A session that's already gone, or that can't be deleted, is left
 * as it is: this never fails.
 */
export async function forgetCliSession(
  backend: Backend,
  id: string,
  options: ForgetOptions = {},
): Promise<void> {
  if (!SESSION_ID.test(id)) return;
  const env = childEnv(backend, options.env ?? process.env);
  const home = options.home ?? os.homedir();
  const spawn = options.spawn ?? (crossSpawn as unknown as SpawnFn);
  const command = commandOf(backend) ?? backend.adapter;
  try {
    switch (backend.adapter) {
      case "claude-cli": {
        // Each folder Claude Code runs in has its own project folder, named after the path.
        const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), "projects");
        let names: string[] = [];
        try {
          names = readdirSync(projects);
        } catch {
          return;
        }
        for (const name of names) {
          rmSync(path.join(projects, name, `${id}.jsonl`), { force: true });
          rmSync(path.join(projects, name, id), { recursive: true, force: true });
        }
        return;
      }
      case "copilot": {
        const state = path.join(env.COPILOT_HOME || path.join(home, ".copilot"), "session-state");
        rmSync(path.join(state, id), { recursive: true, force: true });
        return;
      }
      case "codex":
        await runQuietly(spawn, command, ["delete", "--force", id], env);
        return;
      case "agy":
        await runQuietly(spawn, command, ["conversations", "clean", "--yes", id], env);
        return;
      default:
        return;
    }
  } catch {
    // Left for the CLI's own cleanup.
  }
}

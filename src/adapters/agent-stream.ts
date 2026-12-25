/**
 * Reads the JSON lines each CLI prints in agent mode and turns them into steps for the session,
 * plus the final answer. Each CLI has its own format; samples are in test/fixtures/agent-stream.
 */
import path from "node:path";
import { typedSecrets } from "../mcp-secrets.ts";
import { redactKeys } from "../redact.ts";
import type { AdapterName, SessionEvent, StepEvent as Step, TokenUsage } from "../types.ts";

/**
 * What the stream reports as it goes: steps, the CLI's session id once it prints it and, when asked
 * to stream text, the answer in parts.
 */
export type StreamEvent = Step | SessionEvent | { type: "text"; text: string };

/** What one line of a CLI's output means. */
type Parsed =
  /** The summary isn't cut to its length yet, since a key cut in half can't be found. */
  | { type: "tool"; tool: string; summary: string }
  | { type: "message"; text: string }
  /** A part of what the agent is saying in a step; the step's whole message follows. */
  | { type: "delta"; step: number; text: string }
  | { type: "result"; text: string }
  | { type: "session"; id: string }
  /** fatal: the CLI says the run failed. Other errors may be retries it recovers from. */
  | { type: "error"; message: string; fatal: boolean }
  /** The usage so far: the run's, or for a session carried on, the whole session's. */
  | { type: "usage"; usage: TokenUsage };

type LineParser = (event: Record<string, unknown>) => Parsed[];

export interface StreamOutcome {
  /** Steps from a last line that had no newline after it. */
  steps: StreamEvent[];
  /** The final answer: the CLI's result, else the agent's last message. Less any text streamed. */
  text: string;
  errors: string[];
  fatal: boolean;
  /** The tokens the CLI reported, or null when it reported none. */
  usage: TokenUsage | null;
}

const SUMMARY_LENGTH = 160;
const MESSAGE_LENGTH = 200;
const RAW_LIMIT = 8000;

type Args = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

type Detail = "cachedInputTokens" | "cacheWriteTokens" | "reasoningTokens" | "costUsd" | "credits";
const DETAILS: Detail[] = [
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "costUsd",
  "credits",
];

/** Usage from counts that may be missing: a detail no count gave is left out, not made zero. */
function usageOf(
  inputTokens: number,
  outputTokens: number,
  details: Partial<Record<Detail, number | undefined>>,
): TokenUsage {
  const usage: TokenUsage = { inputTokens, outputTokens };
  for (const key of DETAILS) {
    const value = details[key];
    if (value !== undefined) usage[key] = value;
  }
  return usage;
}

/**
 * What a session used since an earlier total of it. A CLI carrying on a session reports the whole
 * session's usage, earlier runs included. A detail the earlier total lacked is left out, since its
 * share of the session is unknown, and a count that went down gives null: the totals don't match.
 */
export function usageSince(total: TokenUsage, earlier: TokenUsage): TokenUsage | null {
  const inputTokens = total.inputTokens - earlier.inputTokens;
  const outputTokens = total.outputTokens - earlier.outputTokens;
  if (inputTokens < 0 || outputTokens < 0) return null;
  const details: Partial<Record<Detail, number>> = {};
  for (const key of DETAILS) {
    const now = total[key];
    const before = earlier[key];
    if (now === undefined || before === undefined) continue;
    if (now < before) return null;
    details[key] = now - before;
  }
  return usageOf(inputTokens, outputTokens, details);
}

/** Sums a field over records, or undefined when none has it. */
function sumOf(records: Record<string, unknown>[], key: string): number | undefined {
  const values = records.map((record) => num(record[key])).filter((value) => value !== undefined);
  return values.length ? values.reduce((total, value) => total + value, 0) : undefined;
}

/**
 * Claude Code's result: `modelUsage` covers every model the run used, including small ones Claude
 * Code calls for itself, where `usage` has only the main one. Its input leaves out the cache.
 */
function claudeUsage(event: Record<string, unknown>): TokenUsage | null {
  const costUsd = num(event.total_cost_usd);
  const models = isObject(event.modelUsage) ? Object.values(event.modelUsage).filter(isObject) : [];
  if (models.length) {
    const cachedInputTokens = sumOf(models, "cacheReadInputTokens");
    const cacheWriteTokens = sumOf(models, "cacheCreationInputTokens");
    return usageOf(
      (sumOf(models, "inputTokens") ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0),
      sumOf(models, "outputTokens") ?? 0,
      {
        cachedInputTokens,
        cacheWriteTokens,
        reasoningTokens: sumOf(models, "thinkingTokens"),
        costUsd,
      },
    );
  }
  if (!isObject(event.usage)) return null;
  const usage = event.usage;
  const cachedInputTokens = num(usage.cache_read_input_tokens);
  const cacheWriteTokens = num(usage.cache_creation_input_tokens);
  const details = isObject(usage.output_tokens_details) ? usage.output_tokens_details : {};
  return usageOf(
    (num(usage.input_tokens) ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0),
    num(usage.output_tokens) ?? 0,
    { cachedInputTokens, cacheWriteTokens, reasoningTokens: num(details.thinking_tokens), costUsd },
  );
}

/** One Codex turn. Its input already includes cached input, and its output reasoning. */
function codexUsage(usage: Record<string, unknown>): TokenUsage {
  return usageOf(num(usage.input_tokens) ?? 0, num(usage.output_tokens) ?? 0, {
    cachedInputTokens: num(usage.cached_input_tokens),
    cacheWriteTokens: num(usage.cache_write_input_tokens),
    reasoningTokens: num(usage.reasoning_output_tokens),
  });
}

/** Antigravity's result counts cache reads apart from input, and thinking apart from output. */
function agyUsage(usage: Record<string, unknown>): TokenUsage {
  const cachedInputTokens = num(usage.cache_read_tokens);
  const reasoningTokens = num(usage.thinking_tokens);
  return usageOf(
    (num(usage.input_tokens) ?? 0) + (cachedInputTokens ?? 0),
    (num(usage.output_tokens) ?? 0) + (reasoningTokens ?? 0),
    { cachedInputTokens, reasoningTokens },
  );
}

/**
 * The usage file Copilot writes with `--usage-output-file`: tokens per model, and AI credits as
 * nano AIU (10^9 to a credit). Null when the file isn't one, such as when the run never wrote it.
 * Credits Copilot couldn't price are left out.
 */
export function parseCopilotUsage(text: string): TokenUsage | null {
  let file: unknown;
  try {
    file = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(file) || !isObject(file.modelMetrics)) return null;
  const models = Object.values(file.modelMetrics)
    .filter(isObject)
    .map((metrics) => (isObject(metrics.usage) ? metrics.usage : {}));
  const sum = (key: string) => sumOf(models, key) ?? 0;
  const nano = num(file.totalNanoAiu);
  return usageOf(sum("inputTokens"), sum("outputTokens"), {
    cachedInputTokens: sum("cacheReadTokens"),
    cacheWriteTokens: sum("cacheWriteTokens"),
    reasoningTokens: sum("reasoningTokens"),
    credits: nano === undefined || file.aiCreditsStatus === "unavailable" ? undefined : nano / 1e9,
  });
}

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

function pick(args: Args, keys: string[]): string {
  for (const key of keys) {
    const value = str(args[key]);
    if (value) return value;
  }
  return "";
}

const PATH_KEYS = [
  "file_path",
  "path",
  "Path",
  "filePath",
  "TargetFile",
  "AbsolutePath",
  "target_file",
  "notebook_path",
];
const COMMAND_KEYS = ["command", "CommandLine", "cmd", "script"];
const PATTERN_KEYS = ["pattern", "Pattern", "query", "Query", "SearchPath"];
const URL_KEYS = ["url", "Url", "URL"];

const COMMAND_TOOLS =
  /^(bash|powershell|shell|run_command|run_in_terminal|exec_command|terminal)$/i;
const WRITE_TOOLS = /^(write|write_file|write_to_file|create|create_file)$/i;
const EDIT_TOOLS =
  /^(edit|multiedit|notebookedit|edit_file|replace_file_content|multi_replace_file_content|str_replace|str_replace_editor|insert)$/i;
const READ_TOOLS = /^(read|view|read_file|view_file|view_file_outline)$/i;
const SEARCH_TOOLS =
  /^(grep|glob|rg|search|find|find_by_name|grep_search|codebase_search|list_dir|ls)$/i;
const FETCH_TOOLS = /^(webfetch|web_fetch|read_url|read_url_content|fetch)$/i;
const WEB_SEARCH_TOOLS = /^(websearch|web_search|search_web)$/i;
const PLAN_TOOLS = /^(todowrite|update_plan|todo|todo_list|manage_todo_list)$/i;
const AGENT_TOOLS = /^(task|agent|subagent|run_subagent)$/i;

/** A path inside the folder is shown relative to it, so steps stay short. */
function shortPath(file: string, folder?: string): string {
  if (!folder || !path.isAbsolute(file)) return file;
  const relative = path.relative(folder, file);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
}

const SHELL_WRAPPER =
  /^("[^"]+"|\S+)\s+(?:-NoProfile\s+|-NonInteractive\s+|-NoLogo\s+)*(?:-Command|-lc|-c)\s+([\s\S]+)$/i;
const SHELLS = /(?:^|[\\/])(?:powershell|pwsh|bash|sh|zsh|cmd)(?:\.exe)?$/i;

/**
 * Codex runs commands through a shell, as `powershell.exe -Command "…"` or `bash -lc '…'`. Only
 * the command is shown; a closing quote is dropped when there is one, since the step is a summary.
 */
export function unwrapShell(command: string): string {
  const match = SHELL_WRAPPER.exec(command.trim());
  if (!match || !SHELLS.test((match[1] as string).replaceAll('"', ""))) return command;
  const body = (match[2] as string).trim();
  const quote = body[0];
  if (quote !== "'" && quote !== '"') return body;
  return body.length > 1 && body.endsWith(quote) ? body.slice(1, -1) : body.slice(1);
}

/** Copilot's apply_patch takes the patch as text; its file headers name what it changes. */
function patchFiles(patch: string): { verb: string; file: string }[] {
  const verbs: Record<string, string> = { Add: "Created", Update: "Edited", Delete: "Deleted" };
  return [...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)$/gm)].map((match) => ({
    verb: verbs[match[1] as string] as string,
    file: (match[2] as string).trim(),
  }));
}

/** How much of a command is searched for secrets, far more than a step shows. */
const TYPED_LIMIT = 4000;

/** A command or address without the secrets an agent typed into it. */
function withoutTyped(text: string): string {
  const start = text.slice(0, TYPED_LIMIT);
  return redactKeys(start, typedSecrets(start));
}

/** A short line for one tool call, such as "Edited src/login.ts" or "Ran `npm test`". */
export function describeTool(name: string, rawArgs: unknown, folder?: string): string {
  return oneLine(summaryOf(name, rawArgs, folder), SUMMARY_LENGTH);
}

/** What describeTool says, before it is cut to one short line. */
function summaryOf(name: string, rawArgs: unknown, folder?: string): string {
  const args: Args = isObject(rawArgs) ? rawArgs : {};
  const file = shortPath(pick(args, PATH_KEYS), folder);
  const command = pick(args, COMMAND_KEYS);
  const pattern = pick(args, PATTERN_KEYS);
  const url = withoutTyped(pick(args, URL_KEYS));

  if (typeof rawArgs === "string" && /apply_patch/i.test(name)) {
    const files = patchFiles(rawArgs);
    if (files.length) {
      return files.map(({ verb, file: f }) => `${verb} ${shortPath(f, folder)}`).join(", ");
    }
  }
  if (COMMAND_TOOLS.test(name) && command) {
    return `Ran \`${withoutTyped(unwrapShell(command))}\``;
  }
  if (WRITE_TOOLS.test(name) && file) return `Wrote ${file}`;
  if (EDIT_TOOLS.test(name) && file) return `Edited ${file}`;
  if (READ_TOOLS.test(name) && file) return `Read ${file}`;
  if (SEARCH_TOOLS.test(name)) {
    if (pattern) return `Searched for \`${pattern}\``;
    if (file) return `Listed ${file}`;
  }
  if (FETCH_TOOLS.test(name) && url) return `Fetched ${url}`;
  if (WEB_SEARCH_TOOLS.test(name) && pattern) return `Searched the web for ${pattern}`;
  if (PLAN_TOOLS.test(name)) return "Updated its plan";
  if (AGENT_TOOLS.test(name)) {
    const task = pick(args, ["description", "prompt"]);
    return task ? `Started a subagent: ${task}` : "Started a subagent";
  }
  if (/intent/i.test(name) && str(args.intent)) return str(args.intent);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const label = mcp ? `${mcp[1]} ${mcp[2]}` : name;
  const detail = file || (command && `\`${withoutTyped(command)}\``) || pattern || url;
  return detail ? `Used ${label}: ${detail}` : `Used ${label}`;
}

const tool = (name: string, args: unknown, folder?: string): Parsed => ({
  type: "tool",
  tool: name || "tool",
  summary: summaryOf(name, args, folder),
});

/** Claude Code: `--output-format stream-json --verbose`. */
function claudeParser(folder?: string): LineParser {
  return (event) => {
    if (event.type === "assistant" && isObject(event.message)) {
      // A subagent's own replies go back to the main agent, not to you.
      const subagent = Boolean(event.parent_tool_use_id);
      const content = Array.isArray(event.message.content) ? event.message.content : [];
      return content.flatMap((block): Parsed[] => {
        if (!isObject(block)) return [];
        if (block.type === "tool_use") return [tool(str(block.name), block.input, folder)];
        if (block.type === "text" && !subagent && str(block.text).trim()) {
          return [{ type: "message", text: str(block.text) }];
        }
        return [];
      });
    }
    if (event.type === "result") {
      // A failed run is billed too, so its usage counts.
      const reported = claudeUsage(event);
      const usage: Parsed[] = reported ? [{ type: "usage", usage: reported }] : [];
      if (event.is_error === true || event.subtype !== "success") {
        const status = event.api_error_status ? ` (${String(event.api_error_status)})` : "";
        const message = str(event.result) || str(event.subtype) || "Claude Code reported an error";
        return [...usage, { type: "error", message: `${message}${status}`, fatal: true }];
      }
      // With a reply schema, the answer is the structured output; `result` may only talk about it.
      const text = isObject(event.structured_output)
        ? JSON.stringify(event.structured_output)
        : str(event.result);
      return [...usage, { type: "result", text }];
    }
    return [];
  };
}

/** Antigravity: `--output-format stream-json`. A step streams in as updates to its index. */
function agyParser(folder?: string): LineParser {
  const seen = new Set<number>();
  const text = new Map<number, string>();
  return (event) => {
    if (event.event === "init" && str(event.conversation_id)) {
      return [{ type: "session", id: str(event.conversation_id) }];
    }
    if (event.event === "step_update" && isObject(event.step_update)) {
      const update = event.step_update;
      const index = typeof update.step_index === "number" ? update.step_index : -1;
      if (update.step_type === "tool") {
        if (seen.has(index)) return [];
        seen.add(index);
        const info = isObject(update.tool_info) ? update.tool_info : {};
        return [tool(str(update.tool_name) || str(info.name), info.parameters, folder)];
      }
      if (update.step_type === "agent_response") {
        const delta = str(update.text_delta);
        const sofar = (text.get(index) ?? "") + delta;
        text.set(index, sofar);
        const parsed: Parsed[] = delta ? [{ type: "delta", step: index, text: delta }] : [];
        if (update.state === "DONE" && sofar.trim()) parsed.push({ type: "message", text: sofar });
        return parsed;
      }
      return [];
    }
    if (event.event === "result" && isObject(event.result)) {
      const result = event.result;
      const usage: Parsed[] = isObject(result.usage)
        ? [{ type: "usage", usage: agyUsage(result.usage) }]
        : [];
      if (result.status === "SUCCESS") {
        return [...usage, { type: "result", text: str(result.response) }];
      }
      const error = isObject(result.error) ? str(result.error.message) : str(result.error);
      const message = error || str(result.response) || `Antigravity ended: ${str(result.status)}`;
      return [...usage, { type: "error", message, fatal: true }];
    }
    if (event.event === "error") {
      const error = isObject(event.error) ? str(event.error.message) : str(event.error);
      return [{ type: "error", message: error || str(event.message), fatal: false }];
    }
    return [];
  };
}

/** Codex: `exec --json`. Items start and complete; each is shown once. */
function codexParser(folder?: string): LineParser {
  const seen = new Set<string>();
  return (event) => {
    if (event.type === "thread.started" && str(event.thread_id)) {
      return [{ type: "session", id: str(event.thread_id) }];
    }
    if (
      (event.type === "item.started" || event.type === "item.completed") &&
      isObject(event.item)
    ) {
      const item = event.item;
      if (item.type === "agent_message") {
        return event.type === "item.completed" && str(item.text).trim()
          ? [{ type: "message", text: str(item.text) }]
          : [];
      }
      const id = str(item.id);
      if (id && seen.has(id)) return [];
      if (id) seen.add(id);
      switch (item.type) {
        case "command_execution":
          return [{ ...tool("shell", { command: str(item.command) }), tool: "command_execution" }];
        case "file_change": {
          const verbs: Record<string, string> = { add: "Created", delete: "Deleted" };
          const changes = Array.isArray(item.changes) ? item.changes.filter(isObject) : [];
          const summary = changes
            .map(
              (change) =>
                `${verbs[str(change.kind)] ?? "Edited"} ${shortPath(str(change.path), folder)}`,
            )
            .join(", ");
          return [
            {
              type: "tool",
              tool: "file_change",
              summary: summary || "Edited files",
            },
          ];
        }
        case "mcp_tool_call":
          return [
            {
              type: "tool",
              tool: "mcp_tool_call",
              summary: `Used ${str(item.server)} ${str(item.tool)}`.trim(),
            },
          ];
        case "web_search":
          return [tool("web_search", { query: str(item.query) }, folder)];
        case "todo_list":
          return [{ type: "tool", tool: "todo_list", summary: "Updated its plan" }];
        default:
          return [];
      }
    }
    // Each turn reports the session's usage so far, earlier turns and runs included.
    if (event.type === "turn.completed" && isObject(event.usage)) {
      return [{ type: "usage", usage: codexUsage(event.usage) }];
    }
    if (event.type === "turn.failed") {
      const error = isObject(event.error) ? str(event.error.message) : "";
      return [{ type: "error", message: error || "Codex turn failed", fatal: true }];
    }
    if (event.type === "error") {
      return [{ type: "error", message: str(event.message), fatal: false }];
    }
    return [];
  };
}

/** Copilot: `--output-format json`, the same events as its session log. */
function copilotParser(folder?: string): LineParser {
  return (event) => {
    const data = isObject(event.data) ? event.data : {};
    if (event.type === "tool.execution_start") {
      return [tool(str(data.toolName), data.arguments, folder)];
    }
    if (event.type === "assistant.message" && str(data.content).trim()) {
      const text = str(data.content);
      return [data.phase === "final_answer" ? { type: "result", text } : { type: "message", text }];
    }
    if (event.type === "session.error") {
      return [
        { type: "error", message: str(data.message) || "Copilot reported an error", fatal: false },
      ];
    }
    return [];
  };
}

const PARSERS: Partial<Record<AdapterName, (folder?: string) => LineParser>> = {
  "claude-cli": claudeParser,
  agy: agyParser,
  codex: codexParser,
  copilot: copilotParser,
};

/** The blank line between what was said and a new paragraph, less the newlines already there. */
function paragraphBreak(said: string): string {
  if (!said) return "";
  return said.endsWith("\n\n") ? "" : said.endsWith("\n") ? "\n" : "\n\n";
}

/**
 * Feeds a CLI's stdout through its parser. What the agent says is held until the next thing
 * happens: followed by a tool call it was narration, shown as a step; left at the end, and with
 * no result from the CLI, it is the answer. Output that is not JSON is kept as plain text, so a
 * CLI that ignores the JSON flag still gets its answer through.
 *
 * With `streamText`, for a chat, what the agent says is reported as text as it arrives instead,
 * each step that says something in its own paragraph, and the outcome's text is only what is left
 * to add. `clean` takes the keys in use out of a step before it is cut short; the answer is left as
 * it is. Antigravity is the one CLI here that prints its text in parts; the others' is whole.
 */
export class AgentStream {
  private readonly parse: LineParser;
  private buffer = "";
  private held: string | null = null;
  /** The text streamed so far, and the last step in it with what that step said. */
  private streamed = "";
  private lastStep: { index: number; text: string } | null = null;
  private result: string | null = null;
  private parsedAny = false;
  private raw = "";
  private readonly errors: string[] = [];
  private fatal = false;
  private reported: TokenUsage | null = null;
  private readonly streamText: boolean;
  private readonly clean: (text: string) => string;

  constructor(
    adapter: AdapterName,
    folder?: string,
    streamText = false,
    clean = (text: string) => text,
  ) {
    const make = PARSERS[adapter];
    if (!make) throw new Error(`${adapter} has no agent stream format`);
    this.parse = make(folder);
    this.streamText = streamText;
    this.clean = clean;
  }

  /** Steps to show now, and text when it is streamed, from a chunk of stdout. */
  push(chunk: string): StreamEvent[] {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    return lines.flatMap((line) => this.line(line));
  }

  private line(line: string): StreamEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      event = undefined;
    }
    if (!isObject(event)) {
      if (this.raw.length < RAW_LIMIT) this.raw += `${line}\n`;
      return [];
    }
    this.parsedAny = true;
    const steps: StreamEvent[] = [];
    for (const parsed of this.parse(event)) {
      switch (parsed.type) {
        case "tool":
          steps.push(...this.flushHeld());
          steps.push({
            type: "step",
            tool: parsed.tool,
            summary: oneLine(this.clean(parsed.summary), SUMMARY_LENGTH),
          });
          break;
        case "delta":
          if (this.streamText) steps.push(...this.say(parsed.step, parsed.text));
          break;
        case "message":
          if (this.streamed) break; // Its parts have gone out already.
          steps.push(...this.flushHeld());
          this.held = parsed.text;
          break;
        case "result":
          this.result = parsed.text;
          break;
        case "session":
          steps.push(parsed);
          break;
        case "error":
          if (parsed.message) this.errors.push(parsed.message);
          if (parsed.fatal) this.fatal = true;
          break;
        case "usage":
          this.reported = parsed.usage;
          break;
      }
    }
    return steps;
  }

  private say(step: number, delta: string): StreamEvent[] {
    let text = delta;
    if (this.lastStep?.index === step) {
      this.lastStep.text += delta;
    } else {
      text = delta.trimStart();
      if (!text) return [];
      this.lastStep = { index: step, text };
      text = paragraphBreak(this.streamed) + text;
    }
    this.streamed += text;
    return [{ type: "text", text }];
  }

  /**
   * What the result adds to the streamed text. It may hold every step's text or only the last
   * one's, spaced differently, so the end of the streamed text is compared without white space.
   */
  private unsaid(result: string): string {
    const tight = (text: string) => text.replace(/\s+/g, "");
    if (tight(this.streamed).endsWith(tight(result))) return "";
    const response = result.trimStart();
    for (const said of [this.streamed, this.lastStep?.text ?? ""]) {
      if (said && response.startsWith(said)) return response.slice(said.length);
    }
    return paragraphBreak(this.streamed) + response;
  }

  private flushHeld(): Step[] {
    if (this.held === null) return [];
    const summary = oneLine(this.clean(this.held), MESSAGE_LENGTH);
    this.held = null;
    return summary ? [{ type: "step", tool: "message", summary }] : [];
  }

  /** The tokens the CLI has reported so far, or null while it has reported none. */
  get usage(): TokenUsage | null {
    return this.reported;
  }

  finish(): StreamOutcome {
    const steps = this.buffer ? this.line(this.buffer) : [];
    this.buffer = "";
    let text = "";
    if (!this.fatal) {
      text = this.streamed
        ? this.unsaid(this.result ?? "")
        : (this.result ?? this.held ?? (this.parsedAny ? "" : this.raw.trim()));
    }
    return { steps, text, errors: [...this.errors], fatal: this.fatal, usage: this.reported };
  }
}

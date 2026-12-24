/** A run that succeeds with a short text: a limit message fails it, an answer about limits doesn't. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { BackendError } from "../src/types.ts";
import type { AdapterName } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-limits-"));
after(() => rmSync(folder, { recursive: true, force: true }));

const lines = (...events: unknown[]) =>
  events.map((event) => `${JSON.stringify(event)}\n`).join("");
const plain = (text: string) => text;
const claude = (result: string) =>
  lines({ type: "result", subtype: "success", is_error: false, result });
const codex = (text: string) =>
  lines(
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  );
const copilot = (content: string) =>
  lines({ type: "assistant.message", data: { content, phase: "final_answer" } });
const agy = (response: string) =>
  lines(
    {
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: response,
      },
    },
    { event: "result", result: { status: "SUCCESS", response } },
  );

interface Format {
  name: string;
  adapter: AdapterName;
  agent: boolean;
  print: (text: string) => string;
}
const FORMATS: Format[] = [
  { name: "Claude Code agent", adapter: "claude-cli", agent: true, print: claude },
  { name: "Claude Code chat", adapter: "claude-cli", agent: false, print: claude },
  { name: "Codex agent", adapter: "codex", agent: true, print: codex },
  { name: "Codex chat", adapter: "codex", agent: false, print: codex },
  { name: "Antigravity agent", adapter: "agy", agent: true, print: agy },
  { name: "Antigravity chat", adapter: "agy", agent: false, print: agy },
  { name: "Copilot agent", adapter: "copilot", agent: true, print: copilot },
  { name: "Copilot chat, in plain text", adapter: "copilot", agent: false, print: plain },
  { name: "Claude Code in plain text", adapter: "claude-cli", agent: false, print: plain },
];

/** Runs a CLI that prints the text in its own format and exits 0. */
async function reply({ adapter, agent, print }: Format, text: string): Promise<string> {
  const script = `process.stdout.write(${JSON.stringify(print(text))})`;
  const fake = ((_command, _args, options) =>
    spawn(process.execPath, ["-e", script], options)) as SpawnFn;
  let answer = "";
  for await (const event of createCliAdapter(fake)(makeBackend({ id: "c", adapter }), {
    messages: [{ role: "user", content: "hi" }],
    attachments: [],
    signal: new AbortController().signal,
    folder: agent ? folder : undefined,
  })) {
    if (event.type === "text") answer += event.text;
  }
  return answer;
}

const ANSWERS = [
  "Added rate limit handling to the API client.",
  "Rate limit exceeded errors are now retried.",
  "Too many requests (429) now waits for Retry-After.",
  "You've hit your limit is the message the banner shows.",
  "The server replies RESOURCE_EXHAUSTED when your quota is exhausted.",
  '"Usage limit reached" now shows in the header.',
  "Fixed the test: quota exceeded.",
  "Limit exceeded.",
];

const fixture = JSON.parse(
  readFileSync(new URL("fixtures/claude-limit-errors.json", import.meta.url), "utf8"),
) as { modelScoped: { text: string }[]; accountWide: string[] };
const NOTICES = [
  ...fixture.modelScoped.map((entry) => entry.text),
  ...fixture.accountWide,
  "Claude AI usage limit reached|1798070400",
  "You've hit your session limit · resets 3pm (Europe/London)",
  "Individual quota reached. Resets in 4h48m33s.",
  "RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
  "You have exceeded your monthly quota (Request ID: 0000-37be)",
  "ERROR: You’ve hit your usage limit for gpt-5.3-codex-spark. Try again at 3:04 PM.",
  "ERROR: Your workspace is out of credits. Add credits to continue.",
  "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
  "Rate limit exceeded, please try again later.",
  "Error: 429 Too Many Requests\n",
];
const FEW_NOTICES = ["Usage limit reached", "Individual quota reached. Resets in 4h48m33s."];

for (const format of FORMATS) {
  test(`${format.name}: a short answer that mentions a limit is the answer`, async () => {
    const got = await Promise.all(ANSWERS.map((text) => reply(format, text)));
    assert.deepEqual(got, ANSWERS);
  });

  test(`${format.name}: a limit message on exit 0 is a rate limit`, async () => {
    // Every message is checked as JSON and as plain text from one CLI; the rest check a few.
    const all = format.adapter === "claude-cli" && (format.agent || format.print === plain);
    await Promise.all(
      (all ? NOTICES : FEW_NOTICES).map((text) =>
        assert.rejects(
          reply(format, text),
          (error) => error instanceof BackendError && error.kind === "rate_limit",
          text,
        ),
      ),
    );
  });
}

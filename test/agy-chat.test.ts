/** Antigravity chats, which agy answers in stream-json: the text streams as it arrives. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { BackendError } from "../src/types.ts";
import type { OutputEvent } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

const RECORDED = readFileSync(
  path.join(import.meta.dirname, "fixtures", "agent-stream", "agy-chat.jsonl"),
  "utf8",
);
/** More than the adapter holds back to look for a limit message. */
const LONG = "The tide rises and falls twice a day. ".repeat(12);
const FULL_USAGE = { input_tokens: 10, output_tokens: 2, thinking_tokens: 1, cache_read_tokens: 5 };

const line = (event: unknown) => `${JSON.stringify(event)}\n`;
const delta = (step_index: number, text_delta: string, state = "ACTIVE") =>
  line({
    event: "step_update",
    step_update: { step_index, state, step_type: "agent_response", text_delta },
  });
const success = (response: string) =>
  line({ event: "result", result: { status: "SUCCESS", response, usage: FULL_USAGE } });
const failure = (message: string) =>
  line({ event: "result", result: { status: "ERROR", error: { message } } });

/** Stands in for agy: the test writes its output and ends it. */
function fakeAgy() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null,
    kill: () => end(1),
  });
  const end = (code = 0, error = "") => {
    child.exitCode = code;
    stderr.end(error);
    stdout.end();
    stdout.once("close", () => child.emit("close", code));
    return true;
  };
  return {
    spawn: (() => child) as unknown as SpawnFn,
    write: (text: string | Buffer) => void stdout.write(text),
    end,
  };
}

function chat(
  spawn: SpawnFn,
  folder?: string,
  content = "y".repeat(40_000),
): AsyncGenerator<OutputEvent> {
  return createCliAdapter(spawn)(makeBackend({ id: "a", adapter: "agy" }), {
    messages: [{ role: "user", content }],
    attachments: [],
    signal: new AbortController().signal,
    folder,
  }) as AsyncGenerator<OutputEvent>;
}

const textOf = (events: OutputEvent[]) =>
  events.map((event) => (event.type === "text" ? event.text : "")).join("");

/** Runs a chat whose output comes in the given chunks, and returns what was sent and the error. */
async function run(chunks: (string | Buffer)[], code = 0, stderr = "", folder?: string) {
  const agy = fakeAgy();
  for (const chunk of chunks) agy.write(chunk);
  agy.end(code, stderr);
  const events: OutputEvent[] = [];
  let error: BackendError | undefined;
  try {
    for await (const event of chat(agy.spawn, folder)) events.push(event);
  } catch (thrown) {
    assert.ok(thrown instanceof BackendError);
    error = thrown;
  }
  return { events, text: textOf(events), error };
}

const recordedAnswer = () => {
  const last = JSON.parse(RECORDED.trim().split("\n").at(-1) ?? "") as {
    result: { response: string };
  };
  return last.result.response;
};

test(
  "a long agy chat's text arrives while agy is still answering",
  { timeout: 10_000 },
  async () => {
    const agy = fakeAgy();
    const events = chat(agy.spawn);
    agy.write(delta(1, LONG));
    assert.deepEqual((await events.next()).value, { type: "text", text: LONG });
    agy.write(delta(1, "More."));
    assert.deepEqual((await events.next()).value, { type: "text", text: "More." });
    agy.write(success(`${LONG}More.`));
    agy.end();
    const rest: OutputEvent[] = [];
    for await (const event of events) rest.push(event);
    assert.deepEqual(
      rest.map((event) => event.type),
      ["usage"],
    );
  },
);

test("a short agy chat streams its text and reports its usage", { timeout: 10_000 }, async () => {
  const agy = fakeAgy();
  const events = chat(agy.spawn, undefined, "Why are there tides?");
  agy.write(delta(1, LONG));
  // Sent while agy is still answering, not once it is done.
  assert.deepEqual((await events.next()).value, { type: "text", text: LONG });
  agy.write(delta(1, "More.") + success(`${LONG}More.`));
  agy.end();
  const rest: OutputEvent[] = [];
  for await (const event of events) rest.push(event);
  assert.equal(textOf(rest), "More.");
  assert.deepEqual(
    rest.filter((event) => event.type === "usage"),
    [
      {
        type: "usage",
        inputTokens: 15,
        outputTokens: 3,
        cachedInputTokens: 5,
        reasoningTokens: 1,
      },
    ],
  );
});

test("a recorded long agy chat streams in parts and says its answer once", async () => {
  const { events, text, error } = await run(RECORDED.split(/(?<=\n)/));
  assert.equal(error, undefined);
  assert.equal(text, recordedAnswer());
  assert.ok(events.filter((event) => event.type === "text").length > 10);
  assert.deepEqual(events.at(-1), {
    type: "usage",
    inputTokens: 20204,
    cachedInputTokens: 0,
    outputTokens: 326 + 43,
    reasoningTokens: 43,
  });
});

test("a chat's text survives chunks that split lines and characters", async () => {
  const answer = `${LONG}Ébb – flöw 🌊`;
  const bytes = Buffer.from(delta(1, LONG) + delta(1, "Ébb – flöw 🌊", "DONE") + success(answer));
  const chunks: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += 7) chunks.push(bytes.subarray(at, at + 7));
  assert.equal((await run(chunks)).text, answer);
});

test("events and steps a chat doesn't know are passed over", async () => {
  const { text, error } = await run([
    line({ event: "heartbeat", heartbeat: { text_delta: "no" } }),
    line({
      event: "step_update",
      step_update: { step_index: 1, step_type: "new", text_delta: "no" },
    }),
    line({ event: "step_update" }),
    delta(2, "The answer."),
    success("The answer."),
  ]);
  assert.equal(error, undefined);
  assert.equal(text, "The answer.");
});

test("each step of a chat that has text starts its own paragraph, and none is repeated", async () => {
  const steps = [
    delta(1, LONG),
    delta(1, "\n", "DONE"),
    delta(3, "\nSo, "),
    delta(3, "yes.\n", "DONE"),
  ];
  const whole = `${LONG}\n\nSo, yes.\n`;
  // Whether agy's result holds the last step's text or every step's.
  for (const response of [
    "So, yes.\n",
    "\nSo, yes.\n",
    `${LONG}\n\nSo, yes.`,
    `${LONG}\nSo, yes.\n`,
  ]) {
    assert.equal((await run([...steps, success(response)])).text, whole, response.slice(0, 20));
  }
});

test("a chat whose text comes only in the result still answers", async () => {
  assert.equal((await run([success("Twice a day.")])).text, "Twice a day.");
  assert.equal((await run([success(LONG)])).text, LONG);
});

test("the part of the answer only the result has is added", async () => {
  // The end of the answer was not streamed.
  assert.equal((await run([delta(1, LONG), success(`${LONG}The end.`)])).text, `${LONG}The end.`);
  // The last step wasn't.
  assert.equal(
    (await run([delta(1, LONG), success("The answer.")])).text,
    `${LONG}\n\nThe answer.`,
  );
});

test("a chat that ends without a result keeps the text it streamed", async () => {
  const short = await run([delta(1, "Twice"), delta(1, " a day.").trimEnd()]);
  assert.equal(short.error, undefined);
  assert.equal(short.text, "Twice a day.");
});

test("a short limit reply is a rate limit and none of it is sent", async () => {
  const limit = "Individual quota reached. Resets in 4h48m33s.";
  for (const chunks of [
    [
      delta(1, "Individual quota "),
      delta(1, "reached. Resets in 4h48m33s.", "DONE"),
      success(limit),
    ],
    [success(limit)],
    [delta(1, limit, "DONE")],
  ]) {
    const { text, error } = await run(chunks);
    assert.equal(text, "");
    assert.equal(error?.kind, "rate_limit");
    assert.equal(error?.retryAfterMs, ((4 * 60 + 48) * 60 + 33) * 1000);
  }
});

test("a short reply about nothing of the kind is sent whole at the end", async () => {
  const { events } = await run([delta(1, "Twice "), delta(1, "a day."), success("Twice a day.")]);
  assert.deepEqual(
    events.filter((event) => event.type === "text"),
    [{ type: "text", text: "Twice a day." }],
  );
});

test("an error after some text keeps the text sent and fails with the error's own kind", async () => {
  const limited = await run([delta(1, LONG), failure("RESOURCE_EXHAUSTED (code 429)")], 1);
  assert.equal(limited.text, LONG);
  assert.equal(limited.error?.kind, "rate_limit");

  // An answer about limits isn't a limit message.
  const about = `${LONG}An API says "rate limit" when it has had too many requests.`;
  const dropped = await run([delta(1, about), failure("connection reset")]);
  assert.equal(dropped.text, about);
  assert.equal(dropped.error?.kind, "unavailable");
  assert.match(dropped.error?.message ?? "", /connection reset/);

  const crashed = await run([delta(1, about)], 3, "panic: lost connection");
  assert.equal(crashed.text, about);
  assert.equal(crashed.error?.kind, "unavailable");
  assert.match(crashed.error?.message ?? "", /exited with 3: panic/);
});

test("an error after a little text sends none of it, so another model can still answer", async () => {
  const { text, error } = await run([delta(1, "Twice a"), failure("connection reset")]);
  assert.equal(text, "");
  assert.equal(error?.kind, "unavailable");
});

test("an agy agent still shows narration as steps and its answer whole", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-agy-"));
  try {
    const tool = line({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "npm test" } },
      },
    });
    const chunks = [delta(1, LONG), delta(1, "Testing.", "DONE"), tool, delta(3, LONG, "DONE")];
    const { events } = await run([...chunks, success(LONG)], 0, "", folder);
    assert.deepEqual(
      events.map((event) => event.type),
      ["step", "step", "usage", "text"],
    );
    assert.equal(textOf(events), LONG);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

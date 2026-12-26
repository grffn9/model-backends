import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import type { Backend, BackendError, GenerateInput } from "../src/types.ts";
import { makeBackend, ownTempFolder } from "./helpers.ts";

const FOLDER = mkdtempSync(path.join(os.tmpdir(), "model-backends-codex-flags-"));
after(() => rmSync(FOLDER, { recursive: true, force: true }));

const EFFORT = "      --effort <LEVEL>\n          Reasoning effort for the conversation\n";
const TIER = "      --service-tier <TIER>\n          Request a service tier\n";
const SEARCH = "      --web-search <MODE>\n          Full access can promote cached to live\n";
const USAGE = "Usage: codex exec [OPTIONS] [PROMPT]\n\nOptions:\n  -c, --config <key=value>\n";
const NEW_HELP = USAGE + EFFORT + TIER + SEARCH;
/** Names every flag, but only in text about other options. */
const OLD_HELP = `${USAGE}          Like --effort <LEVEL>, --service-tier <TIER> or --web-search <MODE>\n`;

const prints = (text: string) => `process.stdout.write(${JSON.stringify(text)});`;
const ANSWER = prints(
  `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } })}\n`,
);
const HANGS = "setInterval(() => {}, 1000);";

/** Stands in for Codex: runs `help` for `exec --help`, and otherwise answers "ok". */
function fakeCodex(help: string) {
  const probes: { command: string; args: string[]; env: object; cwd: string; pid?: number }[] = [];
  const runs: string[][] = [];
  const spawnFn: SpawnFn = (command, args, options) => {
    const probe = args.includes("--help");
    const script = probe ? help : ANSWER;
    const child = spawn(process.execPath, ["-e", script], options) as ReturnType<SpawnFn>;
    if (!probe) runs.push(args);
    else {
      const { env, cwd } = options;
      probes.push({ command, args, env: { ...env }, cwd: String(cwd), pid: child.pid });
    }
    return child;
  };
  return { spawnFn, probes, runs };
}

const codex = (overrides: Partial<Backend> = {}) =>
  makeBackend({ id: "c", adapter: "codex", efforts: ["low", "high"], ...overrides });

async function ask(spawnFn: SpawnFn, input: Partial<GenerateInput> = {}, backend = codex()) {
  let text = "";
  for await (const event of createCliAdapter(spawnFn)(backend, {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
    effort: "high",
    ...input,
  })) {
    if (event.type === "text") text += event.text;
  }
  assert.equal(text, "ok");
}

async function argsOf(help: string, input: Partial<GenerateInput> = {}): Promise<string[]> {
  const { spawnFn, runs } = fakeCodex(help);
  await ask(spawnFn, input);
  assert.equal(runs.length, 1);
  return runs[0] as string[];
}

/** The settings and flags an invocation has for effort, speed and web search, in order. */
const chosen = (args: string[]) =>
  args.flatMap((arg, index) => {
    if (/^--(?:effort|service-tier|web-search)$/.test(arg)) return [`${arg} ${args[index + 1]}`];
    const setting = /^(?:model_reasoning_effort|service_tier|web_search)=/.test(arg);
    return setting ? [`${args[index - 1]} ${arg}`] : [];
  });

const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Waits up to 30 seconds, since taskkill alone can take 10 on a busy Windows machine. */
async function ended(pid: number | undefined) {
  assert.ok(pid);
  for (let tries = 0; alive(pid) && tries < 300; tries++) await sleep(100);
  assert.ok(!alive(pid), "the probe is still running");
}

const AGENT = { folder: FOLDER, unattended: true };
const RESUMED = { ...AGENT, session: { id: "abc-123" } };

test("a Codex that has the flags gets them, in chats and agent runs", async () => {
  assert.deepEqual(chosen(await argsOf(prints(NEW_HELP))), [
    "--effort high",
    "--web-search disabled",
    "--service-tier default",
  ]);
  assert.deepEqual(chosen(await argsOf(prints(NEW_HELP), AGENT)), [
    "--effort high",
    "--web-search cached",
    "--service-tier default",
  ]);
  // One that isn't unattended keeps the search mode of the user's own config.
  assert.deepEqual(chosen(await argsOf(prints(NEW_HELP), { folder: FOLDER, effort: undefined })), [
    "--service-tier default",
  ]);
});

test("a resumed Codex run keeps its speed on -c, since exec resume refuses the flag", async () => {
  const args = await argsOf(prints(NEW_HELP), RESUMED);
  assert.deepEqual(chosen(args), [
    "--effort high",
    "--web-search cached",
    "-c service_tier=default",
  ]);
  assert.ok(args.indexOf("--effort") > args.indexOf("resume"));
  assert.deepEqual(args.slice(-2), ["abc-123", "-"]);
});

test("a Codex without the flags, or whose help can't be read, gets what it always did", async () => {
  const cases = {
    older: prints(OLD_HELP),
    failing: `${prints(NEW_HELP)} process.exitCode = 2;`,
    silent: "",
  };
  for (const [name, help] of Object.entries(cases)) {
    for (const input of [{}, AGENT, RESUMED]) {
      const mode = input === AGENT || input === RESUMED ? "cached" : "disabled";
      assert.deepEqual(
        chosen(await argsOf(help, input)),
        ["-c model_reasoning_effort=high", `-c web_search=${mode}`, "-c service_tier=default"],
        name,
      );
    }
  }
});

test("a Codex that can't be started for its help still gets its run", async () => {
  const { spawnFn, runs } = fakeCodex("");
  const refusing: SpawnFn = (command, args, options) => {
    if (args.includes("--help")) throw new Error("spawn EPERM");
    return spawnFn(command, args, options);
  };
  await ask(refusing);
  assert.ok(chosen(runs[0] as string[]).every((arg) => arg.startsWith("-c ")));
});

test("each Codex flag is looked for on its own", async () => {
  assert.deepEqual(chosen(await argsOf(prints(USAGE + EFFORT))), [
    "--effort high",
    "-c web_search=disabled",
    "-c service_tier=default",
  ]);
  assert.deepEqual(
    chosen(await argsOf(prints(`${USAGE}${TIER}${SEARCH}`.replace(/\n/g, "\r\n")))),
    ["-c model_reasoning_effort=high", "--web-search disabled", "--service-tier default"],
  );
});

test("a Codex chat's tools stay off on -c, whichever flags there are", async () => {
  const others = (args: string[]) =>
    args.flatMap((arg, index) =>
      args[index - 1] === "-c" && !/^(?:web_search|service_tier|model_reasoning)/.test(arg)
        ? [arg]
        : [],
    );
  const newer = others(await argsOf(prints(NEW_HELP)));
  assert.deepEqual(newer, others(await argsOf(prints(OLD_HELP))));
  assert.ok(newer.includes("features.shell_tool=false"));
  assert.ok(newer.includes("agents.enabled=false"));
});

test("a caller's own Codex setting still wins, so its key stays on -c", async () => {
  const cliSettings = { codex: { web_search: false, model_reasoning_effort: 3 } };
  const args = await argsOf(prints(NEW_HELP), { ...AGENT, cliSettings });
  assert.deepEqual(chosen(args), [
    "-c model_reasoning_effort=high",
    "-c web_search=cached",
    "-c web_search=false",
    "-c model_reasoning_effort=3",
    "--service-tier default",
  ]);
  // Never turned into a flag, even when it is the only one of its key.
  const alone = { folder: FOLDER, effort: undefined, cliSettings };
  assert.deepEqual(chosen(await argsOf(prints(NEW_HELP), alone)), [
    "-c web_search=false",
    "-c model_reasoning_effort=3",
    "--service-tier default",
  ]);
  // Chats ignore a caller's settings.
  assert.ok(
    chosen(await argsOf(prints(NEW_HELP), { cliSettings })).every((arg) => arg.startsWith("--")),
  );
});

test("Codex's help is read once for each command, by runs at the same time too", async () => {
  const { spawnFn, probes, runs } = fakeCodex(prints(NEW_HELP));
  await Promise.all([ask(spawnFn), ask(spawnFn, AGENT)]);
  await ask(spawnFn);
  assert.equal(probes.length, 1);
  assert.equal(runs.length, 3);
  assert.deepEqual(probes[0]?.args, ["exec", "--help"]);
  await ask(spawnFn, {}, codex({ command: "other-codex" }));
  // The same name can be another CLI on another PATH.
  await ask(spawnFn, {}, codex({ env: { PATH: FOLDER } }));
  assert.deepEqual(
    probes.map((probe) => probe.command),
    ["codex", "other-codex", "codex"],
  );
  await ask(spawnFn);
  assert.equal(probes.length, 3);

  const failing = fakeCodex("process.exitCode = 1;");
  await ask(failing.spawnFn);
  await ask(failing.spawnFn);
  assert.equal(failing.probes.length, 1);
});

test("only Codex is asked for its help, in the sandbox and without secrets", async (t) => {
  const temp = ownTempFolder(t);
  const saved = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-test-not-a-key";
  t.after(() => {
    if (saved === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved;
  });
  const { spawnFn, probes } = fakeCodex(prints(NEW_HELP));
  await ask(spawnFn, AGENT);
  assert.ok(!("OPENAI_API_KEY" in (probes[0]?.env ?? {})));
  assert.notEqual(probes[0]?.cwd, FOLDER);
  // Only the empty sandbox folder is left.
  assert.deepEqual(readdirSync(probes[0]?.cwd as string), []);
  assert.equal(readdirSync(temp).length, 1);

  const other = fakeCodex("");
  await assert.rejects(ask(other.spawnFn, {}, makeBackend({ id: "g", adapter: "agy" })));
  assert.equal(other.probes.length, 0);
});

test("a cancel while Codex's help is read ends the probe and starts no run", async () => {
  const { spawnFn, probes, runs } = fakeCodex(HANGS);
  const controller = new AbortController();
  const cancelled = (error: BackendError) => error.kind === "cancelled";
  const run = assert.rejects(ask(spawnFn, { signal: controller.signal }), cancelled);
  assert.equal(probes.length, 1);
  controller.abort();
  await run;
  await ended(probes[0]?.pid);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  // Already cancelled: nothing is started at all.
  await assert.rejects(ask(spawnFn, { signal: controller.signal }), cancelled);
  assert.equal(probes.length, 1);
  assert.equal(runs.length, 0);
});

test("one run's cancel leaves the probe going for another that waits on it", async () => {
  const { spawnFn, probes, runs } = fakeCodex(`setTimeout(() => {${prints(NEW_HELP)}}, 500);`);
  const controller = new AbortController();
  const first = assert.rejects(ask(spawnFn, { signal: controller.signal }));
  const second = ask(spawnFn);
  controller.abort();
  await Promise.all([first, second]);
  assert.equal(probes.length, 1);
  assert.equal(chosen(runs[0] as string[])[0], "--effort high");
});

test("a cancelled probe is not remembered as a Codex without the flags", async () => {
  const { spawnFn, probes, runs } = fakeCodex(`setTimeout(() => {${prints(NEW_HELP)}}, 300);`);
  const controller = new AbortController();
  const first = assert.rejects(ask(spawnFn, { signal: controller.signal }));
  controller.abort();
  await first;
  await ask(spawnFn);
  assert.equal(probes.length, 2);
  assert.equal(chosen(runs[0] as string[])[0], "--effort high");
});

test("a Codex whose help hangs is stopped, and its run goes on with -c", async () => {
  const { spawnFn, probes, runs } = fakeCodex(HANGS);
  await ask(spawnFn);
  assert.equal(chosen(runs[0] as string[])[0], "-c model_reasoning_effort=high");
  await ended(probes[0]?.pid);
});

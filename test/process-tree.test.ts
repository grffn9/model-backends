import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createCliAdapter, forgetCliSession } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { runCli } from "../src/run-cli.ts";
import { BackendError } from "../src/types.ts";
import { makeBackend } from "./helpers.ts";

/** Windows ends a tree with taskkill, and has neither process groups nor signals to ignore. */
const posix = {
  skip: process.platform === "win32" ? "needs POSIX signals" : false,
  timeout: 60_000,
};

const folders: string[] = [];
const started: number[] = [];
afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone, as it should be.
    }
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempFolder(): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-tree-"));
  folders.push(folder);
  return folder;
}

/** Every process here ends by itself in the end, in case a test can't stop it. */
const WAIT = "setTimeout(() => {}, 50_000);";
const IGNORE_TERM = "process.on('SIGTERM', () => {});";
const savePid = (file: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid));`;

/** A CLI that starts a command, as an agent does. Each writes its pid once it is ready. */
function fakeCli(options: { cli?: string; command?: string; spawnOptions?: object } = {}) {
  const folder = tempFolder();
  const files = { cli: path.join(folder, "cli"), command: path.join(folder, "command") };
  const command = `${options.command ?? ""} ${savePid(files.command)} ${WAIT}`;
  const script = `
    ${options.cli ?? WAIT}
    require("node:child_process").spawn(
      process.execPath,
      ["-e", ${JSON.stringify(command)}],
      ${JSON.stringify({ stdio: "ignore", ...options.spawnOptions })},
    );
    ${savePid(files.cli)}`;
  const spawnFn = ((_command, _args, spawnOptions) =>
    spawn(process.execPath, ["-e", script], spawnOptions)) as SpawnFn;
  /** Both pids, once both processes are ready. */
  const pids = async () => {
    const read = async (file: string) => {
      const ready = () => existsSync(file) && readFileSync(file, "utf8") !== "";
      await until(ready, `${path.basename(file)} to start`);
      const pid = Number(readFileSync(file, "utf8"));
      started.push(pid);
      return pid;
    };
    return { cli: await read(files.cli), command: await read(files.command) };
  };
  return { script, spawnFn, pids };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, what: string, ms = 20_000): Promise<void> {
  for (const end = Date.now() + ms; !done(); await sleep(25)) {
    if (Date.now() > end) assert.fail(`Gave up waiting for ${what}`);
  }
}

/** How a run ended: the kind of its error, or "done". */
async function run(spawnFn: SpawnFn, signal: AbortSignal, timeoutMs?: number): Promise<string> {
  const input = { messages: [{ role: "user" as const, content: "hi" }], attachments: [], signal };
  const backend = makeBackend({ id: "c", adapter: "copilot" });
  try {
    for await (const event of createCliAdapter(spawnFn, timeoutMs)(backend, input)) void event;
    return "done";
  } catch (error) {
    return error instanceof BackendError ? error.kind : String(error);
  }
}

/** A run's result, or "still running" when it takes longer than a stop ever should. */
const soon = (result: Promise<string>) =>
  Promise.race([result, sleep(15_000, "still running", { ref: false })]);

test("a cancel also ends the commands the CLI started", posix, async () => {
  const { spawnFn, pids } = fakeCli();
  const controller = new AbortController();
  const result = run(spawnFn, controller.signal);
  const { cli, command } = await pids();
  controller.abort();
  assert.equal(await soon(result), "cancelled");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

test("a command in a process group of its own is ended too", posix, async () => {
  const { spawnFn, pids } = fakeCli({
    command: IGNORE_TERM,
    spawnOptions: { detached: true },
  });
  const controller = new AbortController();
  const result = run(spawnFn, controller.signal);
  const { cli, command } = await pids();
  controller.abort();
  assert.equal(await soon(result), "cancelled");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

test("a timeout ends a CLI and a command that ignore SIGTERM", posix, async () => {
  const { spawnFn, pids } = fakeCli({
    cli: `${IGNORE_TERM} ${WAIT}`,
    command: IGNORE_TERM,
    spawnOptions: { stdio: "inherit" },
  });
  const result = run(spawnFn, new AbortController().signal, 3_000);
  const { cli, command } = await pids();
  assert.equal(await soon(result), "timeout");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

test("a cancel ends a run whose CLI has gone but whose command holds stdout", posix, async () => {
  const { spawnFn, pids } = fakeCli({
    cli: "setTimeout(() => process.exit(0), 500);",
    command: IGNORE_TERM,
    spawnOptions: { stdio: "inherit" },
  });
  const controller = new AbortController();
  const result = run(spawnFn, controller.signal);
  const { cli, command } = await pids();
  await until(() => !alive(cli), "the CLI to end");
  controller.abort();
  assert.equal(await soon(result), "cancelled");
  await until(() => !alive(command), "the command to end");
});

for (const ending of ["cancelled", "timeout"] as const) {
  test(`a leftover that holds stdout can't delay a run that was ${ending}`, async () => {
    const { spawnFn, pids } = fakeCli({
      cli: "setTimeout(() => process.exit(0), 500);",
      spawnOptions: { stdio: "inherit", detached: true },
    });
    const controller = new AbortController();
    const result = run(spawnFn, controller.signal, ending === "timeout" ? 6_000 : undefined);
    const { cli } = await pids();
    await until(() => !alive(cli), "the CLI to end");
    if (ending === "cancelled") controller.abort();
    assert.equal(await soon(result), ending);
  });
}

test("a run that finished in time isn't a timeout because its caller was slow", async () => {
  const spawnFn = ((_command, _args, options) =>
    spawn(
      process.execPath,
      [
        "-e",
        'console.log(JSON.stringify({ type: "result", subtype: "success", result: "Done." }))',
      ],
      options,
    )) as SpawnFn;
  const input = {
    messages: [{ role: "user" as const, content: "hi" }],
    attachments: [],
    signal: new AbortController().signal,
    folder: tempFolder(),
    session: {},
  };
  const backend = makeBackend({ id: "c", adapter: "claude-cli" });
  const events = createCliAdapter(spawnFn, 4_000, 4_000)(backend, input);
  let text = "";
  for await (const event of events) {
    if (event.type === "session") await sleep(5_000);
    if (event.type === "text") text += event.text;
  }
  assert.equal(text, "Done.");
});

test("cancelling a CLI's own subcommand ends what it started, and doesn't wait for it", async () => {
  const { script, pids } = fakeCli({ spawnOptions: { stdio: "inherit" } });
  const controller = new AbortController();
  const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" };
  const result = runCli(process.execPath, ["-e", script], controller.signal, env).then(
    () => "done",
    () => "failed",
  );
  const { cli, command } = await pids();
  controller.abort();
  assert.equal(await soon(result), "failed");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

test("a subcommand whose CLI has gone is cancelled though a leftover holds stdout", async () => {
  const { script, pids } = fakeCli({
    cli: "setTimeout(() => process.exit(0), 500);",
    spawnOptions: { stdio: "inherit", detached: true },
  });
  const controller = new AbortController();
  const env = { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" };
  const result = runCli(process.execPath, ["-e", script], controller.signal, env).then(
    () => "done",
    () => "failed",
  );
  const { cli } = await pids();
  await until(() => !alive(cli), "the CLI to end");
  await sleep(500); // Until Node has seen it too, after which a plain kill does nothing.
  controller.abort();
  assert.equal(await soon(result), "failed");
});

test("a run that succeeds leaves what its CLI started alone", posix, async () => {
  const { spawnFn, pids } = fakeCli({
    cli: "setTimeout(() => { process.stdout.write('ok'); process.exit(0); }, 500);",
    spawnOptions: { detached: false },
  });
  const result = run(spawnFn, new AbortController().signal);
  const { command } = await pids();
  assert.equal(await soon(result), "done");
  await sleep(500);
  assert.ok(alive(command));
});

test("deleting a session ends a CLI that hangs, and what it started", posix, async (t) => {
  const { spawnFn, pids } = fakeCli({
    cli: `${IGNORE_TERM} ${WAIT}`,
    spawnOptions: { stdio: "inherit" },
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const forgotten = forgetCliSession(makeBackend({ id: "c", adapter: "codex" }), "abc-123", {
    spawn: spawnFn,
  }).then(() => "done");
  const { cli, command } = await pids();
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  assert.equal(await soon(forgotten), "done");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

/** An app with a run going, in a process group of its own, as a terminal gives it. */
function startApp(script: string, setup: string): ChildProcess {
  const module = pathToFileURL(path.join(import.meta.dirname, "../src/adapters/cli.ts")).href;
  const app = `
    import { spawn } from "node:child_process";
    import { createCliAdapter } from ${JSON.stringify(module)};
    const spawnFn = (command, args, options) =>
      spawn(process.execPath, ["-e", ${JSON.stringify(script)}], options);
    const backend = ${JSON.stringify(makeBackend({ id: "c", adapter: "copilot" }))};
    const controller = new AbortController();
    const input = {
      messages: [{ role: "user", content: "hi" }],
      attachments: [],
      signal: controller.signal,
    };
    process.stdin.once("data", () => {
      controller.abort();
      process.exit(0);
    });
    ${setup}
    try {
      for await (const _event of createCliAdapter(spawnFn)(backend, input));
    } catch {
      // The run fails when its CLI is stopped, which is no reason for the app to.
    }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", app], {
    detached: true,
    stdio: ["pipe", "ignore", "inherit"],
  });
  started.push(child.pid as number);
  return child;
}

const ended = (child: ChildProcess) =>
  new Promise<string>((resolve) =>
    child.on("exit", (code, signal) => resolve(signal ?? `code ${code}`)),
  );

for (const signal of ["SIGINT", "SIGHUP"] as const) {
  test(`${signal} from the terminal ends the app and its CLI`, posix, async () => {
    const { script, pids } = fakeCli();
    const app = startApp(script, "");
    const result = ended(app);
    const { cli, command } = await pids();
    process.kill(-(app.pid as number), signal);
    assert.equal(await soon(result), signal);
    await until(() => !alive(cli) && !alive(command), "both to end");
  });
}

test("an app that handles Ctrl+C itself still decides when to exit", posix, async () => {
  const { script, pids } = fakeCli();
  const app = startApp(
    script,
    "process.once('SIGINT', () => setTimeout(() => process.exit(7), 500));",
  );
  const result = ended(app);
  const { cli, command } = await pids();
  process.kill(-(app.pid as number), "SIGINT");
  assert.equal(await soon(result), "code 7");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

test("an app that cancels and exits at once still ends its CLI", posix, async () => {
  const { script, pids } = fakeCli();
  const app = startApp(script, "");
  const result = ended(app);
  const { cli, command } = await pids();
  app.stdin?.write("stop");
  assert.equal(await soon(result), "code 0");
  await until(() => !alive(cli) && !alive(command), "both to end");
});

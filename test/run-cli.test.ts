import assert from "node:assert/strict";
import { test } from "node:test";
import { runCli } from "../src/run-cli.ts";

const signal = new AbortController().signal;
/** Variables a child needs to start, without anything secret. */
const base: Record<string, string> = {};
for (const name of ["PATH", "Path", "SystemRoot", "PATHEXT"]) {
  const value = process.env[name];
  if (value !== undefined) base[name] = value;
}

/** Runs a script in a real child process. */
const runScript = (script: string, env: Record<string, string> = {}, abort = signal) =>
  runCli(process.execPath, ["-e", script], abort, { ...base, ...env });

/** What a run rejects with. */
const messageOf = (run: Promise<string>) =>
  run.then(
    () => assert.fail("the run should have failed"),
    (error: Error) => error.message,
  );

/** A script that writes a text a byte at a time, so its characters arrive split. */
const byteByByte = (stream: "stdout" | "stderr", text: string, code: number) => `
  const bytes = Buffer.from(${JSON.stringify(text)});
  let next = 0;
  const timer = setInterval(() => {
    if (next < bytes.length) process.${stream}.write(bytes.subarray(next, ++next));
    else { clearInterval(timer); process.exitCode = ${code}; }
  }, 20);`;

test("a command's output arrives whole, also where a character is split between chunks", async () => {
  assert.equal(await runScript(byteByByte("stdout", "é→😀\n", 0)), "é→😀\n");
});

test("a command gets only the environment it is given", async () => {
  const script = "process.stdout.write(String(process.env.RUN_CLI_TEST))";
  assert.equal(await runScript(script, { RUN_CLI_TEST: "given" }), "given");
});

test("a failing command rejects with the first line of its error output, decoded whole", async () => {
  const message = await messageOf(runScript(byteByByte("stderr", "é😀\nmore", 3)));
  assert.equal(message, `${process.execPath} -e failed: é😀`);
});

test("a command that fails without a word rejects with its exit code", async () => {
  const message = await messageOf(runScript("process.exitCode = 3"));
  assert.equal(message, `${process.execPath} -e failed: exit code 3`);
});

test("a secret in the child's environment never appears in its error", async () => {
  const script = "console.error('bad token ' + process.env.MY_TOKEN); process.exitCode = 1";
  const message = await messageOf(runScript(script, { MY_TOKEN: "tok-made-up-123" }));
  assert.equal(message, `${process.execPath} -e failed: bad token [key]`);
});

test("a secret of several lines is removed before the error is cut to its first line", async () => {
  const script = "console.error('bad ' + process.env.MY_KEY + ' key'); process.exitCode = 1";
  const message = await messageOf(runScript(script, { MY_KEY: "made-up-1\nmade-up-2" }));
  assert.equal(message, `${process.execPath} -e failed: bad [key] key`);
});

test("a secret with a colour code inside it is removed from the error", async () => {
  const script =
    "const t = process.env.MY_TOKEN; process.exitCode = 1;" +
    "console.error('bad ' + t.slice(0, 5) + '\\x1b[31m' + t.slice(5))";
  const message = await messageOf(runScript(script, { MY_TOKEN: "tok-made-up-123" }));
  assert.equal(message, `${process.execPath} -e failed: bad [key]`);
});

test("a missing command rejects, without a secret its name holds", async () => {
  const run = runCli("no-such-cli-tok-made-up-123", ["models"], signal, {
    ...base,
    MY_TOKEN: "tok-made-up-123",
  });
  const message = await messageOf(run);
  assert.match(message, /^no-such-cli-\[key\] failed: .*ENOENT/);
  assert.doesNotMatch(message, /made-up/);
});

test("an aborted command rejects", async () => {
  const controller = new AbortController();
  const run = messageOf(runScript("setInterval(() => {}, 1000)", {}, controller.signal));
  setTimeout(() => controller.abort(), 50);
  assert.match(await run, /failed: The operation was aborted/);
});

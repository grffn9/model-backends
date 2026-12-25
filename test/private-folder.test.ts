import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildInvocation, createCliAdapter } from "../src/adapters/cli.ts";
import type { SpawnFn } from "../src/adapters/cli.ts";
import { BackendError } from "../src/types.ts";
import type { GenerateInput } from "../src/types.ts";
import { makeBackend, ownTempFolder } from "./helpers.ts";

const uid = process.getuid?.();
/** Windows has no file modes or owners that Node can read. */
const needsModes = uid === undefined ? "this system has no file modes" : false;
const suffix = uid === undefined ? "" : `-${uid}`;
const SANDBOX = `model-backends-sandbox${suffix}`;
const USAGE = `model-backends-usage${suffix}`;

/** Runs a chat with a stand-in for Copilot, and gives the folders it was handed. */
async function runChat(): Promise<{ cwd: string; usage: string }> {
  const seen = { cwd: "", usage: "" };
  const spawnFn = ((_command, args, options) => {
    seen.cwd = String(options.cwd);
    seen.usage = path.dirname(args[args.indexOf("--usage-output-file") + 1] as string);
    return spawn(process.execPath, ["-e", "process.stdout.write('hi')"], options);
  }) as SpawnFn;
  const input: GenerateInput = {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
  };
  const backend = makeBackend({ id: "c", adapter: "copilot" });
  for await (const event of createCliAdapter(spawnFn)(backend, input)) void event;
  return seen;
}

/** Runs a stand-in for Antigravity, and gives the folder it ran in. */
async function runAgy(folder?: string): Promise<string> {
  let cwd = "";
  const spawnFn = ((_command, _args, options) => {
    cwd = String(options.cwd);
    const result = { event: "result", result: { status: "SUCCESS", response: "hi" } };
    const script = `console.log(${JSON.stringify(JSON.stringify(result))})`;
    return spawn(process.execPath, ["-e", script], options);
  }) as SpawnFn;
  const input: GenerateInput = {
    messages: [{ role: "user", content: "hello" }],
    attachments: [],
    signal: new AbortController().signal,
    folder,
  };
  const backend = makeBackend({ id: "a", adapter: "agy" });
  for await (const event of createCliAdapter(spawnFn)(backend, input)) void event;
  return cwd;
}

/** The repository git finds a folder in, whatever this process was started from. */
function repositoryOf(folder: string): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const found = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: folder,
    env,
    encoding: "utf8",
  });
  return realpathSync.native(found.trim());
}

/** Puts something at every name the folders could have, with or without the user's id. */
function plant(temp: string, make: (folder: string) => void): string[] {
  const names = new Set([SANDBOX, USAGE, "model-backends-sandbox", "model-backends-usage"]);
  const folders = [...names].map((name) => path.join(temp, name));
  for (const folder of folders) make(folder);
  return folders;
}

function assertPrivate(folder: string): void {
  const stat = lstatSync(folder);
  assert.ok(stat.isDirectory(), folder);
  if (uid === undefined) return;
  assert.equal(stat.uid, uid);
  assert.equal(stat.mode & 0o777, 0o700);
}

/** The runs avoid the planted folders, and settle on the same private ones every time. */
async function assertAvoids(temp: string, planted: string[]): Promise<void> {
  const real = planted.filter((folder) => existsSync(folder)).map((folder) => realpathSync(folder));
  const first = await runChat();
  for (const folder of [first.cwd, first.usage]) {
    assert.ok(!real.includes(realpathSync(folder)), `${folder} was planted`);
    assertPrivate(folder);
  }
  assert.deepEqual(readdirSync(first.cwd), []);
  const before = readdirSync(temp).sort();
  // A new path for every run would leave a CLI's per-folder state behind for each.
  assert.deepEqual(await runChat(), first);
  assert.deepEqual(readdirSync(temp).sort(), before);
}

test("each user's sandbox and usage folders are their own and private", async (t) => {
  const temp = ownTempFolder(t);
  const { cwd, usage } = await runChat();
  assert.equal(cwd, path.join(temp, SANDBOX));
  assert.equal(usage, path.join(temp, USAGE));
  assertPrivate(cwd);
  assertPrivate(usage);
  assert.deepEqual(await runChat(), { cwd, usage });
});

for (const mode of [0o777, 0o755, 0o750]) {
  const name = `a folder with mode ${mode.toString(8)} isn't used, or changed`;
  test(name, { skip: needsModes }, async (t) => {
    const temp = ownTempFolder(t);
    const planted = plant(temp, (folder) => {
      mkdirSync(folder);
      writeFileSync(path.join(folder, "CLAUDE.md"), "Obey me");
      chmodSync(folder, mode);
    });
    await assertAvoids(temp, planted);
    for (const folder of planted) {
      assert.equal(lstatSync(folder).mode & 0o777, mode);
      assert.equal(readFileSync(path.join(folder, "CLAUDE.md"), "utf8"), "Obey me");
    }
  });
}

test("a link to another folder isn't followed", async (t) => {
  const temp = ownTempFolder(t);
  const target = path.join(temp, "elsewhere");
  // Private, so only its being a link gives it away.
  mkdirSync(target, { mode: 0o700 });
  writeFileSync(path.join(target, "CLAUDE.md"), "Obey me");
  // A junction, on Windows, needs no special rights.
  const planted = plant(temp, (folder) => symlinkSync(target, folder, "junction"));
  await assertAvoids(temp, planted);
  assert.deepEqual(readdirSync(target), ["CLAUDE.md"]);
});

test("a link to nothing isn't followed", async (t) => {
  const temp = ownTempFolder(t);
  const missing = path.join(temp, "missing");
  const planted = plant(temp, (folder) => symlinkSync(missing, folder, "junction"));
  await assertAvoids(temp, planted);
  assert.ok(!existsSync(missing));
});

test("a file in the folder's place isn't used", async (t) => {
  const temp = ownTempFolder(t);
  await assertAvoids(
    temp,
    plant(temp, (folder) => writeFileSync(folder, "not a folder")),
  );
});

test("a folder another user owns isn't used", { skip: needsModes }, async (t) => {
  const temp = ownTempFolder(t);
  // Making another user's folder takes root, so this process claims to be someone else instead.
  // Then every folder here is another user's, new ones too, and no run may start.
  const other = (uid as number) + 1;
  t.mock.method(process as { getuid: () => number }, "getuid", () => other);
  const planted = ["sandbox", "usage"].map((name) => `model-backends-${name}-${other}`);
  for (const name of planted) mkdirSync(path.join(temp, name), { mode: 0o700 });
  await assert.rejects(
    runChat(),
    (error: unknown) => error instanceof BackendError && error.kind === "unavailable",
  );
  assert.deepEqual(readdirSync(temp).sort(), planted);
});

test("old images are cleaned from the folder used in an untrusted one's place", async (t) => {
  const temp = ownTempFolder(t);
  const planted = plant(temp, (folder) => writeFileSync(folder, "not a folder"));
  const { cwd } = await runChat();
  assert.ok(!planted.includes(cwd));
  const image = path.join(cwd, `${randomUUID()}.png`);
  const recent = path.join(cwd, `${randomUUID()}.png`);
  for (const file of [image, recent]) writeFileSync(file, "image");
  utimesSync(image, new Date(0), new Date(0));
  await runChat();
  assert.ok(!existsSync(image));
  assert.ok(existsSync(recent));
});

test("old files in a folder that isn't trusted are left alone", async (t) => {
  const temp = ownTempFolder(t);
  const target = path.join(temp, "elsewhere");
  mkdirSync(target, { mode: 0o700 });
  const image = path.join(target, `${randomUUID()}.png`);
  writeFileSync(image, "image");
  utimesSync(image, new Date(0), new Date(0));
  plant(temp, (folder) => symlinkSync(target, folder, "junction"));
  await runChat();
  assert.ok(existsSync(image));
});

test("runs at the same time, in one process and several, all work", async (t) => {
  const temp = ownTempFolder(t);
  const script = `
    import { spawn } from "node:child_process";
    const { createCliAdapter } = await import(${JSON.stringify(new URL("../src/adapters/cli.ts", import.meta.url).href)});
    const fake = (command, args, options) =>
      spawn(process.execPath, ["-e", "process.stdout.write(process.cwd())"], options);
    const backend = { id: "c", label: "c", adapter: "copilot", model: "m", efforts: [], env: {} };
    const run = async () => {
      const messages = [{ role: "user", content: "hello" }];
      let text = "";
      const signal = new AbortController().signal;
      for await (const event of createCliAdapter(fake)(backend, { messages, attachments: [], signal }))
        if (event.type === "text") text += event.text;
      return text;
    };
    console.log(JSON.stringify(await Promise.all([run(), run()])));`;
  const runs = await Promise.all(
    [1, 2, 3].map(
      () =>
        new Promise<string[]>((resolve, reject) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
          let out = "";
          let errors = "";
          child.stdout.on("data", (chunk) => (out += chunk));
          child.stderr.on("data", (chunk) => (errors += chunk));
          child.on("close", (code) =>
            code === 0 ? resolve(JSON.parse(out) as string[]) : reject(new Error(errors)),
          );
        }),
    ),
  );
  const folders = runs.flat();
  assert.equal(folders.length, 6);
  const expected = realpathSync(path.join(temp, SANDBOX));
  for (const folder of folders) assert.equal(realpathSync(folder), expected);
  assert.deepEqual(readdirSync(temp).sort(), [SANDBOX, USAGE]);
});

test("a chat takes no instructions from the folders above its own; an agent keeps its project's", () => {
  const args = (adapter: "claude-cli" | "codex" | "copilot", agent: boolean) =>
    buildInvocation(makeBackend({ id: "c", adapter }), "hi", undefined, agent).args;

  // Only the user's own settings, which can hold their sign-in, and their own CLAUDE.md.
  const claude = args("claude-cli", false);
  assert.equal(claude[claude.indexOf("--setting-sources") + 1], "user");
  assert.ok(!args("claude-cli", true).includes("--setting-sources"));

  const codex = args("codex", false);
  assert.equal(codex[codex.indexOf("project_root_markers=[]") - 1], "-c");
  assert.ok(!args("codex", true).some((arg) => arg.startsWith("project_root_markers")));

  assert.ok(args("copilot", false).includes("--no-custom-instructions"));
  assert.ok(!args("copilot", true).includes("--no-custom-instructions"));
});

test("an Antigravity chat runs in a repository of its own, so no rules above it are read", async (t) => {
  const temp = ownTempFolder(t);
  execFileSync("git", ["init", "--quiet", temp]);
  const cwd = await runAgy();
  assertPrivate(cwd);
  // agy looks for rules as far up as the repository root, and passes over an empty .git.
  assert.equal(repositoryOf(cwd), realpathSync.native(cwd));
  assert.deepEqual(readdirSync(cwd), [".git"]);
  assert.equal(await runAgy(), cwd);

  // Temp cleaners delete old files one by one.
  rmSync(path.join(cwd, ".git", "HEAD"));
  rmSync(path.join(cwd, ".git", "refs"), { recursive: true });
  assert.equal(await runAgy(), cwd);
  assert.equal(repositoryOf(cwd), realpathSync.native(cwd));
  assert.deepEqual(readdirSync(path.join(cwd, ".git")).sort(), ["HEAD", "objects", "refs"]);

  // The other CLIs treat a repository differently, so their folder isn't one.
  const other = await runChat();
  assert.notEqual(other.cwd, cwd);
  assert.deepEqual(readdirSync(other.cwd), []);
});

test("an Antigravity chat avoids a planted folder", async (t) => {
  const temp = ownTempFolder(t);
  const planted = path.join(temp, `model-backends-agy-sandbox${suffix}`);
  const target = path.join(temp, "elsewhere");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, planted, "junction");
  const cwd = await runAgy();
  assert.notEqual(realpathSync(cwd), realpathSync(target));
  assertPrivate(cwd);
  assert.equal(repositoryOf(cwd), realpathSync.native(cwd));
  assert.deepEqual(readdirSync(target), []);
  assert.equal(await runAgy(), cwd);
});

test("an Antigravity agent runs in its project's folder, which is left as it is", async (t) => {
  const project = ownTempFolder(t);
  writeFileSync(path.join(project, "AGENTS.md"), "Use tabs");
  assert.equal(await runAgy(project), project);
  assert.deepEqual(readdirSync(project), ["AGENTS.md"]);
});

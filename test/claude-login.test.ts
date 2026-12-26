import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import {
  ClaudeLogin,
  SIGNED_IN_MARKER,
  claudeLoginEnv,
  repairSpawnHelper,
  screenLines,
  spawnHelperProblem,
} from "../src/claude-login.ts";
import type { PtyProcess, RunCommand, SpawnPty } from "../src/claude-login.ts";

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "model-backends-claude-login-"));
  folders.push(dir);
  return path.join(dir, "claude");
}

class FakePty implements PtyProcess {
  written: string[] = [];
  killed = false;
  private data: ((data: string) => void)[] = [];
  private exit: ((event: { exitCode: number }) => void)[] = [];
  onData(listener: (data: string) => void) {
    this.data.push(listener);
  }
  onExit(listener: (event: { exitCode: number }) => void) {
    this.exit.push(listener);
  }
  write(data: string) {
    this.written.push(data);
  }
  kill() {
    this.killed = true;
  }
  print(data: string) {
    for (const listener of this.data) listener(data);
  }
  close(exitCode: number) {
    for (const listener of this.exit) listener({ exitCode });
  }
}

function harness(loggedIn = true) {
  const spawned: { file: string; args: string[]; options: Parameters<SpawnPty>[2] }[] = [];
  const ptys: FakePty[] = [];
  const runs: { args: string[]; env: Record<string, string> }[] = [];
  const spawnPty: SpawnPty = (file, args, options) => {
    spawned.push({ file, args, options });
    const pty = new FakePty();
    ptys.push(pty);
    return pty;
  };
  const run: RunCommand = async (_file, args, options) => {
    runs.push({ args, env: options.env });
    return { code: 0, stdout: JSON.stringify({ loggedIn, authMethod: "claude.ai" }) };
  };
  const env = {
    PATH: "/usr/bin",
    HOME: "/home/ann",
    LC_ALL: "en_US.UTF-8",
    ANTHROPIC_API_KEY: "sk-ant-host",
    CLAUDE_CODE_OAUTH_TOKEN: "host-token",
    ANTHROPIC_AUTH_TOKEN: "host-auth",
    GH_TOKEN: "gho_host",
    APP_SECRET_KEY: "s",
    DATABASE_URL: "postgres://x",
    CLAUDE_CONFIG_DIR: "/home/host/.claude",
  };
  const dir = folder();
  const login = new ClaudeLogin({ folder: dir, command: "claude", env, spawnPty, run });
  return { login, spawned, ptys, runs, dir };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the sign-in environment holds the folder and none of the host's secrets", () => {
  const env = claudeLoginEnv("/data/ann/claude", {
    PATH: "/usr/bin",
    Path: "C:\\Windows",
    SystemRoot: "C:\\Windows",
    LC_CTYPE: "UTF-8",
    ANTHROPIC_API_KEY: "sk-ant-host",
    CLAUDE_CODE_OAUTH_TOKEN: "t",
    ANTHROPIC_AUTH_TOKEN: "t",
    ANTHROPIC_BASE_URL: "https://proxy",
    GITHUB_TOKEN: "t",
    CLAUDE_CONFIG_DIR: "/host",
    SESSION_SECRET: "s",
  });
  assert.deepEqual(env, {
    PATH: "/usr/bin",
    Path: "C:\\Windows",
    SystemRoot: "C:\\Windows",
    LC_CTYPE: "UTF-8",
    CLAUDE_CONFIG_DIR: "/data/ann/claude",
    TERM: "xterm-256color",
    COLUMNS: "1000",
    DISABLE_AUTOUPDATER: "1",
  });
});

test("screen lines drop escape codes and redraws", () => {
  const raw =
    "\x1b[2J\x1b[HOpening browser…\r\n\x1b]0;title\x07\x1b[1mPaste code here:\x1b[0m \r\n" +
    "\x1b[HOpening browser…\r\nhttps://claude.ai/oauth/authorize?code=true&x=1\r\n";
  assert.deepEqual(screenLines(raw), [
    "Opening browser…",
    "Paste code here:",
    "https://claude.ai/oauth/authorize?code=true&x=1",
  ]);
});

test("a sign-in runs unmodified claude auth login in the person's folder", async () => {
  const { login, spawned, dir } = harness();
  const snapshot = await login.start();
  assert.equal(snapshot.state, "running");
  assert.equal(spawned.length, 1);
  const [run] = spawned;
  assert.equal(run?.file, "claude");
  assert.deepEqual(run?.args, ["auth", "login", "--claudeai"]);
  assert.equal(run?.options.cwd, dir);
  assert.equal(run?.options.cols, 1000);
  assert.equal(run?.options.env.CLAUDE_CONFIG_DIR, dir);
  for (const name of [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_AUTH_TOKEN",
    "GH_TOKEN",
    "APP_SECRET_KEY",
    "DATABASE_URL",
  ]) {
    assert.equal(run?.options.env[name], undefined, `${name} must not reach the sign-in`);
  }
});

test("the terminal's output is shown and a typed line is sent with Enter", async () => {
  const { login, ptys } = harness();
  await login.start();
  const pty = ptys[0]!;
  pty.print("\x1b[1mVisit https://claude.ai/oauth/authorize?x=1\x1b[0m\r\nPaste code here: ");
  assert.deepEqual(login.snapshot().lines, [
    "Visit https://claude.ai/oauth/authorize?x=1",
    "Paste code here:",
  ]);
  login.send("abc#123\n");
  assert.deepEqual(pty.written, ["abc#123\r"]);
});

test("a finished sign-in is checked with claude auth status and marked connected", async () => {
  const { login, ptys, runs, dir } = harness(true);
  await login.start();
  assert.equal(login.connected(), false);
  ptys[0]!.close(0);
  await settle();
  assert.deepEqual(runs[0]?.args, ["auth", "status", "--json"]);
  assert.equal(runs[0]?.env.CLAUDE_CONFIG_DIR, dir);
  const snapshot = login.snapshot();
  assert.equal(snapshot.state, "signed-in");
  assert.equal(snapshot.connected, true);
  assert.deepEqual(login.login(), { CLAUDE_CONFIG_DIR: dir });
  // The folder holds only what Claude Code wrote, and the empty marker.
  assert.deepEqual(readdirSync(dir), [SIGNED_IN_MARKER]);
});

test("a sign-in that exits without signing in fails", async () => {
  const notSignedIn = harness(false);
  await notSignedIn.login.start();
  notSignedIn.ptys[0]!.close(0);
  await settle();
  assert.equal(notSignedIn.login.snapshot().state, "failed");
  assert.equal(notSignedIn.login.connected(), false);

  const crashed = harness(true);
  await crashed.login.start();
  crashed.ptys[0]!.close(1);
  await settle();
  assert.equal(crashed.login.snapshot().state, "failed");
  assert.equal(crashed.runs.length, 0);
});

test("starting again ends the open sign-in, and its exit is ignored", async () => {
  const { login, ptys } = harness(true);
  await login.start();
  await login.start();
  assert.equal(ptys[0]!.killed, true);
  ptys[0]!.close(0);
  await settle();
  assert.equal(login.snapshot().state, "running");
});

test("a sign-in whose result can't be saved fails instead of ending the process", async () => {
  const dir = folder();
  const pty = new FakePty();
  const login = new ClaudeLogin({
    folder: dir,
    command: "claude",
    env: {},
    spawnPty: () => pty,
    run: async () => {
      rmSync(dir, { recursive: true, force: true });
      return { code: 0, stdout: '{"loggedIn":true}' };
    },
  });
  await login.start();
  pty.close(0);
  await settle();
  const snapshot = login.snapshot();
  assert.equal(snapshot.state, "failed");
  assert.match(snapshot.error, /Couldn't check or save the Claude sign-in/);
  assert.ok(!snapshot.error.includes(dir), "a person isn't shown the server's folders");
  assert.equal(snapshot.connected, false);
  assert.throws(() => login.send("code"), /No Claude sign-in is open/);
});

test("typing with no sign-in open is refused", () => {
  const { login } = harness();
  assert.throws(() => login.send("code"), /No Claude sign-in is open/);
});

test("signing out runs claude auth logout, then deletes the folder", async () => {
  const { login, ptys, runs, dir } = harness(true);
  await login.start();
  ptys[0]!.close(0);
  await settle();
  writeFileSync(path.join(dir, "settings.json"), "{}");
  await login.signOut();
  assert.deepEqual(runs.at(-1)?.args, ["auth", "logout"]);
  assert.equal(runs.at(-1)?.env.CLAUDE_CONFIG_DIR, dir);
  assert.equal(existsSync(dir), false);
  assert.equal(login.connected(), false);
});

/** A login whose claude commands each wait until the test answers them. */
function heldHarness() {
  const dir = folder();
  const ptys: FakePty[] = [];
  const held: {
    args: string[];
    answer: (result: { code: number | null; stdout: string }) => void;
    fail: (error: Error) => void;
  }[] = [];
  const login = new ClaudeLogin({
    folder: dir,
    command: "claude",
    env: {},
    spawnPty: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
    run: (_file, args) =>
      new Promise((answer, fail) => {
        held.push({ args, answer, fail });
      }),
  });
  return { login, ptys, held, dir };
}

test("a sign-in started during a sign-out waits for it and keeps its folder", async () => {
  const { login, ptys, held, dir } = heldHarness();
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "old.json"), "{}");
  const signingOut = login.signOut();
  const starting = login.start();
  await settle();
  assert.equal(ptys.length, 0, "no terminal opens while claude auth logout runs");
  held[0]!.answer({ code: 0, stdout: "" });
  await signingOut;
  assert.equal((await starting).state, "running");
  assert.equal(login.snapshot().state, "running");
  assert.equal(ptys.length, 1);
  assert.deepEqual(readdirSync(dir), [], "the old folder went, and the new one stays");
  login.send("code");
  assert.deepEqual(ptys[0]!.written, ["code\r"]);
});

test("a sign-in started during a sign-out that fails still opens", async () => {
  const { login, held } = heldHarness();
  mkdirSync(login.folder, { recursive: true });
  const signingOut = login.signOut();
  const starting = login.start();
  held[0]!.fail(new Error("spawn failed"));
  await assert.rejects(signingOut, /spawn failed/);
  assert.equal((await starting).state, "running");
});

test("signing out twice runs one claude auth logout", async () => {
  const { login, held, dir } = heldHarness();
  mkdirSync(dir, { recursive: true });
  const both = [login.signOut(), login.signOut()];
  assert.equal(held.length, 1);
  held[0]!.answer({ code: 0, stdout: "" });
  await Promise.all(both);
  mkdirSync(dir, { recursive: true });
  const again = login.signOut();
  assert.equal(held.length, 2, "a later sign-out runs its own");
  held[1]!.answer({ code: 0, stdout: "" });
  await again;
});

for (const stop of ["cancel", "signOut"] as const) {
  test(`${stop}() while a sign-in is waiting to open stops it opening`, async () => {
    const { login, ptys, held, dir } = heldHarness();
    mkdirSync(dir, { recursive: true });
    const signingOut = login.signOut();
    const starting = login.start();
    const stopping = login[stop]();
    held[0]!.answer({ code: 0, stdout: "" });
    await Promise.all([signingOut, stopping]);
    assert.equal((await starting).state, "idle");
    assert.equal(ptys.length, 0);
    assert.equal(existsSync(dir), false);
  });
}

test("of two sign-ins waiting to open, the last keeps its terminal", async () => {
  const { login, ptys, held, dir } = heldHarness();
  mkdirSync(dir, { recursive: true });
  const signingOut = login.signOut();
  const starting = [login.start(), login.start()];
  held[0]!.answer({ code: 0, stdout: "" });
  await Promise.all([signingOut, ...starting]);
  assert.deepEqual(
    ptys.map((pty) => pty.killed),
    [true, false],
  );
  assert.equal(login.snapshot().state, "running");
});

const LOGGED_IN = { code: 0, stdout: '{"loggedIn":true}' };
/** Claude Code exits 1 when it is signed out. */
const LOGGED_OUT = { code: 1, stdout: '{"loggedIn":false}' };

/** heldHarness, with a folder marked signed in unless told otherwise. */
function markedHarness(marked = true) {
  const harness = heldHarness();
  mkdirSync(harness.dir, { recursive: true });
  if (marked) writeFileSync(path.join(harness.dir, SIGNED_IN_MARKER), "");
  return harness;
}

test("asking Claude Code for its status brings connected() up to date", async () => {
  const { login, held } = markedHarness();
  const out = login.status();
  held[0]!.answer(LOGGED_OUT);
  assert.equal(await out, false);
  assert.equal(login.connected(), false);
  const back = login.status();
  held[1]!.answer(LOGGED_IN);
  assert.equal(await back, true);
  assert.equal(login.connected(), true);
});

test("a status check that got no answer leaves connected() as it was", async () => {
  for (const marked of [true, false]) {
    for (const result of [
      { code: null, stdout: "" },
      { code: null, stdout: `{"loggedIn":${!marked}}` },
      { code: 0, stdout: "not JSON" },
      { code: 0, stdout: "null" },
      { code: 0, stdout: '{"loggedIn":"yes"}' },
      { code: 1, stdout: "" },
    ]) {
      const { login, held } = markedHarness(marked);
      const asked = login.status();
      held[0]!.answer(result);
      assert.equal(await asked, false);
      assert.equal(login.connected(), marked, JSON.stringify(result));
    }
    const { login, held } = markedHarness(marked);
    const asked = login.status();
    held[0]!.fail(new Error("spawn failed"));
    await assert.rejects(asked, /spawn failed/);
    assert.equal(login.connected(), marked);
  }
});

test("a status answer from before a sign-out or a sign-in changes nothing", async () => {
  const signedOut = markedHarness();
  const before = signedOut.login.status();
  const signingOut = signedOut.login.signOut();
  const during = signedOut.login.status();
  signedOut.held[1]!.answer({ code: 0, stdout: "" });
  await signingOut;
  mkdirSync(signedOut.dir, { recursive: true });
  signedOut.held[0]!.answer(LOGGED_IN);
  signedOut.held[2]!.answer(LOGGED_IN);
  await Promise.all([before, during]);
  assert.equal(signedOut.login.connected(), false);

  const signedIn = markedHarness(false);
  const early = signedIn.login.status();
  await signedIn.login.start();
  const open = signedIn.login.status();
  signedIn.ptys[0]!.close(0);
  signedIn.held[2]!.answer(LOGGED_IN);
  await settle();
  assert.equal(signedIn.login.connected(), true);
  signedIn.held[0]!.answer(LOGGED_OUT);
  signedIn.held[1]!.answer(LOGGED_OUT);
  await Promise.all([early, open]);
  assert.equal(signedIn.login.connected(), true);
});

test("a new sign-in given up leaves the person connected on the old one", async () => {
  const { login } = markedHarness();
  const snapshot = await login.start();
  assert.equal(snapshot.connected, false, "an open sign-in isn't shown as done");
  assert.equal(login.connected(), true, "runs still work on the old sign-in");
  login.cancel();
  assert.deepEqual(
    [login.snapshot().state, login.snapshot().connected, login.connected()],
    ["idle", true, true],
  );
});

test("a new sign-in that fails asks whether the old one still holds", async () => {
  for (const [answer, connected] of [
    [LOGGED_IN, true],
    [LOGGED_OUT, false],
  ] as const) {
    const { login, ptys, held } = markedHarness();
    await login.start();
    ptys[0]!.close(1);
    held[0]!.answer(answer);
    await settle();
    assert.equal(login.snapshot().state, "failed");
    assert.equal(login.snapshot().connected, connected);
  }
});

test("signing out deletes the folder even when claude auth logout can't run", async () => {
  const { login, held, dir } = markedHarness();
  writeFileSync(path.join(dir, ".credentials.json"), "{}");
  const signingOut = login.signOut();
  held[0]!.fail(new Error("spawn failed"));
  await assert.rejects(signingOut, /spawn failed/);
  assert.equal(existsSync(dir), false);
  assert.equal(login.connected(), false);
});

test("signing out deletes the folder when claude auth logout fails or times out", async () => {
  for (const code of [1, null]) {
    const { login, held, dir } = markedHarness();
    const signingOut = login.signOut();
    held[0]!.answer({ code, stdout: "" });
    await signingOut;
    assert.equal(existsSync(dir), false);
  }
});

test("without Claude Code it says so", async () => {
  const login = new ClaudeLogin({
    folder: folder(),
    env: { PATH: "" },
    spawnPty: () => new FakePty(),
  });
  assert.equal(await login.unavailable(), "Claude Code isn't installed here");
  await assert.rejects(login.start(), /isn't installed/);
  assert.equal(await login.status(), false);
});

/** Windows has no execute bit: every file there passes as executable, so there's none to check. */
const HAS_EXECUTE_BIT = process.platform !== "win32";
const needsExecuteBit = { skip: HAS_EXECUTE_BIT ? false : "Windows has no execute bit" };

test("a node-pty spawn-helper without its execute bit is explained", () => {
  const dir = folder();
  const prebuilt = path.join(dir, "prebuilds", "darwin-arm64");
  mkdirSync(prebuilt, { recursive: true });
  const helper = path.join(prebuilt, "spawn-helper");
  writeFileSync(helper, "", { mode: 0o644 });
  if (HAS_EXECUTE_BIT) {
    assert.match(spawnHelperProblem(dir, "darwin", "arm64"), /isn't executable: run chmod \+x/);
  }
  chmodSync(helper, 0o755);
  assert.equal(spawnHelperProblem(dir, "darwin", "arm64"), "");
  assert.equal(spawnHelperProblem(dir, "win32", "x64"), "", "Windows uses ConPTY, no helper");
  assert.equal(spawnHelperProblem(path.join(dir, "none"), "linux", "x64"), "");
});

test(
  "a node-pty spawn-helper without its execute bit gets it, as chmod +x would",
  needsExecuteBit,
  () => {
    const dir = folder();
    const prebuilt = path.join(dir, "prebuilds", "darwin-arm64");
    mkdirSync(prebuilt, { recursive: true });
    const helper = path.join(prebuilt, "spawn-helper");
    writeFileSync(helper, "", { mode: 0o644 });
    chmodSync(helper, 0o644);
    assert.equal(repairSpawnHelper(dir, "darwin", "arm64"), "");
    assert.equal(statSync(helper).mode & 0o777, 0o755);
    assert.equal(spawnHelperProblem(dir, "darwin", "arm64"), "");
  },
);

test(
  "a node-pty spawn-helper that can't be changed still names the chmod to run",
  needsExecuteBit,
  () => {
    const dir = folder();
    const prebuilt = path.join(dir, "prebuilds", "darwin-x64");
    mkdirSync(prebuilt, { recursive: true });
    const helper = path.join(prebuilt, "spawn-helper");
    writeFileSync(helper, "", { mode: 0o644 });
    chmodSync(helper, 0o644);
    const refuse = () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    };
    assert.match(
      repairSpawnHelper(dir, "darwin", "x64", refuse),
      /isn't executable: run chmod \+x ".*spawn-helper"/,
    );
    assert.equal(statSync(helper).mode & 0o777, 0o644);
  },
);

test("an executable spawn-helper, or none, is left alone", () => {
  const dir = folder();
  const prebuilt = path.join(dir, "prebuilds", "linux-x64");
  mkdirSync(prebuilt, { recursive: true });
  const helper = path.join(prebuilt, "spawn-helper");
  writeFileSync(helper, "", { mode: 0o700 });
  chmodSync(helper, 0o700);
  const untouched = () => assert.fail("chmod should not run");
  assert.equal(repairSpawnHelper(dir, "linux", "x64", untouched), "");
  assert.equal(repairSpawnHelper(path.join(dir, "none"), "linux", "x64", untouched), "");
  assert.equal(repairSpawnHelper(dir, "win32", "x64", untouched), "");
});

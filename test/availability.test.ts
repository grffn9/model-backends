import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkBackend, findCommand, findCommandOn } from "../src/availability.ts";
import { makeBackend } from "./helpers.ts";

const NODE = "C:\\Program Files\\nodejs";
const TOOLS = "C:\\tools";

/** Looks a command up on a made-up Windows machine, whose file names ignore case. */
function onWindows(command: string, files: string[], env: Record<string, string> = {}) {
  const names = new Set(files.map((file) => file.toLowerCase()));
  const found = findCommandOn(
    "win32",
    command,
    { PATH: `${NODE};${TOOLS}`, PATHEXT: ".com;.exe;.bat;.cmd", ...env },
    (file) => names.has(file.toLowerCase()),
  );
  return found;
}

/** Looks a command up on a made-up Linux machine. */
function onLinux(command: string, files: string[]) {
  return findCommandOn("linux", command, { PATH: "/usr/bin:/opt/bin", PATHEXT: ".exe" }, (file) =>
    files.includes(file),
  );
}

test("a Windows path works with forward, back or mixed slashes", () => {
  const file = `${NODE}\\node.exe`;
  for (const command of [
    "C:/Program Files/nodejs/node.exe",
    "C:\\Program Files\\nodejs\\node.exe",
    "C:/Program Files\\nodejs/node.exe",
    "C:/Program Files/nodejs/node",
  ]) {
    assert.equal(onWindows(command, [file]), file, command);
  }
});

test("a bare name on Windows skips a file with no extension", () => {
  assert.equal(onWindows("npm", [`${NODE}\\npm`, `${NODE}\\npm.cmd`]), `${NODE}\\npm.cmd`);
  assert.equal(
    onWindows("claude", [`${NODE}\\claude`, `${NODE}\\claude.exe`]),
    `${NODE}\\claude.exe`,
  );
  assert.equal(onWindows("npm", [`${NODE}\\npm`, `${TOOLS}\\npm.cmd`]), `${TOOLS}\\npm.cmd`);
  assert.equal(onWindows("npm", [`${NODE}\\npm`]), null);
});

test("a Windows path prefers the runnable file, and still finds one with no extension", () => {
  assert.equal(
    onWindows("C:/tools/claude", [`${TOOLS}\\claude`, `${TOOLS}\\claude.exe`]),
    `${TOOLS}\\claude.exe`,
  );
  assert.equal(onWindows("C:/tools/claude", [`${TOOLS}\\claude`]), `${TOOLS}\\claude`);
});

test("a Windows command named with its extension is found as named", () => {
  assert.equal(
    onWindows("npm.cmd", [`${NODE}\\npm.cmd`, `${NODE}\\npm.cmd.exe`]),
    `${NODE}\\npm.cmd`,
  );
  assert.equal(onWindows("NPM.CMD", [`${NODE}\\npm.cmd`]), `${NODE}\\NPM.CMD`);
  assert.equal(onWindows("tool.js", [`${TOOLS}\\tool.js`]), `${TOOLS}\\tool.js`);
});

test("a dot in a Windows command's name isn't taken for a runnable extension", () => {
  const files = [`${TOOLS}\\python3.11`, `${TOOLS}\\python3.11.exe`];
  assert.equal(onWindows("python3.11", files), `${TOOLS}\\python3.11.exe`);
});

test("an empty PATHEXT means the usual Windows extensions", () => {
  assert.equal(onWindows("npm", [`${NODE}\\npm.cmd`], { PATHEXT: "" }), `${NODE}\\npm.CMD`);
});

test("macOS and Linux look for the exact name, and only / makes a path", () => {
  assert.equal(onLinux("claude", ["/opt/bin/claude", "/usr/bin/claude.exe"]), "/opt/bin/claude");
  assert.equal(onLinux("claude", ["/usr/bin/claude.exe"]), null);
  assert.equal(onLinux("/srv/claude", ["/srv/claude"]), "/srv/claude");
  assert.equal(onLinux("a\\b", ["/usr/bin/a\\b"]), "/usr/bin/a\\b");
});

test("findCommand searches this machine's real files", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "find-command-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, process.platform === "win32" ? "mb-tool.cmd" : "mb-tool");
  writeFileSync(file, "");
  const env = { PATH: dir, PATHEXT: ".cmd" };
  assert.equal(findCommand("mb-tool", env), file);
  assert.equal(findCommand(file.replaceAll(path.sep, "/"), env), file);
  assert.equal(findCommand("mb-missing", env), null);
});

test("a CLI backend with no command is checked for its adapter's own CLI", () => {
  const check = (adapter: string) =>
    checkBackend(makeBackend({ id: "x", adapter }), {}, () => false);
  assert.equal(check("claude-cli").reason, "claude CLI not found");
  assert.equal(check("codex").reason, "codex CLI not found");
  assert.equal(check("an-app's-own").available, true);
});

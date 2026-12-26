import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as crossSpawn } from "cross-spawn";
import { findCommand } from "./availability.ts";

/**
 * A person's own Claude plan (Pro or Max), signed in to Claude Code in a folder of their own.
 *
 * Anthropic lets a platform host the unmodified Claude Code binary for people who sign in to it
 * with their own Claude plan, but no app may collect, store or relay Claude.ai credentials
 * itself: the sign-in must finish in Anthropic's own flow
 * (https://code.claude.com/docs/en/legal-and-compliance). So this never reads or writes a
 * credential. It runs `claude auth login` in a pseudo-terminal with CLAUDE_CONFIG_DIR set to the
 * person's folder, shows what Claude Code prints (its sign-in link and prompt), and types what
 * the person types back into it, as any hosted terminal would. Claude Code keeps the sign-in in
 * that folder (or, on macOS, the Keychain entry it names after the folder); the person's runs
 * then point CLAUDE_CONFIG_DIR at it.
 *
 * The pseudo-terminal comes from node-pty, an optional peer dependency: install it in the app
 * that uses this. On Windows node-pty runs through ConPTY (Windows 10 1809 or later) and needs
 * Claude Code's native claude.exe, since it can't start the npm package's claude.cmd shim.
 */

/** Written in the folder once `claude auth status` says it is signed in. Holds nothing. */
export const SIGNED_IN_MARKER = ".model-backends-signed-in";
const OUTPUT_LIMIT = 64_000;
const LINES_SHOWN = 60;
/** A sign-in left open this long is ended. */
const SESSION_MS = 15 * 60_000;
const STATUS_TIMEOUT_MS = 30_000;
/** Wide, so Claude Code prints its long sign-in link on one line. */
const COLUMNS = 1000;
const ROWS = 50;

/**
 * Only what Claude Code needs to run: none of the host's sign-ins, keys or secrets. Windows
 * names are listed too, and every name compares case-insensitively, as Windows does.
 */
const ENV_ALLOW = new Set(
  [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TZ",
    "LANG",
    "LANGUAGE",
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "USERPROFILE",
    "USERNAME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
  ].map((name) => name.toUpperCase()),
);

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI = new RegExp(
  [
    `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, // OSC: titles, links
    `${ESC}\\[[0-?]*[ -/]*[@-~]`, // CSI: colours, cursor moves, clears
    `${ESC}[@-Z\\\\-_]`, // other two-character escapes
    // Other control characters, but tab and newline.
    `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  ].join("|"),
  "g",
);

type Env = Record<string, string | undefined>;

/**
 * What a person would read from the terminal's output: escape codes dropped, and each line once,
 * in the order it first appeared, since a terminal UI redraws its lines many times.
 */
export function screenLines(raw: string): string[] {
  const text = raw.replace(/\r\n?/g, "\n").replace(ANSI, "");
  const seen = new Set<string>();
  for (const line of text.split("\n")) {
    const trimmed = line.trimEnd();
    if (trimmed.trim()) seen.add(trimmed);
  }
  return [...seen].slice(-LINES_SHOWN);
}

/** The environment Claude Code's sign-in, status and sign-out run with, for one folder. */
export function claudeLoginEnv(folder: string, base: Env = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    const upper = key.toUpperCase();
    if (value !== undefined && (ENV_ALLOW.has(upper) || upper.startsWith("LC_"))) {
      env[key] = value;
    }
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: folder,
    TERM: "xterm-256color",
    COLUMNS: String(COLUMNS),
    DISABLE_AUTOUPDATER: "1",
  };
}

/** The part of node-pty's IPty this uses, so tests can pass a fake. */
export interface PtyProcess {
  onData(listener: (data: string) => void): unknown;
  onExit(listener: (event: { exitCode: number }) => void): unknown;
  write(data: string): void;
  kill(): void;
}

export type SpawnPty = (
  file: string,
  args: string[],
  options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
) => PtyProcess;

/** Runs a command to its end: Claude Code's `auth status` and `auth logout`. */
export type RunCommand = (
  file: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
) => Promise<{ code: number | null; stdout: string }>;

export interface ClaudeLoginSnapshot {
  state: "idle" | "running" | "signed-in" | "failed";
  /** What the terminal shows, escape codes dropped. */
  lines: string[];
  error: string;
  /** Signed in, as connected() says, but false while a sign-in is open. */
  connected: boolean;
}

export interface ClaudeLoginOptions {
  /** The person's own folder, used as CLAUDE_CONFIG_DIR. Never share one between people. */
  folder: string;
  /** The claude command. Defaults to claude on PATH. */
  command?: string;
  /** The environment the allowlist is taken from. Defaults to process.env. */
  env?: Env;
  /** Defaults to node-pty's spawn, loaded when a sign-in starts. */
  spawnPty?: SpawnPty;
  run?: RunCommand;
}

const runCommand: RunCommand = (file, args, options) =>
  new Promise((resolve) => {
    const child = crossSpawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    let stdout = "";
    const timer = setTimeout(() => child.kill(), options.timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 64_000) stdout += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout });
    });
  });

const NO_NODE_PTY = "Signing in to Claude here needs node-pty: npm install node-pty";

/** node-pty's spawn-helper binaries that exist here: its own build, then the prebuild. */
function spawnHelpers(packageDir: string, platform: NodeJS.Platform, arch: string): string[] {
  if (platform === "win32") return [];
  return [
    path.join(packageDir, "build", "Release", "spawn-helper"),
    path.join(packageDir, "prebuilds", `${platform}-${arch}`, "spawn-helper"),
  ].filter((file) => existsSync(file));
}

/**
 * node-pty's macOS and Linux prebuilds start the terminal through a spawn-helper binary, which
 * some releases ship without its execute bit (and npm may block the install script that would
 * fix it). Says how to fix that rather than failing with posix_spawnp's bare error.
 */
export function spawnHelperProblem(
  packageDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const helpers = spawnHelpers(packageDir, platform, arch);
  if (!helpers.length) return "";
  if (helpers.some((file) => isExecutable(file))) return "";
  return `node-pty's spawn-helper isn't executable: run chmod +x "${helpers.at(-1)}"`;
}

/**
 * Gives node-pty's spawn-helper the execute bit it should have shipped with: node-pty 1.1.0's
 * npm tarball has it as 644 (microsoft/node-pty#850, fixed from 1.2.0-beta.4 by #858), and no
 * install script of node-pty's sets it. Execute goes to whoever may read the file, as chmod +x
 * would. Returns the problem left, or "", so a folder this process can't change still gets the
 * chmod to run.
 */
export function repairSpawnHelper(
  packageDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  chmod: (file: string, mode: number) => void = chmodSync,
): string {
  if (!spawnHelperProblem(packageDir, platform, arch)) return "";
  for (const file of spawnHelpers(packageDir, platform, arch)) {
    try {
      const mode = statSync(file).mode & 0o7777;
      chmod(file, mode | ((mode & 0o444) >> 2));
    } catch {
      // Not this process's to change, or read-only: the problem says what to run.
    }
  }
  return spawnHelperProblem(packageDir, platform, arch);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** node-pty, if the app installed it. Imported by name so this package doesn't require it. */
async function loadNodePty(): Promise<{ spawn: SpawnPty } | { problem: string }> {
  const name = "node-pty";
  let pty: { spawn?: SpawnPty; default?: { spawn?: SpawnPty } };
  try {
    pty = (await import(name)) as typeof pty;
  } catch {
    return { problem: NO_NODE_PTY };
  }
  const spawn = pty.spawn ?? pty.default?.spawn;
  if (!spawn) return { problem: NO_NODE_PTY };
  let packageDir = "";
  try {
    packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.resolve(name))));
  } catch {
    // Resolved by import above; without a path there is nothing more to check.
  }
  const problem = packageDir ? repairSpawnHelper(packageDir) : "";
  return problem ? { problem } : { spawn };
}

/** " (ENOSPC)", or "": the person sees this, so not the message, which names the server's folders. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? ` (${code})` : "";
}

/** One person's Claude Code sign-in: their config folder, and the sign-in terminal while open. */
export class ClaudeLogin {
  readonly folder: string;
  private readonly base: Env;
  private readonly commandName: string | undefined;
  private readonly spawnPty: SpawnPty | undefined;
  private readonly run: RunCommand;
  private pty: PtyProcess | null = null;
  private output = "";
  private state: ClaudeLoginSnapshot["state"] = "idle";
  private error = "";
  private timer: NodeJS.Timeout | undefined;
  /** Counts cancel() and signOut(), so a start() still waiting to open its terminal sees one. */
  private stops = 0;
  /** Counts sign-ins opening, finishing and ending, so a status asked before one isn't kept. */
  private changes = 0;
  private signingOut: Promise<void> | null = null;

  constructor(options: ClaudeLoginOptions) {
    this.folder = path.resolve(options.folder);
    this.base = options.env ?? process.env;
    this.commandName = options.command;
    this.spawnPty = options.spawnPty;
    this.run = options.run ?? runCommand;
  }

  private command(): string | null {
    return this.commandName ?? findCommand("claude", this.base);
  }

  private env(): Record<string, string> {
    return claudeLoginEnv(this.folder, this.base);
  }

  /** Why this machine can't sign in to Claude here, or "". */
  async unavailable(): Promise<string> {
    if (!this.command()) return "Claude Code isn't installed here";
    if (this.spawnPty) return "";
    const pty = await loadNodePty();
    return "problem" in pty ? pty.problem : "";
  }

  /** Whether Claude Code said this folder is signed in, the last time it was asked. */
  connected(): boolean {
    return existsSync(path.join(this.folder, SIGNED_IN_MARKER));
  }

  /**
   * What a run on this sign-in gets: Claude Code's config folder. The host's own Claude
   * sign-ins would win over it, so a run removes them (forUser does).
   */
  login(): { CLAUDE_CONFIG_DIR: string } {
    return { CLAUDE_CONFIG_DIR: this.folder };
  }

  /**
   * Asks Claude Code whether this folder is signed in to a Claude plan (`loggedIn`), and keeps
   * the answer for connected(). No answer (a timeout, or Claude Code not starting) is false here
   * but leaves connected() as it was, as does one a sign-in or sign-out has since overtaken.
   */
  async status(): Promise<boolean> {
    const changes = this.changes;
    const signingOut = this.signingOut !== null;
    const loggedIn = await this.ask();
    if (loggedIn !== undefined && !signingOut && this.changes === changes) {
      try {
        this.mark(loggedIn);
      } catch {
        // The folder went away or can't be written: the answer still stands.
      }
    }
    return loggedIn === true;
  }

  /** What Claude Code says, or undefined when it gave no answer. */
  private async ask(): Promise<boolean | undefined> {
    const command = this.command();
    if (!command || !existsSync(this.folder)) return undefined;
    const { code, stdout } = await this.run(command, ["auth", "status", "--json"], {
      cwd: this.folder,
      env: this.env(),
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (code === null) return undefined; // timed out, or never started
    try {
      const data = JSON.parse(stdout) as { loggedIn?: unknown } | null;
      return typeof data?.loggedIn === "boolean" ? data.loggedIn : undefined;
    } catch {
      return undefined;
    }
  }

  private mark(loggedIn: boolean): void {
    const marker = path.join(this.folder, SIGNED_IN_MARKER);
    if (loggedIn) writeFileSync(marker, "");
    else rmSync(marker, { force: true });
  }

  /**
   * Runs `claude auth login --claudeai` in a fresh terminal, ending one already open. Waits for a
   * sign-out under way, which deletes the folder. If cancel() or signOut() is called before the
   * terminal opens, none does, and the snapshot returned is not "running".
   */
  async start(): Promise<ClaudeLoginSnapshot> {
    const stops = this.stops;
    const command = this.command();
    if (!command) throw new Error("Claude Code isn't installed here");
    let spawnPty = this.spawnPty;
    if (!spawnPty) {
      const loaded = await loadNodePty();
      if ("problem" in loaded) throw new Error(loaded.problem);
      spawnPty = loaded.spawn;
    }
    if (this.signingOut) {
      // Whoever signed out hears why it failed; this sign-in goes ahead either way.
      await this.signingOut.catch(() => {});
    }
    if (this.stops !== stops) return this.snapshot();
    this.endTerminal();
    mkdirSync(this.folder, { recursive: true });

    // The marker stays until this sign-in's result is known: until then the old one still holds.
    const pty = spawnPty(command, ["auth", "login", "--claudeai"], {
      name: "xterm-256color",
      cols: COLUMNS,
      rows: ROWS,
      cwd: this.folder,
      env: this.env(),
    });
    this.pty = pty;
    this.changes += 1;
    this.output = "";
    this.state = "running";
    this.error = "";
    pty.onData((data) => {
      if (this.pty === pty) this.output = (this.output + data).slice(-OUTPUT_LIMIT);
    });
    pty.onExit(({ exitCode }) => void this.finished(pty, exitCode));
    this.timer = setTimeout(() => pty.kill(), SESSION_MS);
    this.timer.unref();
    return this.snapshot();
  }

  private async finished(pty: PtyProcess, exitCode: number): Promise<void> {
    if (this.pty !== pty) return; // cancelled, or another sign-in started
    clearTimeout(this.timer);
    let signedIn: boolean;
    let error = "Claude Code didn't finish signing in: try again";
    try {
      // After a failure, only an earlier sign-in is worth asking about.
      const loggedIn = exitCode === 0 || this.connected() ? await this.ask() : undefined;
      if (this.pty !== pty) return;
      if (loggedIn !== undefined) this.mark(loggedIn);
      signedIn = exitCode === 0 && loggedIn === true;
    } catch (cause) {
      // The folder went away, or the disk is full. Nothing awaits this, so it must not reject.
      signedIn = false;
      error = `Couldn't check or save the Claude sign-in${errorCode(cause)}: try again`;
    }
    if (this.pty !== pty) return;
    this.pty = null;
    this.changes += 1;
    this.state = signedIn ? "signed-in" : "failed";
    this.error = signedIn ? "" : error;
  }

  /** Types a line, such as the code Claude's sign-in page shows, into the terminal. */
  send(text: string): ClaudeLoginSnapshot {
    if (this.state !== "running" || !this.pty) {
      throw new Error("No Claude sign-in is open: start one");
    }
    this.pty.write(`${text.replace(/[\r\n]+/g, "")}\r`);
    return this.snapshot();
  }

  snapshot(): ClaudeLoginSnapshot {
    return {
      state: this.state,
      lines: screenLines(this.output),
      error: this.error,
      // An earlier sign-in must not make an open one look finished.
      connected: this.state !== "running" && this.connected(),
    };
  }

  /** Ends a sign-in that is open, or about to open. */
  cancel(): void {
    this.stops += 1;
    this.endTerminal();
  }

  private endTerminal(): void {
    this.changes += 1;
    const pty = this.pty;
    this.pty = null;
    clearTimeout(this.timer);
    if (this.state === "running") this.state = "idle";
    if (pty) {
      try {
        pty.kill();
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Signs Claude Code out of this folder with `claude auth logout`, then deletes the folder.
   * Called again before it is done, it gives the same promise.
   */
  signOut(): Promise<void> {
    this.cancel();
    this.signingOut ??= this.logOut().finally(() => {
      this.signingOut = null;
    });
    return this.signingOut;
  }

  private async logOut(): Promise<void> {
    try {
      const command = this.command();
      if (command && existsSync(this.folder)) {
        await this.run(command, ["auth", "logout"], {
          cwd: this.folder,
          env: this.env(),
          timeoutMs: STATUS_TIMEOUT_MS,
        });
      }
    } finally {
      // On Windows and Linux the credential is in the folder, so it goes whatever logout did.
      this.state = "idle";
      this.output = "";
      rmSync(this.folder, { recursive: true, force: true });
    }
  }
}

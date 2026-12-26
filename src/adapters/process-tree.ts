import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread } from "node:worker_threads";

/**
 * Stops a CLI together with the commands it started.
 *
 * Windows ends a tree with taskkill. Elsewhere each CLI leads a process group of its own, so one
 * signal reaches everything in it. That also takes it out of the terminal's group, where Ctrl+C
 * would have reached it, so the app passes those signals on (see forward).
 *
 * A worker thread can't listen for signals, so a CLI started from one stays in the app's group.
 */
const OWN_GROUP = process.platform !== "win32" && isMainThread;

/** The spawn options a CLI needs for its tree to be stopped. */
export const TREE_OPTIONS = { detached: OWN_GROUP, windowsHide: true };

/** How long a CLI gets to end by itself after SIGTERM. */
const GRACE_MS = 5_000;
const POLL_MS = 100;
/** How often to check whether a group whose CLI has ended is still there. */
const LEFTOVER_POLL_MS = 1_000;
/** How long output still in the pipes gets to arrive once everything has ended. */
const DRAIN_MS = 500;
const PS_TIMEOUT_MS = 2_000;

/** What a terminal sends its foreground group, and what a service manager sends an app. */
const SIGNALS = ["SIGINT", "SIGQUIT", "SIGHUP", "SIGTERM"] as const;

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  /** When it started, which tells it from a later process given the same pid. */
  startedAt: number;
}

export interface ProcessTree {
  /** Asks everything in the tree to end, then after a grace period makes it. */
  stop(): void;
  /**
   * Settles once a stopped tree has had its time, when nothing more will come from it. A process
   * that got away may still hold its output open.
   */
  stopped: Promise<void>;
}

/** Every process on the system, or none where `ps` is missing or doesn't know these columns. */
function listProcesses(): Promise<ProcessRow[]> {
  const columns = ["pid", "ppid", "pgid", "lstart"].flatMap((name) => ["-o", `${name}=`]);
  const env = { PATH: `${process.env.PATH ?? ""}:/bin:/usr/bin`, LC_ALL: "C" };
  const options = { env, timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
  return new Promise((resolve) => {
    execFile("ps", ["-A", ...columns], options, (error, stdout) => {
      if (error) return resolve([]);
      const rows = stdout.split("\n").flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
        if (!match) return [];
        const [pid, parent, group] = match.slice(1, 4).map(Number) as [number, number, number];
        return [{ pid, parent, group, startedAt: Date.parse(match[4] as string) }];
      });
      resolve(rows);
    });
  });
}

/** The processes started by `roots`, by those they started, and so on. */
function descendants(rows: ProcessRow[], roots: number[]): ProcessRow[] {
  const found = new Map<number, ProcessRow>();
  const queue = [...roots];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    for (const row of rows) {
      if (row.parent !== pid || found.has(row.pid)) continue;
      found.set(row.pid, row);
      queue.push(row.pid);
    }
  }
  return [...found.values()];
}

/** Sends a signal, or with 0 only checks. False when there is nothing there to signal. */
function send(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
}

/** The groups that may still hold a process, which are the ones signals are passed on to. */
const groups = new Set<PosixTree>();

class PosixTree implements ProcessTree {
  readonly stopped: Promise<void>;
  private settle: () => void = () => {};
  private readonly child: ChildProcess;
  private readonly pid: number;
  /** Set for good once the group is empty, since its id may then be given to another. */
  private groupGone = !OWN_GROUP;
  private stopping = false;
  private asked = false;
  /** Processes the CLI started that moved to another group, as Codex's commands do. */
  private outside: ProcessRow[] = [];

  constructor(child: ChildProcess, pid: number) {
    this.child = child;
    this.pid = pid;
    this.stopped = new Promise((resolve) => {
      this.settle = resolve;
    });
    track(this);
    child.once("exit", () => this.watchLeftovers());
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    void this.end();
  }

  /** The CLI itself, whose pid stays its own until Node has seen it exit. */
  get running(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  signal(signal: NodeJS.Signals): void {
    if (this.groupAlive()) send(-this.pid, signal);
    else if (this.running) this.child.kill(signal);
  }

  /** For an app that is exiting, which leaves no time to wait. */
  signalAtExit(): void {
    if (!this.running && !this.stopping) return;
    this.signal(this.asked ? "SIGKILL" : "SIGTERM");
    for (const { pid } of this.outside) send(pid, "SIGKILL");
  }

  private groupAlive(): boolean {
    if (this.groupGone) return false;
    try {
      process.kill(-this.pid, 0);
    } catch (error) {
      // Also so when a spawn function ignored `detached`, leaving the CLI in the app's group.
      // Any other error means there is a group, but not one this user may signal.
      this.groupGone = (error as NodeJS.ErrnoException).code === "ESRCH";
    }
    return !this.groupGone;
  }

  /** Notices soon after a group empties, long before its id could come round again. */
  private watchLeftovers(): void {
    if (!this.groupAlive() && !this.outside.length) {
      untrack(this);
      return;
    }
    setTimeout(() => this.watchLeftovers(), LEFTOVER_POLL_MS).unref();
  }

  private async end(): Promise<void> {
    // Read before anything ends, since a process whose parent has gone can't be traced to it.
    const rows = await listProcesses();
    if (this.running) {
      this.outside = descendants(rows, [this.pid]).filter(
        (row) => this.groupGone || row.group !== this.pid,
      );
    } else if (this.groupAlive()) {
      const members = rows.filter((row) => row.group === this.pid).map((row) => row.pid);
      this.outside = descendants(rows, members).filter((row) => row.group !== this.pid);
    }
    this.signal("SIGTERM");
    this.asked = true;
    for (const { pid } of this.outside) send(pid, "SIGTERM");

    const deadline = Date.now() + GRACE_MS;
    while (this.anyAlive() && Date.now() < deadline)
      await sleep(POLL_MS, undefined, { ref: false });
    if (this.anyAlive()) {
      this.signal("SIGKILL");
      if (this.outside.length) await this.killOutside();
    }
    this.outside = [];
    await sleep(DRAIN_MS, undefined, { ref: false });
    this.settle();
  }

  private anyAlive(): boolean {
    // Both are checked every time, so an emptied group is noticed at once.
    const group = this.groupAlive();
    this.outside = this.outside.filter(({ pid }) => send(pid, 0));
    return group || this.running || this.outside.length > 0;
  }

  private async killOutside(): Promise<void> {
    const rows = await listProcesses();
    const same = this.outside.flatMap((known) =>
      rows.filter(
        // Some systems work the start time out afresh each time, so it can be a second off.
        (row) => row.pid === known.pid && Math.abs(row.startedAt - known.startedAt) <= 2_000,
      ),
    );
    const started = descendants(
      rows,
      same.map((row) => row.pid),
    );
    for (const { pid } of [...same, ...started]) send(pid, "SIGKILL");
  }
}

function track(tree: PosixTree): void {
  if (!OWN_GROUP) return;
  if (!groups.size) {
    listen();
    process.on("exit", signalAllAtExit);
  }
  groups.add(tree);
}

function untrack(tree: PosixTree): void {
  if (!groups.delete(tree) || groups.size) return;
  for (const signal of SIGNALS) process.removeListener(signal, forward);
  process.removeListener("exit", signalAllAtExit);
}

function signalAllAtExit(): void {
  for (const tree of groups) tree.signalAtExit();
}

/** Listens first, so that a `once` listener of the app's can still be counted. */
function listen(): void {
  for (const signal of SIGNALS) {
    if (!process.listeners(signal).includes(forward)) process.prependListener(signal, forward);
  }
}

/**
 * Passes on a signal the CLIs would have had from the terminal, then lets the app do what it would
 * have done without this listener: run its own, or end.
 */
function forward(signal: NodeJS.Signals): void {
  // Gone while the app's listeners run, since some count them to decide whether to end the app.
  process.removeListener(signal, forward);
  const handled = process.listenerCount(signal) > 0;
  // SIGTERM goes to the app alone, so one that handles it may be letting its runs finish.
  if (!handled || signal !== "SIGTERM") for (const tree of groups) tree.signal(signal);
  if (!handled) {
    process.kill(process.pid, signal);
    return;
  }
  setImmediate(() => {
    if (groups.size) listen();
  }).unref();
}

function windowsTree(child: ChildProcess): ProcessTree {
  let settle: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (settle = resolve));
  const drain = () => void setTimeout(settle, DRAIN_MS).unref();
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Once the CLI has ended nothing leads to what it started, and its pid may be another's.
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      drain();
      return;
    }
    const end = () => {
      child.kill();
      drain();
    };
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    })
      .on("error", end)
      .on("exit", end);
  };
  return { stop, stopped };
}

/** Follows a CLI just started with TREE_OPTIONS, so it can be stopped with all it started. */
export function processTree(child: ChildProcess): ProcessTree {
  if (process.platform === "win32") return windowsTree(child);
  // A CLI that couldn't be started has no pid, and nothing to stop.
  if (!child.pid) return { stop: () => {}, stopped: new Promise(() => {}) };
  return new PosixTree(child, child.pid);
}

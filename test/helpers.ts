import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { SpawnFn } from "../src/adapters/cli.ts";
import type { Account, Backend, GenerateInput, OutputEvent } from "../src/types.ts";

export function makeBackend(overrides: Partial<Backend> & { id: string }): Backend {
  return {
    label: overrides.id,
    account: "main",
    adapter: "openai",
    model: "test-model",
    efforts: [],
    price: { input: 0, output: 0 },
    requiresEnv: [],
    env: {},
    ...overrides,
  };
}

export function makeAccount(id: string, overrides: Partial<Account> = {}): Account {
  return { id, label: id, kind: "subscription", limits: [], limitScope: "account", ...overrides };
}

/** A stand-in for Codex that has no newer flags, so that `spawnFn` only sees its runs. */
export function olderCodex(spawnFn: SpawnFn): SpawnFn {
  return (command, args, options) =>
    args.includes("--help")
      ? (spawn(process.execPath, ["-e", ""], options) as ReturnType<SpawnFn>)
      : spawnFn(command, args, options);
}

export type Script = (input: GenerateInput) => AsyncIterable<OutputEvent>;

export function replies(text: string): Script {
  return async function* () {
    yield { type: "text", text };
  };
}

export function fails(error: Error): Script {
  // eslint-disable-next-line require-yield
  return async function* () {
    throw error;
  };
}

const antFolders: string[] = [];

/**
 * Makes a config folder laid out the way `ant auth login` leaves it, for ANTHROPIC_CONFIG_DIR.
 * `loggedOut` profiles keep their config but lose their tokens.
 */
export function antFolder(
  profiles: string[] = ["default"],
  options: { active?: string; loggedOut?: string[]; token?: string } = {},
): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "model-backends-ant-"));
  antFolders.push(dir);
  mkdirSync(path.join(dir, "configs"));
  mkdirSync(path.join(dir, "credentials"));
  for (const profile of profiles) {
    const config = { version: "1.0", authentication: { type: "user_oauth", client_id: "test" } };
    writeFileSync(path.join(dir, "configs", `${profile}.json`), JSON.stringify(config));
    if (options.loggedOut?.includes(profile)) continue;
    const credentials = {
      version: "1.0",
      type: "oauth_token",
      access_token: options.token ?? "sign-in-token",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    writeFileSync(path.join(dir, "credentials", `${profile}.json`), JSON.stringify(credentials), {
      mode: 0o600,
    });
  }
  if (options.active) writeFileSync(path.join(dir, "active_config"), `${options.active}\n`);
  return dir;
}

export function removeAntFolders(): void {
  for (const dir of antFolders.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * Gives one test a temp folder of its own. The test files run in processes of their own that share
 * the usual one, so another's CLI run would delete the old image files a test puts there.
 */
export function ownTempFolder(t: TestContext): string {
  const folder = mkdtempSync(path.join(os.tmpdir(), "model-backends-test-"));
  const names = ["TMPDIR", "TEMP", "TMP"];
  const saved = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = folder;
  t.after(() => {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
    rmSync(folder, { recursive: true, force: true });
  });
  return folder;
}

export interface FakeRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

export type FakeReply = { status?: number; json?: unknown } | Error;

/** A fetch that answers from a script and records every request, so no test reaches a provider. */
export function fakeFetch(reply: (request: FakeRequest, index: number) => FakeReply) {
  const requests: FakeRequest[] = [];
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: FakeRequest = {
      url: String(input),
      method: init.method ?? "GET",
      headers,
      body: typeof init.body === "string" ? init.body : init.body ? String(init.body) : "",
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.json ?? {}), {
      status: answer.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fetchFn, requests };
}

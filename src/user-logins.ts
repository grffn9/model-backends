import { COPILOT_TOKEN_ENV } from "./github-device.ts";
import type { Account, Backend, Connections, LiveUsageConfig } from "./types.ts";

/**
 * Running one person on the AI they connected, in an app several people share: their own API
 * keys, their Claude plan's Claude Code folder, their Copilot plan's GitHub token, and none of
 * the host's.
 */
export interface UserAi {
  /**
   * The person's API keys, by the variable backends name in apiKeyEnv, such as
   * { OPENROUTER_API_KEY: "sk-or-…" } (each catalog provider's `env`).
   */
  keys?: Record<string, string>;
  /** The CLAUDE_CONFIG_DIR folder their Claude plan is signed in to (ClaudeLogin.folder). */
  claudeConfigDir?: string;
  /** Their GitHub token for the copilot CLI, from the device flow or pasted. */
  copilotToken?: string;
  /**
   * The person agreed to have their Copilot plan's usage read with copilotToken. Off unless this
   * is true. Ask them first: running copilot for them doesn't cover it.
   */
  copilotUsage?: boolean;
}

/** The host's Claude sign-ins, which would win over a person's CLAUDE_CONFIG_DIR. */
export const HOST_CLAUDE_SIGN_INS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
] as const;

/**
 * What a backend's own variables may hold that would run Claude Code on the host's credentials or
 * on another provider (Bedrock, Vertex, Foundry and the like) instead of the person's plan. A
 * switch this package doesn't know counts as one; the two excepted only choose tools.
 */
const HOST_CLAUDE =
  /^(ANTHROPIC_|AWS_BEARER_TOKEN_BEDROCK$|CLAUDE_CODE_(USE_(?!POWERSHELL_TOOL$|NATIVE_FILE_SEARCH$)|SKIP_\w+_AUTH$|OAUTH_|API_|\w+_TOKEN$))/i;
/** The same for copilot: a model provider of the host's in place of GitHub's. */
const HOST_COPILOT = /^COPILOT_PROVIDERS?_/i;

const BEDROCK_TOKEN = "AWS_BEARER_TOKEN_BEDROCK";

/**
 * The Bedrock token's name, also as this process has it: Windows names have no fixed case. The
 * host's own Claude Code may run on it, so withoutSecrets leaves it, and a login takes it out.
 */
function bedrockTokenNames(): string[] {
  const names = Object.keys(process.env).filter((name) => name.toUpperCase() === BEDROCK_TOKEN);
  return [BEDROCK_TOKEN, ...names];
}

/** What a Claude Code run on a person's plan gets: their folder, and no host sign-in. */
export function claudeCliLogin(configDir: string): Record<string, string> {
  return {
    ...Object.fromEntries(
      [...HOST_CLAUDE_SIGN_INS, ...bedrockTokenNames()].map((name) => [name, ""]),
    ),
    CLAUDE_CONFIG_DIR: configDir,
  };
}

/**
 * What a copilot run on a person's plan gets: their token as COPILOT_GITHUB_TOKEN, which the
 * CLI reads before GH_TOKEN and GITHUB_TOKEN, and those two removed.
 */
export function copilotCliLogin(token: string): Record<string, string> {
  return { GH_TOKEN: "", GITHUB_TOKEN: "", [COPILOT_TOKEN_ENV]: token };
}

/**
 * The variables that run Claude Code through OpenRouter's Anthropic-compatible endpoint on an
 * OpenRouter key. A claude-cli backend with `baseUrl: https://openrouter.ai/api` and
 * `apiKeyEnv: OPENROUTER_API_KEY` gets these from childEnv.
 */
export function openRouterClaudeEnv(key: string): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_API_KEY: "",
  };
}

const present = (value: string | undefined): value is string => Boolean(value?.trim());

function bind(backend: Backend, user: UserAi): Backend | null {
  const keys = user.keys ?? {};
  const key = backend.apiKeyEnv ? keys[backend.apiKeyEnv] : undefined;
  const withKey = (): Backend | null =>
    present(key)
      ? {
          ...backend,
          apiKey: key.trim(),
          requiresEnv: backend.requiresEnv.filter((name) => name !== backend.apiKeyEnv),
        }
      : null;
  let login: Record<string, string>;
  let hosts: RegExp;
  switch (backend.adapter) {
    case "claude-cli":
      // On an Anthropic-compatible host such as OpenRouter: the person's key for that host.
      if (backend.baseUrl) return withKey();
      if (!present(user.claudeConfigDir)) return null;
      login = claudeCliLogin(user.claudeConfigDir);
      hosts = HOST_CLAUDE;
      break;
    case "copilot":
      if (!present(user.copilotToken)) return null;
      login = copilotCliLogin(user.copilotToken.trim());
      hosts = HOST_COPILOT;
      break;
    case "codex":
    case "agy":
      // OpenAI and Google don't let other apps run people on their plan sign-ins.
      return null;
    default:
      return backend.apiKeyEnv ? withKey() : null;
  }
  const inLogin = new Set(Object.keys(login).map((name) => name.toUpperCase()));
  return {
    ...backend,
    login,
    // The person's login stands in for the host's sign-in folders the backend required.
    requiresEnv: [],
    env: Object.fromEntries(
      Object.entries(backend.env).filter(
        ([name]) => !inLogin.has(name.toUpperCase()) && !hosts.test(name),
      ),
    ),
  };
}

/** Copilot usage read as this person, or undefined without their consent or their token. */
function ownUsage(shared: LiveUsageConfig | undefined, user: UserAi): LiveUsageConfig | undefined {
  if (shared?.source !== "copilot" || user.copilotUsage !== true) return undefined;
  if (!present(user.copilotToken)) return undefined;
  const own: LiveUsageConfig = { source: "copilot", person: true };
  // Apps print accounts and send them to pages, so the token doesn't travel with a copy.
  Object.defineProperty(own, "token", { value: user.copilotToken.trim(), enumerable: false });
  return own;
}

/**
 * The connections one person runs on: only the backends their own keys and logins open, each
 * bound to them, so nothing falls back to the host's keys, CLI sign-ins or `ant auth login`.
 * Codex and Antigravity backends are left out, since their plans can't be shared this way.
 * Accounts lose liveUsage, whose readers would show the host's numbers (or read the person's
 * Claude credential, which Anthropic's terms rule out). Copilot's stays when the person agreed
 * (`copilotUsage: true`), read with their token alone: pass the account to LiveUsage.get, since
 * its id is the host's too. Caps you set under limits still apply, counted per ledger.
 */
export function forUser(connections: Connections, user: UserAi): Connections {
  const backends = connections.backends
    .map((backend) => bind(backend, user))
    .filter((backend): backend is Backend => backend !== null);
  const used = new Set(backends.map((backend) => backend.account));
  const accounts = new Map<string, Account>();
  for (const [id, account] of connections.accounts) {
    if (!used.has(id)) continue;
    const own: Account = { ...account };
    delete own.liveUsage;
    const usage = ownUsage(account.liveUsage, user);
    if (usage) own.liveUsage = usage;
    accounts.set(id, own);
  }
  return { accounts, backends };
}

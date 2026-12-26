type Env = Record<string, string | undefined>;

/**
 * Variables no child process started from here should see: API keys, and anything that would
 * switch a CLI from its subscription sign-in to API billing or another account.
 * CODEX_ACCESS_TOKEN would replace the sign-in in CODEX_HOME, which live usage reads.
 * An OAuth app's client secret, such as GITHUB_APP_CLIENT_SECRET for the Copilot sign-in, and
 * any refresh token, such as COPILOT_GITHUB_REFRESH_TOKEN, too.
 * Add a new provider's key or token here so every child loses it at once.
 */
const SECRETS =
  /(_API_KEY$|^ANTHROPIC_|^CLAUDECODE$|^CLAUDE_CODE_|^CLAUDE_CONFIG_DIR$|^CODEX_ACCESS_TOKEN$|_CLIENT_SECRET$|_REFRESH_TOKEN$)/i;
/**
 * GitHub tokens, and the model provider Copilot runs on in place of GitHub's. Only the Copilot CLI
 * needs them, and only on the host's own sign-in: a person's run must not move to that provider.
 */
const COPILOT_HOST = /^(GH_TOKEN$|GITHUB_TOKEN$|COPILOT_GITHUB_TOKEN$|COPILOT_PROVIDERS?_)/i;

export interface WithoutSecretsOptions {
  /**
   * Keep GH_TOKEN, GITHUB_TOKEN, COPILOT_GITHUB_TOKEN and Copilot's own provider settings, for a
   * child that signs in to GitHub as the host.
   */
  keepGithubTokens?: boolean;
}

/** A copy of the environment for a child process, without secrets or unset variables. */
export function withoutSecrets(
  env: Env,
  options: WithoutSecretsOptions = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || SECRETS.test(key)) continue;
    if (!options.keepGithubTokens && COPILOT_HOST.test(key)) continue;
    result[key] = value;
  }
  return result;
}

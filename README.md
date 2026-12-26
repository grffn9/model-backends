# model-backends

[![CI](https://github.com/grffn9/model-backends/actions/workflows/ci.yml/badge.svg)](https://github.com/grffn9/model-backends/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

One streaming interface over every AI token source you have: subscription CLIs (GitHub Copilot, Claude Code, Codex, Antigravity), API keys (Claude, Gemini) and any OpenAI-compatible host (DeepSeek, OpenRouter, Groq, xAI, Mistral and others). It also reads each subscription's real usage, enforces the caps you set, and falls back to the next backend when one hits a limit.

Extracted from [model-switchboard](https://github.com/grffn9/model-switchboard). Start a new app from [agent-app-template](https://github.com/grffn9/agent-app-template), which already uses it.

## Install

```bash
npm install github:grffn9/model-backends#v0.20.0
```

### Stay up to date

Pin a release tag, as above. To hear about the next one, install the [Renovate](https://github.com/apps/renovate) GitHub app on your app's repository and copy [agent-app-template's `renovate.json`](https://github.com/grffn9/agent-app-template/blob/main/renovate.json). Each new `vX.Y.Z` tag here then opens a PR in your app that moves the pin, CI runs your checks on it, and Renovate merges it when they pass, unless it's a major version. That config tracks only model-backends and leaves your other dependencies alone. npm 12 refuses git dependencies by default, so Renovate needs `allow-git` to update your lockfile. The template passes it in `renovate.json`, and an app with `allow-git=root` in its own `.npmrc` needs nothing more.

A pin to a commit (`#<sha>`) instead of a tag makes Renovate follow `main` and open a PR each time it moves, which is for an app that needs a fix before it's released. An app that reads a model-backends checkout from disk, such as outfit-agent's `../model-backends`, has no pin to bump and gets changes when that checkout is pulled.

Installing from git runs `prepare`, which builds `dist/`. Node 24 or later is required.

## Use

Describe your accounts and backends in YAML. [`examples/connections.yaml`](examples/connections.yaml) has one backend for every adapter:

```yaml
accounts:
  copilot: { label: GitHub Copilot, kind: subscription, liveUsage: { source: copilot } }
  deepseek-api: { label: DeepSeek API, kind: api, limits: [{ window: month, usd: 5 }] }
backends:
  - { id: copilot-gpt-6-luna, account: copilot, adapter: copilot, model: gpt-6-luna }
  - id: deepseek-flash
    account: deepseek-api
    adapter: openai
    baseUrl: https://api.deepseek.com
    apiKeyEnv: DEEPSEEK_API_KEY
    model: deepseek-flash
    price: { input: 0.3, output: 1.2 }
```

A server on this computer needs no key: an `openai` backend whose `baseUrl` is a loopback address (`localhost`, `127.0.0.1` or `[::1]`) may leave out `apiKeyEnv`, such as `baseUrl: http://localhost:11434/v1` for Ollama or `http://localhost:1234/v1` for LM Studio. Its prompts are never redirected to another host.

Then run a prompt on the first backend that can take it:

```ts
import { defaultAdapters, loadConnections, runWithFallback, UsageLedger } from "model-backends";

const { accounts, backends } = loadConnections("config/connections.yaml");
const ledger = new UsageLedger("data/usage.db");

for await (const event of runWithFallback({
  backends,
  accounts,
  ledger,
  adapters: defaultAdapters(),
  input: { messages: [{ role: "user", content: "Explain SSE in one line" }], attachments: [] },
})) {
  if (event.type === "text") process.stdout.write(event.text);
  if (event.type === "fallback") console.error(`\n${event.from} failed: ${event.reason}`);
}
```

## What's in it

| Export                                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `parseConnections`, `loadConnections`                  | Read accounts and backends from YAML with `${VAR}` expansion. Fields it doesn't know are kept in `extras` for your app, such as routing scores.                                                                                                                                                                                                                                                                                                                                                                                            |
| `defaultAdapters`                                      | The seven adapters by name. Pass your own to add or replace one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `createCliAdapter`, `buildInvocation`                  | Drives the CLIs: tool-free in an empty sandbox folder by default, or agent mode with tools on when you pass `folder`. Add `unattended` for a run no one reads: Claude Code then uses its default output style, only the folder's `.mcp.json`, and a prompt cache shared across folders; Copilot drops its built-in MCP servers; Codex is asked for cached web search, though it turns that into live search where it's allowed, since agents run with full access.                                                                         |
| `forgetCliSession`                                     | Deletes a CLI session an agent run kept. Pass `session: {}` to keep one and `session: { id }` to carry it on, sending only the new prompt.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `anthropicAdapter`, `geminiAdapter`, `openaiAdapter`   | Streaming HTTP adapters. The Claude adapter falls back to the `ant auth login` sign-in when no key is set.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `runWithFallback`                                      | Tries backends in order. A limit pauses the account (or one model) until the provider's reset time. Aborting `input.signal` ends the run as `cancelled`; a run you stop reading is still recorded.                                                                                                                                                                                                                                                                                                                                         |
| `checkBackend`, `describeProviders`                    | Whether each backend is set up, and how to link each account (key URL, CLI install and sign-in).                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `LocalServers`, `isLocalBackend`                       | Whether the model servers on this computer (Ollama, LM Studio) answer. `refresh(backends)` asks them, and `reason` goes to `checkBackend` or `describeProviders` so a stopped one is unavailable.                                                                                                                                                                                                                                                                                                                                          |
| `LiveUsage`, `defaultReaders`                          | Reads real usage: Copilot credits, Claude 5-hour and weekly percentages, Codex windows and credits, and the plan each of those three reports (`get(id).plan`, as the provider names it: GitHub's `copilot_plan`, such as `individual`; the `subscriptionType` Claude Code stores with its sign-in, such as `max`, since Claude's usage reply names none; OpenAI's `plan_type`, such as `plus`), and the quota of each Antigravity model group (`agy usage`, agy 1.5.22 or later), read in the background because agy can be slow to start. |
| `ModelLists`, `defaultListers`                         | The models each account can use, from the provider: `agy models`, and the OpenAI-compatible, Gemini and Anthropic models endpoints. One instance can serve the host and many people (see [below](#connect-each-persons-own-ai)).                                                                                                                                                                                                                                                                                                           |
| `UsageLedger`                                          | SQLite (`node:sqlite`) record of calls, caps you set and cooldowns. A failed call of any kind counts toward caps, `requests` included, if it reported usage. It never stores prompt text.                                                                                                                                                                                                                                                                                                                                                  |
| `withoutSecrets`                                       | Strips API keys and OAuth client secrets from a child process environment, so a subscription CLI is never billed as API.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BackendError`                                         | Every failure has a `kind`: `rate_limit`, `auth`, `unavailable`, `timeout`, `bad_request`, `refused` or `cancelled`. Its message never holds the key in use: a provider that quotes it, as Google does for a suspended key, is shown saying `[key]`. So is a CLI that quotes an MCP server's variables, or a token on its command line. An agent's steps leave out the keys in use too, and secrets it typed into a command.                                                                                                               |
| `keysInUse`, `mcpSecrets`, `redactKeys`, `redactError` | For an adapter of your own: the keys a backend's calls carry, and a text or a `BackendError` with `[key]` in place of each. `errorFromStatus` cuts a reply to 300 characters, so pass it `redactKeys(text, keysInUse(backend))`, not the raw text: a key cut in half can't be found afterwards. `mcpSecrets(server)` gives what may be secret in an MCP server's variables and command line, for a text of your own that could quote them.                                                                                                 |

On macOS, `LiveUsage` reads Claude Code's sign-in from the login keychain with Apple's `security` command: the item `Claude Code-credentials` for the default folder, or `Claude Code-credentials-<hash>` for an account with its own `configDir`, where the hash is the first 8 hex digits of the SHA-256 of the folder as `CLAUDE_CONFIG_DIR` spelled it at sign-in. macOS may ask whether `security` may use that item. Until it is allowed, the account has no numbers and its error says why.

## Attachments

The Claude, Gemini and OpenAI-compatible adapters send attachments with the prompt. The OpenAI-compatible one takes images, whose types depend on the host, and `text/*` files, which it sends as text. Given anything else, such as a PDF, it fails as `unavailable` before it makes a request. Of the CLIs, only Codex takes any: PNG, JPEG, GIF and WebP images, each written to the sandbox folder for `codex exec --image` and deleted when the run ends. A CLI given anything else fails as `unavailable` before it starts. Either way, `runWithFallback` moves on to the next backend.

## Reply schemas

Pass `replySchema`, a JSON Schema, to have a chat's reply hold to it, so your parser can read it. The reply still arrives as text. Agent runs, Copilot, Antigravity and Gemini ignore it, so keep describing the format in the prompt.

| Backend           | How it gets the schema                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| Claude Code       | `--json-schema`. The reply is the result's `structured_output`, or its text when it has none.                   |
| Codex             | `--output-schema` with a temp file only you can read, removed when the run ends.                                |
| Anthropic API     | `output_config.format`.                                                                                         |
| OpenAI-compatible | `response_format` with `type: "json_schema"` and `strict: true`. Some hosts and models refuse it with an error. |

Each provider takes only part of JSON Schema. One schema fits them all when its top level is an object rather than a union, every property is in `required` (use `null` for one that may be missing), every object has `additionalProperties: false`, and it sets no lengths or ranges. A backend that can't take a schema fails with the provider's message, so `runWithFallback` goes on to the next one; leave `replySchema` out to ask the same one again.

## MCP servers

Pass `mcpServers` with `folder` to give an agent run stdio MCP servers besides the ones its CLI loads itself. Nothing is written to the folder or to the CLI's settings, a server's `env` values never go on a command line, and the secrets this package keeps from CLIs, or signs them in with, don't reach the servers. Chats never get any.

| CLI         | How it gets them                                                                                                                                                                                                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `--mcp-config` with a temp file only you can read, removed when the run ends. `unattended` keeps `--strict-mcp-config`, so it loads these and the folder's `.mcp.json`.                                                                                                                                                                                       |
| Copilot     | `--additional-mcp-config` with the same kind of file.                                                                                                                                                                                                                                                                                                         |
| Codex       | `-c mcp_servers.…` settings, with the variables in Codex's own environment and only their names in the settings. A server is left out when Codex's config already has one of that name, when a variable would change Codex itself (such as `OPENAI_…`, `NODE_…` or a proxy) or clashes with one already set, or when Windows can't pass its arguments safely. |
| Antigravity | Not supported: it reads servers only from its own settings and plugins. Add them with `agy mcp add`.                                                                                                                                                                                                                                                          |

In Claude Code and Copilot these win over a server of the same name set up there; in Codex its own one stays. Claude Code and Copilot also fill in `${NAME}` in a server's settings from their environment, and Copilot `$NAME` too.

## Settings for one run

Pass `cliSettings` with `folder` to give an agent run settings of its own, used over the CLI's for that run. Nothing is written to the folder or to the CLI's settings, and chats ignore it. `claude` takes what Claude Code's `settings.json` does, such as `hooks`, and goes to `--settings` as a temp file only you can read, removed when the run ends. If your app is killed first, a later CLI run deletes it once it is a few hours old. `codex` takes numbers and switches by their `config.toml` key, such as `{ tool_output_token_limit: 4000 }`, and goes to `-c`. Copilot and Antigravity get none.

## Codex versions

Codex 0.180.0 added `--effort`, `--service-tier` and `--web-search` to `codex exec`, and calls the `-c` settings they replace deprecated. Before the first run of each Codex command, `codex exec --help` is run once, for at most 5 seconds, and each flag is used only if it's listed there. Older CLIs, such as 0.172.0, still work: they get the same settings with `-c`, as does one whose help can't be read. The answer is kept until your app restarts, so restart it after you go back to an older Codex.

Three things stay on `-c` in every version: the speed of a resumed run, since `exec resume` refuses `--service-tier`; a setting you also pass in `cliSettings.codex`, so that yours still wins; and the switches that keep a chat's tools off.

## Stopping a CLI

A cancel or timeout stops the CLI and the commands it started. Windows ends them at once, except one whose CLI has already exited, which is left running; the run ends without waiting for it. On macOS and Linux they get SIGTERM, then SIGKILL after 5 seconds. A command that moved to a process group of its own is found with `ps`, so where that is missing (some slim containers) or its parent has already gone, it may be missed.

Each CLI there leads its own process group, so while one is running the library listens for SIGINT, SIGQUIT, SIGHUP and SIGTERM and passes them on, since a terminal's Ctrl+C no longer reaches it directly. Your app still ends, or runs its own handlers, as it would have. If it handles SIGTERM, its CLIs are left running until it cancels them or exits. A spawn function of your own needs to pass on the options it is given, `detached` included.

## Token usage

Every adapter yields a `usage` event with the tokens its provider reported: `inputTokens` (cache reads and writes included) and `outputTokens` (reasoning included), plus `cachedInputTokens`, `cacheWriteTokens`, `reasoningTokens`, `costUsd` and Copilot AI `credits` where the provider gives them. A call with no `usage` event reported nothing, so any count for it is a guess.

An OpenAI-compatible host's cache counts come from `prompt_tokens_details` (`cached_tokens` and `cache_write_tokens`), which are part of its `prompt_tokens`. The Claude API's are `cache_read_input_tokens` and `cache_creation_input_tokens`, which its `input_tokens` leaves out, so the adapter adds them to `inputTokens`. When a Claude model declines and another answers in the same call, the usage adds up every attempt that is billed. The Gemini API's cached count is `cachedContentTokenCount`, part of its `promptTokenCount`; it reports no cache writes.

`reasoningTokens` is always part of `outputTokens`, so it is never priced or capped twice. An OpenAI-compatible host's comes from `completion_tokens_details.reasoning_tokens`, normally part of its `completion_tokens`. Where the host's own `total_tokens` shows it is counted apart, as xAI's does, the adapter adds it to `outputTokens`. The Claude API's is `output_tokens_details.thinking_tokens`, part of its `output_tokens` and sent only at the end of a reply. The Gemini API's is `thoughtsTokenCount`, which its `candidatesTokenCount` leaves out, so the adapter adds it.

OpenRouter's `costUsd` is its `usage.cost`, what it charged your account for the call. On your own provider key (BYOK) that is only OpenRouter's fee, without what the provider bills you. It is unset for every other API backend.

| CLI         | Where its usage comes from                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | The `result` message, chat (`--output-format json`) and agent mode alike: `modelUsage` summed over every model, and `total_cost_usd`. |
| Codex       | The last `turn.completed` event (`--json`, chat and agent mode), which has every turn so far.                                         |
| Copilot     | The file `--usage-output-file` writes when the run ends: tokens per model and `totalNanoAiu` (10^9 to an AI credit).                  |
| Antigravity | The `result` event of `--output-format stream-json`, chat and agent mode alike.                                                       |

A session that is carried on (see `session`) is reported differently: Claude Code, Codex and Copilot then report the whole session's usage, earlier runs included. The adapter keeps each kept session's last total in memory and reports only what a run added since. A run that carries on a session it has no total for, such as the first after a restart, reports no usage rather than the session's.

A run on a kept session that is stopped or times out before its CLI reports usage can't be given its share. Claude Code prints usage only in its final `result` and Copilot writes its file only when a run ends, so there is no total to compare with, and the adapter doesn't guess one. The next run on that session then reports the stopped run's tokens as part of its own, so the session's sum is right but its split between runs isn't. If the stopped run was the session's first, the next run has no earlier total and reports no usage.

A Copilot CLI too old to know `--usage-output-file` is run again without it, and from then on without it for as long as the process runs. Its calls report no usage.

`UsageLedger.record` keeps the details, plus an optional `job` and `stage` you choose, such as a build and its step. `jobUsage(jobs)` sums each job's calls by stage from the ones that reported usage, failed ones included, and counts the ones that may have used some without reporting it.

A call's `effort` is the level it ran at, which `runWithFallback` records for you. An app that calls adapters itself passes `callEffort(backend, sent)`, where `sent` is the effort the adapter got for that call, after any clamping or retry. It is `default` when the model has levels but was sent none, so it ran at a default the provider doesn't name, `no-setting` when the model takes no effort, and unset when it wasn't recorded, as for calls from before 0.12.0. A stored level is the one sent: no adapter reads one back from the provider. A ledger from an older version gains the column when it is opened, and that version can still use the file.

## Connect each person's own AI

For an app several people share, where each brings their own AI instead of spending the host's. The app keeps each person's keys and logins itself (encrypted, per user); these helpers recognize, check and obtain them, and run that person on them.

| Provider          | Connects with                                                         | Helpers                                                                              |
| ----------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Claude Pro or Max | Claude Code's own sign-in, `claude auth login`, in a terminal         | `ClaudeLogin`                                                                        |
| Anthropic         | an API key                                                            | `checkKey`                                                                           |
| OpenRouter        | signing in (OAuth with PKCE), or a key                                | `OpenRouterSignIns`, `startOpenRouterSignIn`, `exchangeOpenRouterCode`               |
| GitHub Copilot    | GitHub's device flow through your GitHub App, or a fine-grained token | `startDeviceSignIn`, `pollDeviceSignIn`, `waitForDeviceSignIn`, `refreshGitHubToken` |
| OpenAI            | an API key                                                            | `checkKey`                                                                           |
| Google Gemini     | an API key                                                            | `checkKey`                                                                           |

`PROVIDER_CATALOG` lists each one's key pattern, where to make a key, and how it connects. `validateKey` catches a key pasted under the wrong provider ("That looks like an Anthropic key, not an OpenAI one"). `checkKey` checks a key with a request that bills no tokens (listing models on Anthropic, OpenAI and Gemini, reading the key's own limits on OpenRouter, the token's user on GitHub): `"accepted"`, `"unchecked"` when the provider couldn't be reached, or a `ConnectError` of kind `refused`. `describeProviders` now says, per account, which catalog provider it is (`catalog`) and how a person connects it (`connect`).

Then run the person only on what they connected:

```ts
import { forUser, runWithFallback } from "model-backends";

const own = forUser(connections, {
  keys: { OPENROUTER_API_KEY: user.openrouterKey },
  claudeConfigDir: user.claudeFolder,
  copilotToken: user.githubToken,
  copilotUsage: user.agreedToCopilotUsage, // optional: read their Copilot usage too
});
// own.backends are only the ones those open, each bound to them; nothing falls back to the host.
```

`forUser` binds each API backend to the person's key (`backend.apiKey`, which config files can't set) and each CLI backend to their login (`backend.login`): Claude Code gets their `CLAUDE_CONFIG_DIR`, with the host's `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` and `AWS_BEARER_TOKEN_BEDROCK` removed, and copilot gets their token as `COPILOT_GITHUB_TOKEN`, which it reads before `GH_TOKEN` and `GITHUB_TOKEN`, with those two removed. Variables in the backend's `env` or the host's process that would move the run to another provider go too: `CLAUDE_CODE_USE_*` provider switches and every `ANTHROPIC_*` for Claude Code (a model set through `ANTHROPIC_MODEL` as well: use the backend's `model`), and every `COPILOT_PROVIDER*` for copilot. The host's own runs keep them. Codex and Antigravity backends are left out, and accounts lose `liveUsage`, since the readers would show the host's numbers; caps under `limits` still apply.

Copilot usage is the exception, and only with the person's consent. Ask them, then pass `copilotUsage: true`: a Copilot account with `liveUsage: { source: copilot }` keeps it, read with their `copilotToken` alone. If GitHub refuses that token, the reading has an error and no numbers; the host's `GH_TOKEN` or `gh` sign-in is never tried. GitHub doesn't document the endpoint this reads, and may not accept every kind of token there.

```ts
const live = new LiveUsage(defaultReaders()); // one can serve the host and everyone else
const account = own.accounts.get("copilot");
await live.refresh([...own.accounts.values()]);
if (account) live.get(account); // the account, not its id: an id finds only the host's reading
```

Each person's reading is cached under a hash of their token, in memory only, so nobody gets another's. The token is a non-enumerable field of the account's `liveUsage`: it is left out when the account is printed, copied or sent to a page, and such a copy reads nothing. A reader of your own must use `account.liveUsage.token` whenever `account.liveUsage.person` is set. Claude usage stays off for people, since reading it means reading their Claude credential, which [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) rule out.

One `ModelLists` can serve everyone too. Backends from `forUser` are listed with the person's own key:

```ts
const lists = new ModelLists(defaultListers());
await lists.refresh(own.backends);
for (const backend of own.backends) lists.get(backend); // the backend, not its account id
```

`get(accountId)` finds only the host's list. A backend from `forUser` finds that person's list and error, or nothing before the first refresh, and never the host's. Lists are cached in memory under a hash of the person's key, and a person no refresh has asked for in a day is dropped.

### Plans, and what their providers allow

- **Claude Pro or Max.** Anthropic lets a platform host the unmodified Claude Code binary for people who sign in to it with their own plan, but no app may collect, store or relay Claude.ai credentials itself ([Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)). `ClaudeLogin` runs `claude auth login --claudeai` in a pseudo-terminal with `CLAUDE_CONFIG_DIR` set to the person's own folder and an allowlisted environment (no host sign-ins, keys or secrets). `snapshot().lines` is what the terminal shows, escape codes stripped; `send(line)` types the code Claude's page shows into it. Once Claude Code exits, `claude auth status --json` (`loggedIn`) decides whether it is connected; `status()` asks again whenever you call it and updates `connected()`, unless Claude Code gave no answer. A person already signed in stays `connected()` while a new sign-in is open, and after it is cancelled; `snapshot().connected` is false while one is open. `signOut()` runs `claude auth logout` and deletes the folder. It never reads or stores the credential: Claude Code keeps it in that folder (on macOS, in a Keychain entry it names after the folder). Hosting Claude Code this way means accepting Anthropic's Commercial Terms, and the plan's limits are shared with the person's own Claude use.
- **GitHub Copilot.** GitHub documents apps signing each user in to their own Copilot plan. Create a GitHub App (or OAuth App) with the device flow on and set `GITHUB_APP_CLIENT_ID`; `GITHUB_APP_CLIENT_SECRET` is needed only to refresh the expiring `ghu_` tokens a GitHub App gives. Accepted tokens are `gho_`, `ghu_` and `github_pat_` (a fine-grained token with the Copilot Requests permission). GitHub takes each refresh token once: `refreshGitHubToken` shares one request between calls in the same process, but an app with several processes must hold a lock while it loads, refreshes and saves a token, or load the saved token again when a refresh gives the old one back.
- **Not offered:** Google forbids Gemini CLI and Antigravity sign-ins in other apps, and OpenAI (ChatGPT plans through Codex) and xAI (SuperGrok) haven't approved other apps using them, so those connect by API key only.

`ClaudeLogin` needs [node-pty](https://github.com/microsoft/node-pty), an optional peer dependency: `npm install node-pty` in the app that signs people in. Without it, `unavailable()` says so. node-pty 1.1.0's macOS prebuilds ship `spawn-helper` without its execute bit ([microsoft/node-pty#850](https://github.com/microsoft/node-pty/issues/850), fixed from 1.2.0-beta.4), and no install script of node-pty's sets it, so `unavailable()` and `start()` give the file the bit themselves. Where the app can't change node-pty's folder, `unavailable()` names the file to `chmod +x` instead of letting the sign-in fail with `posix_spawnp failed`. On Windows node-pty runs through ConPTY (Windows 10 1809 or later) and can start only Claude Code's native `claude.exe`, not the npm package's `claude.cmd` shim; Windows sign-in hasn't been tested.

### OpenRouter

`OpenRouterSignIns` keeps sign-ins under way in memory: `start(callbackUrl, owner)` returns the link to `https://openrouter.ai/auth` with an S256 code challenge and a state, and `finish(code, state, owner)` exchanges the callback's code and the verifier for a key at `/api/v1/auth/keys`. Each sign-in is used once, its state and owner must match, and it expires after 10 minutes. OpenRouter accepts any `localhost` port as the callback. An app with several processes keeps `PendingSignIn` itself, with `startOpenRouterSignIn`, `checkCallbackState` and `exchangeOpenRouterCode`.

OpenRouter backends use the openai adapter (see [`examples/connections.yaml`](examples/connections.yaml)). `extraBody: { provider: { data_collection: deny } }` sends prompts only to providers that don't keep them, and `plugins: [{ id: web }]` turns on OpenRouter's web search, billed per search on top of the tokens.

Claude Code itself can run through OpenRouter's Anthropic-compatible endpoint, with `ANTHROPIC_BASE_URL=https://openrouter.ai/api`, the key as `ANTHROPIC_AUTH_TOKEN`, and `ANTHROPIC_API_KEY=""`. A `claude-cli` backend with `baseUrl: https://openrouter.ai/api` and `apiKeyEnv: OPENROUTER_API_KEY` gets exactly those (`openRouterClaudeEnv`), with OpenRouter model names such as `anthropic/claude-sonnet-5.5`.

## How it was built

This package was extracted from [model-switchboard](https://github.com/grffn9/model-switchboard) so that several apps could share one connection layer: [agent-app-template](https://github.com/grffn9/agent-app-template), [fitness-diet-coach](https://github.com/grffn9/fitness-diet-coach), [outfit-agent](https://github.com/grffn9/outfit-agent) and model-switchboard itself all build on it. Its pull requests were written by Claude Code working from GitHub issues, under the rules in [AGENTS.md](AGENTS.md), with CI checking each one.

## Develop

```bash
npm ci
npm test
npm run lint
npm run typecheck
npm run build
```

Tests run `src/` directly. Consumers get `dist/`, because Node won't strip TypeScript types inside `node_modules`.

### Release

A change to the public API (`src/index.ts`) bumps `version` in `package.json` and gets a `vX.Y.Z` tag, since apps pin a tag. Every app that tracks releases with Renovate gets a PR for the new tag, so tag only a commit on `main` whose CI passed, and update the install line above in the same change. While the version is 0.x, a minor bump (0.6 → 0.7) is the one that may break apps; a patch bump shouldn't.

## License

[MIT](LICENSE)

import { setTimeout as sleep } from "node:timers/promises";
import { ConnectError, USER_AGENT, isOutage } from "./catalog.ts";
import type { FetchFn } from "./catalog.ts";

/**
 * Signing a person in to their own GitHub Copilot plan with GitHub's device flow, through the
 * app owner's GitHub App (or OAuth App) with the device flow turned on: the person types a code
 * at github.com/login/device, and the token GitHub gives runs the copilot CLI as them. GitHub
 * documents apps signing each user in this way.
 * https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app#using-the-device-flow-to-generate-a-user-access-token
 */
export const GITHUB_DEVICE_URL = "https://github.com/login/device/code";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/**
 * The variable the copilot CLI reads its GitHub token from, before GH_TOKEN and GITHUB_TOKEN.
 * Tokens it accepts: gho_ (OAuth app), ghu_ (GitHub App user) and github_pat_ (fine-grained).
 */
export const COPILOT_TOKEN_ENV = "COPILOT_GITHUB_TOKEN";
export const GITHUB_TOKEN_ENVS = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"] as const;
/** An expiring token is refreshed this long before it runs out. */
export const REFRESH_EARLY_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
/** While GitHub can't be reached, the wait between polls doubles up to this. */
const MAX_BACKOFF_MS = 60_000;

export interface GitHubApp {
  clientId: string;
  /** Needed only to refresh the expiring ghu_ tokens a GitHub App gives. */
  clientSecret?: string;
}

/** What the person is shown: the code to type and where. */
export interface DeviceSignIn {
  userCode: string;
  verificationUri: string;
  /** Kept by the app, never shown: it is what the token is polled for. */
  deviceCode: string;
  /** Seconds to wait between polls. */
  interval: number;
  expiresAt: number;
}

/** A token GitHub gave, and how to refresh it when it expires (a GitHub App's do). */
export interface GitHubToken {
  accessToken: string;
  refreshToken?: string;
  /** When accessToken runs out, in ms since the epoch; unset for a token that doesn't. */
  expiresAt?: number;
}

export type DevicePoll =
  { state: "pending"; interval: number } | { state: "connected"; token: GitHubToken };

interface Options {
  fetch?: FetchFn;
  now?: number;
}

async function githubPost(
  url: string,
  form: Record<string, string>,
  fetchFn: FetchFn = fetch,
): Promise<Record<string, unknown>> {
  const unreachable = "Couldn't reach GitHub: try again";
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": USER_AGENT,
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ConnectError("unreachable", unreachable);
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (isOutage(response.status)) {
      throw new ConnectError(
        "unreachable",
        `GitHub couldn't answer (HTTP ${response.status}): try again`,
      );
    }
    throw new ConnectError("refused", `GitHub refused the sign-in (HTTP ${response.status})`);
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    throw new ConnectError("unreachable", unreachable);
  }
  try {
    const data: unknown = JSON.parse(text);
    return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function tokenFrom(got: Record<string, unknown>, now: number): GitHubToken | null {
  if (typeof got.access_token !== "string" || !got.access_token) return null;
  const token: GitHubToken = { accessToken: got.access_token };
  const expiresIn = Number(got.expires_in);
  if (typeof got.refresh_token === "string" && got.refresh_token && expiresIn > 0) {
    token.refreshToken = got.refresh_token;
    token.expiresAt = now + expiresIn * 1000;
  }
  return token;
}

/** Begins a device sign-in: the code for the person to type at GitHub, and how often to poll. */
export async function startDeviceSignIn(
  app: GitHubApp,
  options: Options = {},
): Promise<DeviceSignIn> {
  const got = await githubPost(GITHUB_DEVICE_URL, { client_id: app.clientId }, options.fetch);
  if (typeof got.device_code !== "string" || typeof got.user_code !== "string") {
    const reason = typeof got.error === "string" ? ` (${got.error})` : "";
    throw new ConnectError("refused", `GitHub didn't start the sign-in${reason}`);
  }
  const now = options.now ?? Date.now();
  return {
    userCode: got.user_code,
    verificationUri:
      typeof got.verification_uri === "string"
        ? got.verification_uri
        : "https://github.com/login/device",
    deviceCode: got.device_code,
    interval: Number(got.interval) || 5,
    expiresAt: now + (Number(got.expires_in) || 900) * 1000,
  };
}

/**
 * Asks GitHub once whether the person finished. Pending answers carry the interval to wait,
 * which GitHub raises with slow_down. A ConnectError when they declined ("denied"), the code
 * expired ("expired") or GitHub refused it ("refused"), and when GitHub is down or busy
 * ("unreachable"), after which the same code can be polled again.
 */
export async function pollDeviceSignIn(
  app: GitHubApp,
  sign: Pick<DeviceSignIn, "deviceCode" | "interval" | "expiresAt">,
  options: Options = {},
): Promise<DevicePoll> {
  const now = options.now ?? Date.now();
  const expired = "That GitHub sign-in has expired: sign in again";
  if (now > sign.expiresAt) throw new ConnectError("expired", expired);
  const got = await githubPost(
    GITHUB_TOKEN_URL,
    { client_id: app.clientId, device_code: sign.deviceCode, grant_type: DEVICE_GRANT },
    options.fetch,
  );
  switch (got.error) {
    case "authorization_pending":
      return { state: "pending", interval: sign.interval };
    case "slow_down":
      return { state: "pending", interval: Number(got.interval) || sign.interval + 5 };
    case "access_denied":
      throw new ConnectError("denied", "GitHub didn't sign you in: you declined");
    case "expired_token":
      throw new ConnectError("expired", expired);
    case undefined:
      break;
    default:
      throw new ConnectError("refused", `GitHub didn't sign you in (${String(got.error)})`);
  }
  const token = tokenFrom(got, now);
  if (!token) throw new ConnectError("refused", "GitHub sent back no token: sign in again");
  return { state: "connected", token };
}

/**
 * Polls until the person finishes, waiting GitHub's interval between polls. While GitHub can't
 * be reached it keeps polling, less and less often (RFC 8628 section 3.5), until the code
 * expires or the signal aborts. For a CLI or a background job; a web app polls with
 * pollDeviceSignIn from the page instead.
 */
export async function waitForDeviceSignIn(
  app: GitHubApp,
  sign: DeviceSignIn,
  options: {
    fetch?: FetchFn;
    now?: () => number;
    wait?: (ms: number) => Promise<unknown>;
    signal?: AbortSignal;
  } = {},
): Promise<GitHubToken> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((ms: number) => sleep(ms, undefined, { signal: options.signal }));
  let interval = sign.interval;
  let delay = interval * 1000;
  for (;;) {
    await wait(delay);
    options.signal?.throwIfAborted();
    let poll: DevicePoll;
    try {
      poll = await pollDeviceSignIn(
        app,
        { ...sign, interval },
        { now: now(), ...(options.fetch ? { fetch: options.fetch } : {}) },
      );
    } catch (error) {
      if (!(error instanceof ConnectError) || error.kind !== "unreachable") throw error;
      delay = Math.max(interval * 1000, Math.min(delay * 2, MAX_BACKOFF_MS));
      continue;
    }
    if (poll.state === "connected") return poll.token;
    interval = poll.interval;
    delay = interval * 1000;
  }
}

/** Refreshes under way, by client id and refresh token. */
const refreshing = new Map<string, Promise<GitHubToken | null>>();

/**
 * The token to run on: the same one while it has more than REFRESH_EARLY_MS left (or never
 * expires), else a refreshed one when the app has the client secret to refresh with. When it
 * can't be refreshed, or GitHub can't be reached, the old token comes back and the run that
 * uses it reports when it has run out. Save the result whenever it differs.
 *
 * GitHub takes a refresh token once, and refreshing ends the old access token too. Calls in this
 * process that refresh the same token at the same time share one request and its result. An app
 * with several processes must hold a lock of its own while it loads, refreshes and saves a token,
 * or load the saved token again when a refresh gives the old one back.
 */
export async function refreshGitHubToken(
  token: GitHubToken,
  app: GitHubApp,
  options: Options = {},
): Promise<GitHubToken> {
  const now = options.now ?? Date.now();
  if (!token.expiresAt || now < token.expiresAt - REFRESH_EARLY_MS) return token;
  const { clientId, clientSecret } = app;
  const { refreshToken } = token;
  if (!clientSecret || !refreshToken) return token;
  const key = JSON.stringify([clientId, refreshToken]);
  let request = refreshing.get(key);
  if (!request) {
    request = requestRefresh(clientId, clientSecret, refreshToken, now, options.fetch).finally(() =>
      refreshing.delete(key),
    );
    refreshing.set(key, request);
  }
  return (await request) ?? token;
}

/** The refreshed token, or null when GitHub refused or couldn't be reached. */
async function requestRefresh(
  clientId: string,
  clientSecret: string,
  refreshToken: string,
  now: number,
  fetchFn: FetchFn | undefined,
): Promise<GitHubToken | null> {
  try {
    const got = await githubPost(
      GITHUB_TOKEN_URL,
      {
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      },
      fetchFn,
    );
    return tokenFrom(got, now);
  } catch {
    return null;
  }
}

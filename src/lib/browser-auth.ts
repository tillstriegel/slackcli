/**
 * Retained for offline testing. Automatic login remains disabled.
 * Capture accepts one workspace. It does not restrict browser egress.
 */

import { canonicalWorkspaceOrigin } from './slack-url-policy.ts';
import { getLogger } from '@logtape/logtape';
import { connectCdpSocket, createCdpSession, type CdpSession } from './cdp-client.ts';
import {
  launchBrowser,
  waitForPageTarget,
  type BrowserLaunchFailure,
  type LaunchOptions,
} from './browser-launcher.ts';

const logger = getLogger(['slackcli', 'browser-auth']);

export type CaptureFailure =
  | 'invalid_workspace'
  | 'ambiguous_workspace'
  | 'devtools_unreachable'
  | 'capture_timeout'
  | 'browser_closed'
  | 'no_cookie';

export interface CapturedWorkspace {
  workspaceUrl: string;
  xoxc: string;
  teamId?: string;
  teamName?: string;
}

export type CaptureResult =
  | { ok: true; xoxd: string; workspaces: [CapturedWorkspace] }
  | { ok: false; reason: CaptureFailure; message: string };

type CaptureFailureResult = Extract<CaptureResult, { ok: false }>;

// Keep this ASCII-only check identical in the host and the page. Case folding
// or URL parsing first can turn a non-ASCII input into an allowed hostname.
const RAW_WORKSPACE_URL = /^https:\/\/[a-z0-9-]{1,63}(?:\.enterprise)?\.slack\.com(?::443)?\/?$/i;

// These known shared hosts are excluded from capture. The list is incomplete.
// A matching hostname alone cannot prove that a workspace exists.
const SERVICE_ORIGINS = new Set([
  'api', 'enterprise', 'files', 'files-edge', 'hooks', 'join', 'status', 'uploads', 'www',
].map(name => `https://${name}.slack.com`));

function captureOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!RAW_WORKSPACE_URL.test(value)) return null;
  try {
    const origin = canonicalWorkspaceOrigin(value);
    return SERVICE_ORIGINS.has(origin) ? null : origin;
  } catch {
    return null;
  }
}

export function isSlackWorkspaceUrl(candidate: string): boolean {
  return captureOrigin(candidate) !== null;
}

export const SLACK_CLIENT_URL = 'https://app.slack.com/client';

// Count scoped candidates before decoding. An invalid value must never
// cause a second cookie to win by default.
export function extractXoxdFromCookies(
  cookies: Array<{ name?: string; domain?: string; hostOnly?: boolean; value?: string }>,
  workspaceUrl: string
): string | null {
  const origin = captureOrigin(workspaceUrl);
  if (!origin) return null;
  const host = new URL(origin).hostname;
  if (!Array.isArray(cookies)) return null;
  let value: string | undefined;
  for (const cookie of cookies) {
    if (cookie?.name !== 'd') continue;
    // Check ASCII before case folding, just as for workspace URLs.
    if (typeof cookie.domain !== 'string' || !/^\.?[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/.test(cookie.domain)) return null;
    if (cookie.hostOnly !== undefined && typeof cookie.hostOnly !== 'boolean') return null;

    // CDP marks domain cookies with a leading dot. Some sources specify hostOnly directly.
    const hostOnly = cookie.hostOnly ?? !cookie.domain.startsWith('.');
    const domain = cookie.domain.toLowerCase().replace(/^\./, '');
    if (domain !== 'slack.com' && !domain.endsWith('.slack.com')) continue;
    if (domain !== host && (hostOnly || !host.endsWith(`.${domain}`))) continue;
    if (value !== undefined || typeof cookie.value !== 'string') return null;
    value = cookie.value;
  }
  if (!value) return null;
  try {
    const decoded = decodeURIComponent(value);
    // Require a payload before any padding. This checks syntax only.
    return /^xoxd-[A-Za-z0-9+/_-][A-Za-z0-9+/_=-]*$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export interface CaptureOptions {
  /** The only workspace the caller has explicitly selected. */
  workspaceUrl: string;
  /** Overall budget for the user to finish signing in. */
  timeoutMs?: number;
  /** Only affects guidance text: with no window, "sign in" is unactionable. */
  headless?: boolean;
  onProgress?: (line: string) => void;
  /** Seams for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

const POLL_INTERVAL_MS = 500;

// Do not enable network events or infer credentials from request bodies.
// The attached session can deliver traffic from unrelated documents.
export async function captureSlackTokens(
  session: CdpSession,
  options: CaptureOptions
): Promise<CaptureResult> {
  const workspaceUrl = captureOrigin(options?.workspaceUrl);
  if (!workspaceUrl) {
    return logFailure({
      ok: false,
      reason: 'invalid_workspace',
      message: 'Select one HTTPS Slack workspace origin before capture.',
    });
  }
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const onProgress = options.onProgress ?? (() => {});

  logger.info('Token capture started (timeout {timeout_ms} ms)', {
    timeout_ms: timeoutMs,
    headless: Boolean(options.headless),
  });

  const setupFailure = await startCapture(session);
  if (setupFailure) return logFailure(setupFailure);

  onProgress('Waiting for Slack sign-in in the browser window…');

  const deadline = now() + timeoutMs;
  let local: CapturedWorkspace | 'ambiguous_workspace' | null = null;
  let probeFailures = 0;
  while (now() < deadline) {
    local = await readWorkspaceFromLocalStorage(session, workspaceUrl);
    if (local === 'ambiguous_workspace') {
      return logFailure({
        ok: false,
        reason: 'ambiguous_workspace',
        message: 'Multiple records match the selected workspace.',
      });
    }
    if (local) break;
    if (await sessionAlive(session)) {
      probeFailures = 0;
    } else if (++probeFailures >= LIVENESS_FAILURES_BEFORE_DEAD) {
      return logFailure({
        ok: false,
        reason: 'browser_closed',
        message: 'The browser was closed before sign-in completed.',
      });
    }
    await sleep(POLL_INTERVAL_MS);
  }

  if (!local) return logFailure(captureTimeout(options.headless));
  onProgress('Session detected — reading tokens…');

  const xoxd = await readSessionCookie(session, workspaceUrl);
  if (!xoxd) {
    return logFailure({
      ok: false,
      reason: 'no_cookie',
      message:
        'Signed-in session found, but the `d` session cookie was not readable.\n' +
        '   Try again, or fall back to: slackcli auth parse-curl --login',
    });
  }

  logger.info('Token capture succeeded', { workspaces: 1 });
  return { ok: true, xoxd, workspaces: [local] };
}

/** Record a capture failure's typed reason; the message is guidance, not data. */
function logFailure(result: CaptureFailureResult): CaptureResult {
  logger.warn('Token capture failed: {reason}', { reason: result.reason });
  return result;
}

async function startCapture(session: CdpSession): Promise<CaptureFailureResult | null> {
  try {
    await session.send('Runtime.enable');
    await session.send('Page.navigate', { url: SLACK_CLIENT_URL });
    return null;
  } catch {
    return {
      ok: false,
      reason: 'devtools_unreachable',
      message: 'Lost the browser connection.',
    };
  }
}

function captureTimeout(headless: boolean | undefined): CaptureFailureResult {
  return {
    ok: false,
    reason: 'capture_timeout',
    // Headless has no window, so "complete sign-in in the browser window" is
    // advice the user cannot act on. The real cause there is almost always a
    // saved session that has since expired.
    message: headless
      ? 'No Slack session was detected before the timeout.\n' +
        '   The saved browser session has probably expired — re-run without --headless\n' +
        '   and sign in again.'
      : 'No Slack session was detected before the timeout.\n' +
        '   Make sure you completed sign-in in the browser window.',
  };
}

/** Never fall back to dumping the entire browser cookie store. */
async function readSessionCookie(session: CdpSession, workspaceUrl: string): Promise<string | null> {
  try {
    // CDP filters by path. A root query would miss competing API cookies.
    const result = await session.send('Network.getCookies', { urls: [`${workspaceUrl}/api/auth.test`] });
    const found = extractXoxdFromCookies(result.cookies ?? [], workspaceUrl);
    logger.debug('Session cookie {outcome}', {
      method: 'Network.getCookies',
      outcome: found ? 'found' : 'not found',
    });
    return found;
  } catch {
    logger.debug('Session cookie read failed', { method: 'Network.getCookies' });
    return null;
  }
}

// Check both the document's security origin and its URL in the same synchronous
// evaluation as getItem. A separate origin probe can race with navigation.
// Only project fields for the exact requested origin across the CDP boundary.
function workspaceExpression(workspaceUrl: string): string {
  return `(() => {
    const client = 'https://app.slack.com';
    if (location.origin !== client || globalThis.origin !== client) return null;
    const target = ${JSON.stringify(workspaceUrl)};
    try {
      const teams = JSON.parse(localStorage.getItem('localConfig_v2'))?.teams;
      if (!teams || typeof teams !== 'object') return null;
      let match = null;
      for (const team of Object.values(teams)) {
        if (!team || typeof team !== 'object') continue;
        let url = team.url;
        if ((url === undefined || url === '') && typeof team.domain === 'string') {
          url = 'https://' + team.domain + '.slack.com';
        }
        if (typeof url !== 'string' || !${RAW_WORKSPACE_URL}.test(url)) continue;
        const lower = url.toLowerCase();
        if (lower !== target && lower !== target + '/' &&
            lower !== target + ':443' && lower !== target + ':443/') continue;
        if (match) return 'ambiguous_workspace';
        match = { url, team };
      }
      if (!match) return null;
      const { url, team } = match;
      if (typeof team.token !== 'string' || !/^xoxc-[a-zA-Z0-9-]+$/.test(team.token)) return null;
      return {
        url, token: team.token,
        id: typeof team.id === 'string' ? team.id : undefined,
        name: typeof team.name === 'string' ? team.name : undefined,
      };
    } catch {}
    return null;
  })()`;
}

async function readWorkspaceFromLocalStorage(
  session: CdpSession,
  workspaceUrl: string
): Promise<CapturedWorkspace | 'ambiguous_workspace' | null> {
  try {
    const evaluated = await session.send('Runtime.evaluate', {
      expression: workspaceExpression(workspaceUrl),
      returnByValue: true,
    });
    const team = evaluated.result?.value;
    if (evaluated.exceptionDetails) return null;
    if (team === 'ambiguous_workspace') return team;
    if (captureOrigin(team?.url) !== workspaceUrl) return null;
    if (typeof team.token !== 'string' || !/^xoxc-[a-zA-Z0-9-]+$/.test(team.token)) return null;
    return {
      workspaceUrl,
      xoxc: team.token,
      ...(typeof team.id === 'string' ? { teamId: team.id } : {}),
      ...(typeof team.name === 'string' ? { teamName: team.name } : {}),
    };
  } catch {
    // The execution context can disappear during navigation.
    return null;
  }
}

/**
 * Cheap liveness probe.
 *
 * Without a probe the wait loop is a bare sleep: a user who closes the browser
 * waits out the entire timeout — five minutes by default — and is then told to
 * complete sign-in in a window that no longer exists.
 *
 * A single failure is NOT death. This exact call fails transiently whenever the
 * tab renavigates and tears down its execution context, which is precisely what
 * an SSO redirect does — so treating one error as fatal aborts the sign-in the
 * command exists to perform, at the moment the user is typing their password.
 * Only a sustained run of failures counts.
 */
const LIVENESS_FAILURES_BEFORE_DEAD = 4;

async function sessionAlive(session: CdpSession): Promise<boolean> {
  try {
    await session.send('Runtime.evaluate', { expression: '1', returnByValue: true });
    return true;
  } catch {
    return false;
  }
}

export type BrowserSessionFailure = BrowserLaunchFailure | 'devtools_unreachable';

export type BrowserSessionResult =
  | { ok: true; session: CdpSession; stop: () => Promise<void> }
  | { ok: false; reason: BrowserSessionFailure; message: string };

/**
 * Launch a browser and attach a CDP session to its page target.
 *
 * The IO edge of the capture: everything it composes is covered elsewhere,
 * and every early return releases the browser it already started — a failure
 * here must never strand a window on the user's desktop.
 */
export async function openBrowserSession(
  options: LaunchOptions = {}
): Promise<BrowserSessionResult> {
  const launched = await launchBrowser(options);
  if (!launched.ok) return launched;

  const wsUrl = await waitForPageTarget(launched.port);
  if (!wsUrl) {
    logger.warn('No page target on DevTools port {port}', {
      port: launched.port,
      reason: 'devtools_unreachable',
    });
    await launched.stop();
    return {
      ok: false,
      reason: 'devtools_unreachable',
      message: 'The browser started but exposed no page to attach to.',
    };
  }

  // Captured before the closures below so the narrowed type survives.
  const stopBrowser = launched.stop;

  try {
    const socket = await connectCdpSocket(wsUrl);
    const session = createCdpSession(socket);

    // Signal reaping lives in `launchBrowser`, registered the moment the child
    // exists — the window between spawn and attach is seconds long and is
    // exactly when a user interrupts, so covering only this point would leave
    // the common case orphaning a signed-in browser.
    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;

      // Ask Chrome to quit itself before resorting to signals. Only the browser
      // can reap its own renderer/GPU/utility helpers and release the profile
      // locks — signalling the parent leaves the helpers orphaned, and killing
      // them outright leaves the profile in a state Chrome refuses to reopen.
      // Best effort: if it does not oblige, `stopBrowser` still escalates.
      try {
        await Promise.race([
          session.send('Browser.close'),
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]);
      } catch {
        // Browser already gone, or the command is unavailable.
      }

      session.close();
      await stopBrowser();
    };

    return { ok: true, session, stop };
  } catch {
    logger.warn('Could not attach to the browser', {
      reason: 'devtools_unreachable',
    });
    await launched.stop();
    return {
      ok: false,
      reason: 'devtools_unreachable',
      message: 'Could not attach to the browser.',
    };
  }
}

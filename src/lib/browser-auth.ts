/**
 * Capture accepts one workspace. It does not restrict browser egress.
 */

import type { DbdDownloadScope } from '../types/index.ts';
import { isDbdCookieValue } from './curl-parser.ts';
import { sanitizeUserAgent } from './user-agent.ts';
import type { AuthLock } from './auth-lock.ts';
import { assertNoSlackProxy, canonicalWorkspaceOrigin, verboseFetchEnabled, VERBOSE_FETCH_ERROR } from './slack-url-policy.ts';
import { getLogger } from '@logtape/logtape';
import { connectCdpSocket, createCdpSession, type CdpSession } from './cdp-client.ts';
import {
  launchBrowser,
  waitForPageTarget,
  type BrowserLaunchFailure,
} from './browser-launcher.ts';

const logger = getLogger(['slackcli', 'browser-auth']);

export type CaptureFailure =
  | 'invalid_workspace'
  | 'invalid_timeout'
  | 'navigation_failed'
  | 'ambiguous_workspace'
  | 'devtools_unreachable'
  | 'capture_timeout'
  | 'browser_closed'
  | 'verbose_fetch'
  | 'no_cookie';

interface WorkspaceCookie {
  dbd?: string;
  dbdDownloadScope?: DbdDownloadScope;
}

export interface CapturedWorkspace extends WorkspaceCookie {
  workspaceUrl: string;
  xoxc: string;
  teamId?: string;
  teamName?: string;
}

export type CaptureResult =
  | { ok: true; xoxd: string; userAgent?: string; workspaces: [CapturedWorkspace] }
  | { ok: false; reason: CaptureFailure; message: string };

type CaptureFailureResult = Extract<CaptureResult, { ok: false }>;

// Require a bare ASCII origin from callers. Case folding
// or URL parsing first can turn a non-ASCII input into an allowed hostname.
const RAW_WORKSPACE_URL = /^https:\/\/[a-z0-9-]{1,63}(?:\.enterprise)?\.slack\.com(?::443)?\/?$/i;

// These known shared hosts are excluded from capture. The list is incomplete.
// A matching hostname alone cannot prove that a workspace exists.
const SERVICE_ORIGINS = new Set([
  'api', 'enterprise', 'files', 'files-edge', 'hooks', 'join', 'status', 'uploads', 'www',
].map(name => `https://${name}.slack.com`));

export function captureOrigin(value: unknown): string | null {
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

interface SessionCookie {
  name?: string;
  domain?: string;
  hostOnly?: boolean;
  path?: string;
  session?: boolean;
  expires?: number;
  partitionKey?: { topLevelSite?: string; hasCrossSiteAncestor?: boolean };
  partitionKeyOpaque?: boolean;
  value?: string;
}

// CDP uses Unix seconds for persistent cookies and -1 for session cookies.
function cookieLifetime({ session, expires }: SessionCookie): 'valid' | 'expired' | 'invalid' {
  if (session !== undefined && typeof session !== 'boolean') return 'invalid';
  if (expires !== undefined && !Number.isFinite(expires)) return 'invalid';
  if (session === false && expires === undefined) return 'invalid';
  const isSession = session ?? expires === -1;
  return !isSession && expires !== undefined && expires <= Date.now() / 1000 ? 'expired' : 'valid';
}

const COOKIE_DOMAIN = /^\.?[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*$/;

// Absent and expired cookies are pending. Never wait out a conflicting cookie.
function sessionCookie(cookies: SessionCookie[], workspaceUrl: string): string | null | undefined {
  const origin = captureOrigin(workspaceUrl);
  if (!origin || !Array.isArray(cookies)) return null;
  const host = new URL(origin).hostname;
  let value: string | undefined;
  for (const cookie of cookies) {
    if (cookie?.name !== 'd') continue;
    if (typeof cookie.domain !== 'string' || !COOKIE_DOMAIN.test(cookie.domain)) return null;
    if (cookie.hostOnly !== undefined && typeof cookie.hostOnly !== 'boolean') return null;
    const hostOnly = cookie.hostOnly ?? !cookie.domain.startsWith('.');
    const domain = cookie.domain.toLowerCase().replace(/^\./, '');
    if (domain !== 'slack.com' && !domain.endsWith('.slack.com')) continue;
    if (domain !== host && (hostOnly || !host.endsWith('.' + domain))) continue;

    const state = cookieLifetime(cookie);
    if (state === 'invalid') return null;
    if (state === 'expired') continue;

    // File requests can use other Slack hosts and paths. Stored browser
    // credentials have no way to enforce a narrower or partitioned scope.
    if (domain !== 'slack.com' || hostOnly || cookie.path !== '/' ||
        cookie.partitionKey !== undefined || cookie.partitionKeyOpaque ||
        value !== undefined || typeof cookie.value !== 'string') return null;
    value = cookie.value;
  }
  if (value === undefined) return undefined;
  try {
    const decoded = decodeURIComponent(value);
    return /^xoxd-[A-Za-z0-9+/_-][A-Za-z0-9+/_=-]*$/.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

// Only a single distinct value can be replayed. Identical values can use
// any scope that one of the matching cookies explicitly covers.
function workspaceCookie(cookies: SessionCookie[], workspaceUrl: string): WorkspaceCookie {
  const host = new URL(workspaceUrl).hostname;
  let dbd: string | undefined;
  let dbdDownloadScope: DbdDownloadScope = 'api';
  for (const cookie of cookies) {
    if (cookie?.name !== 'dbd' || !isDbdCookieValue(cookie.value) || cookieLifetime(cookie) !== 'valid') continue;
    const { domain, hostOnly, path, partitionKey, partitionKeyOpaque } = cookie;
    if (partitionKeyOpaque || (partitionKey !== undefined &&
        (partitionKey?.topLevelSite !== 'https://slack.com' || partitionKey.hasCrossSiteAncestor))) continue;
    if (typeof domain !== 'string' || !COOKIE_DOMAIN.test(domain)) continue;
    if (hostOnly !== undefined && typeof hostOnly !== 'boolean') continue;
    const normalized = domain.toLowerCase();
    const parent = normalized.replace(/^\./, '');
    if (parent !== 'slack.com' && !parent.endsWith('.slack.com')) continue;
    if (parent !== host && (hostOnly || !normalized.startsWith('.') || !host.endsWith(normalized))) continue;
    if (path !== undefined && path !== '/' && path !== '/api' && path !== '/api/') continue;

    if (dbd !== undefined && dbd !== cookie.value) return {};
    dbd = cookie.value;
    if (path === '/' && normalized === '.slack.com') dbdDownloadScope = 'files';
    else if (path === '/' && parent === host && dbdDownloadScope === 'api') dbdDownloadScope = 'workspace';
  }
  return dbd === undefined ? {} : { dbd, dbdDownloadScope };
}

export function extractXoxdFromCookies(cookies: SessionCookie[], workspaceUrl: string): string | null {
  return sessionCookie(cookies, workspaceUrl) ?? null;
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

// Bun clamps larger delays to one millisecond.
export const MAX_CAPTURE_TIMEOUT_MS = 2_147_483_647;

export function validCaptureTimeout(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_CAPTURE_TIMEOUT_MS;
}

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
  if (verboseFetchEnabled()) {
    return { ok: false, reason: 'verbose_fetch', message: VERBOSE_FETCH_ERROR };
  }
  const timeoutMs = options.timeoutMs ?? 5 * 60 * 1000;
  if (!validCaptureTimeout(timeoutMs)) {
    return logFailure({ ok: false, reason: 'invalid_timeout', message: 'Invalid sign-in timeout.' });
  }
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const onProgress = options.onProgress ?? (() => {});

  logger.info('Token capture started (timeout {timeout_ms} ms)', {
    timeout_ms: timeoutMs,
    headless: Boolean(options.headless),
  });

  // The CDP client's own timeout can exceed the remaining sign-in budget.
  const deadline = now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>(resolve => {
    timer = setTimeout(() => resolve('expired'), timeoutMs);
  });
  try {
    const setupFailure = await Promise.race([startCapture(session), expired]);
    if (setupFailure === 'expired') return logFailure(captureTimeout(options.headless));
    if (setupFailure) return logFailure(setupFailure);
    onProgress('Waiting for Slack sign-in in the browser window…');
    return await pollForSession(session, workspaceUrl, options.headless, deadline, now, sleep, expired);
  } finally {
    clearTimeout(timer);
  }
}

async function pollForSession(
  session: CdpSession,
  workspaceUrl: string,
  headless: boolean | undefined,
  deadline: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
  expired: Promise<'expired'>
): Promise<CaptureResult> {
  let sawWorkspace = false;
  let probeFailures = 0;
  while (now() < deadline) {
    const local = await Promise.race([readWorkspaceFromLocalStorage(session, workspaceUrl), expired]);
    if (local === 'expired') break;
    if (local === 'ambiguous_workspace') {
      return logFailure({
        ok: false,
        reason: 'ambiguous_workspace',
        message: 'Multiple records match the selected workspace.',
      });
    }
    if (local) {
      sawWorkspace = true;
      const cookies = await Promise.race([readSessionCookie(session, workspaceUrl), expired]);
      if (cookies === 'expired' || cookies === null || now() >= deadline) break;
      if (cookies) {
        const { xoxd, ...optional } = cookies;
        const { userAgent, ...team } = local;
        logger.info('Token capture succeeded', { workspaces: 1 });
        return { ok: true, xoxd, workspaces: [{ ...team, ...optional }], ...(userAgent ? { userAgent } : {}) };
      }
    }
    const alive = await Promise.race([sessionAlive(session), expired]);
    if (alive === 'expired') break;
    if (alive) {
      probeFailures = 0;
    } else if (++probeFailures >= LIVENESS_FAILURES_BEFORE_DEAD) {
      return logFailure({
        ok: false,
        reason: 'browser_closed',
        message: 'The browser was closed before sign-in completed.',
      });
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }

  if (!sawWorkspace) return logFailure(captureTimeout(headless));
  return logFailure({
    ok: false,
    reason: 'no_cookie',
    message: 'Could not verify a single Slack session cookie valid for all Slack hosts and paths.',
  });
}

/** Record a capture failure's typed reason; the message is guidance, not data. */
function logFailure(result: CaptureFailureResult): CaptureResult {
  logger.warn('Token capture failed: {reason}', { reason: result.reason });
  return result;
}

async function startCapture(session: CdpSession): Promise<CaptureFailureResult | null> {
  try {
    await session.send('Runtime.enable');
    const navigation = await session.send<{ errorText?: string }>('Page.navigate', { url: SLACK_CLIENT_URL });
    if (navigation?.errorText) {
      // The browser can include sensitive URL details in errorText.
      return { ok: false, reason: 'navigation_failed', message: 'Could not open the Slack web client.' };
    }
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
async function readSessionCookie(
  session: CdpSession, workspaceUrl: string
): Promise<({ xoxd: string } & WorkspaceCookie) | null | undefined> {
  try {
    // CDP filters by path. A root query would miss competing API cookies.
    const result = await session.send('Network.getCookies', { urls: [`${workspaceUrl}/api/auth.test`] });
    const found = sessionCookie(result.cookies, workspaceUrl);
    logger.debug('Session cookie {outcome}', {
      method: 'Network.getCookies',
      outcome: found ? 'found' : 'not found',
    });
    if (found == null) return found;
    return { xoxd: found, ...workspaceCookie(result.cookies, workspaceUrl) };
  } catch {
    logger.debug('Session cookie read failed', { method: 'Network.getCookies' });
    return null;
  }
}

// Storage may include a workspace path. Validate the literal authority
// before case folding and never return the path to the host.
const STORAGE_URL = /^(https:\/\/[a-z0-9-]{1,63}(?:\.enterprise)?\.slack\.com)(?::443)?(?:\/[a-z0-9_~-]+)*\/?$/i;
const STORAGE_DOMAIN = /^[a-z0-9-]{1,63}(?:\.enterprise)?$/i;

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
      for (const [key, team] of Object.entries(teams)) {
        if (!team || typeof team !== 'object') continue;
        let url = team.url;
        if ((url === undefined || url === '') && typeof team.domain === 'string') {
          if (!${STORAGE_DOMAIN}.test(team.domain)) continue;
          url = 'https://' + team.domain + '.slack.com';
        }
        if (typeof url !== 'string') continue;
        const origin = ${STORAGE_URL}.exec(url)?.[1];
        if (!origin || origin.toLowerCase() !== target) continue;
        if (match) return 'ambiguous_workspace';
        const keyedId = /^T[A-Z0-9]+$/.test(key) ? key : undefined;
        const id = typeof team.id === 'string' ? team.id : keyedId;
        if (keyedId && keyedId !== id) return 'ambiguous_workspace';
        match = { team, id };
      }
      if (!match) return null;
      const { team, id } = match;
      if (typeof team.token !== 'string' || !/^xoxc-[a-zA-Z0-9-]+$/.test(team.token)) return null;
      let userAgent;
      try { userAgent = navigator.userAgent; } catch {}
      return {
        url: target, token: team.token, id, userAgent,
        name: typeof team.name === 'string' ? team.name : undefined,
      };
    } catch {}
    return null;
  })()`;
}

async function readWorkspaceFromLocalStorage(
  session: CdpSession,
  workspaceUrl: string
): Promise<(CapturedWorkspace & { userAgent?: string }) | 'ambiguous_workspace' | null> {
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
      userAgent: sanitizeUserAgent(team.userAgent),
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

export type BrowserSessionFailure = BrowserLaunchFailure | 'verbose_fetch' | 'invalid_workspace' | 'proxy' | 'devtools_unreachable';

export type BrowserSessionResult =
  | { ok: true; session: CdpSession; lock: AuthLock; closeBrowser: () => Promise<void>; stop: () => Promise<void> }
  | { ok: false; reason: BrowserSessionFailure; message: string };

/**
 * Launch a browser and attach a CDP session to its page target.
 *
 * The IO edge of the capture: everything it composes is covered elsewhere,
 * and every early return releases the browser it already started — a failure
 * here must never strand a window on the user's desktop.
 */
export async function openBrowserSession(
  options: Pick<CaptureOptions, 'workspaceUrl' | 'headless'>
): Promise<BrowserSessionResult> {
  if (!captureOrigin(options?.workspaceUrl)) {
    return { ok: false, reason: 'invalid_workspace', message: 'Select one HTTPS Slack workspace origin.' };
  }
  if (verboseFetchEnabled()) {
    return { ok: false, reason: 'verbose_fetch', message: VERBOSE_FETCH_ERROR };
  }
  try {
    assertNoSlackProxy();
  } catch {
    return { ok: false, reason: 'proxy', message: 'Unset proxy environment variables before automatic login.' };
  }
  const launched = await launchBrowser({ headless: options.headless, startUrl: SLACK_CLIENT_URL });
  if (!launched.ok) return launched;

  try {
    const wsUrl = await waitForPageTarget(launched.port);
    if (!wsUrl) throw new Error('No page target');
    const socket = await connectCdpSocket(wsUrl);
    const session = createCdpSession(socket);

    // Signal reaping lives in `launchBrowser`, registered the moment the child
    // exists — the window between spawn and attach is seconds long and is
    // exactly when a user interrupts, so covering only this point would leave
    // the common case orphaning a signed-in browser.
    let stopped = false;
    const closeBrowser = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;

      // On POSIX, ask Chrome to quit before resorting to signals. Only the browser
      // can reap its own renderer/GPU/utility helpers and release the profile
      // locks — signalling the parent leaves the helpers orphaned, and killing
      // them outright leaves the profile in a state Chrome refuses to reopen.
      // Best effort: if it does not oblige, the launcher still escalates.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Windows taskkill /T needs the live browser PID to identify its helpers.
        if (process.platform === 'win32') return;
        await Promise.race([
          session.send('Browser.close'),
          new Promise((resolve) => { timer = setTimeout(resolve, 5_000); }),
        ]);
      } catch {
        // Browser already gone, or the command is unavailable.
      } finally {
        clearTimeout(timer);
        session.close();
        await launched.closeBrowser();
      }
    };

    const stop = () => closeBrowser().finally(launched.stop);
    return { ok: true, session, lock: launched.lock, closeBrowser, stop };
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

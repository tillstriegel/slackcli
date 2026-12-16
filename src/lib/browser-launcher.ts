/**
 * Locate and launch a local Chromium-family browser with CDP enabled.
 *
 * Used by `auth login-auto` to give the user a real browser to sign into,
 * while exposing a DevTools endpoint the CLI can read tokens from.
 *
 * The browser always runs against a dedicated profile under the slackcli
 * config dir, never the user's own. That is not politeness: since Chrome 136
 * the browser refuses `--remote-debugging-port` when pointed at the default
 * user-data directory, so automating the everyday profile does not work at
 * all. The cost is a one-time sign-in inside the slackcli profile; the
 * profile persists, so later runs need no interaction.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, join, normalize, parse, posix, sep, win32 } from 'node:path';
import { homedir } from 'node:os';
import { getLogger } from '@logtape/logtape';
import { tildify } from './tildify.ts';
import { ensureConfigDir, lockProfile, type AuthLock, type ProfileLock } from './auth-lock.ts';

const logger = getLogger(['slackcli', 'browser-launcher']);

export class BrowserShutdownError extends Error {
  constructor() {
    super('Could not confirm browser shutdown. The profile remains locked. Check the browser before retrying.');
  }
}

export type BrowserLaunchFailure =
  | 'browser_not_found'
  | 'profile_busy'
  | 'invalid_profile'
  | 'invalid_start_url'
  | 'launch_timeout'
  | 'browser_exited';

export type BrowserLaunchResult =
  | {
      ok: true;
      /** Loopback port serving the DevTools HTTP + WebSocket endpoints. */
      port: number;
      lock: AuthLock;
      executable: string;
      /** Close the browser while retaining the lock for credential verification. */
      closeBrowser: () => Promise<void>;
      /** Close and release the profile. Idempotent. */
      stop: () => Promise<void>;
    }
  | { ok: false; reason: BrowserLaunchFailure; message: string };

export interface LaunchOptions {
  headless?: boolean;
  /** Initial URL, so a `page` target exists as soon as we attach. */
  startUrl?: string;
  /** Test seam. Automatic login always uses the dedicated default. */
  profileDir?: string;
  /** Budget for the browser to write DevToolsActivePort. */
  launchTimeoutMs?: number;
  /** Seam for tests; defaults to a real filesystem probe. */
  fileExists?: (path: string) => Promise<boolean>;
}

/** Candidate executables per platform, most-preferred first. */
const BROWSER_PATHS: Record<string, string[]> = {
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  ],
  // Per-user installs come FIRST: on a managed Windows machine the user
  // often lacks the admin rights to install into Program Files, so
  // %LOCALAPPDATA% is the common layout, not the exotic one.
  win32: [
    String.raw`${process.env.LOCALAPPDATA ?? ''}\Google\Chrome\Application\chrome.exe`,
    String.raw`C:\Program Files\Google\Chrome\Application\chrome.exe`,
    String.raw`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
    String.raw`${process.env.LOCALAPPDATA ?? ''}\Microsoft\Edge\Application\msedge.exe`,
    String.raw`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
    String.raw`C:\Program Files\Microsoft\Edge\Application\msedge.exe`,
    String.raw`${process.env.LOCALAPPDATA ?? ''}\Chromium\Application\chrome.exe`,
    String.raw`C:\Program Files\Chromium\Application\chrome.exe`,
    String.raw`${process.env.LOCALAPPDATA ?? ''}\BraveSoftware\Brave-Browser\Application\brave.exe`,
    String.raw`C:\Program Files\BraveSoftware\Brave-Browser\Application\brave.exe`,
    String.raw`C:\Program Files (x86)\BraveSoftware\Brave-Browser\Application\brave.exe`,
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/brave-browser',
  ],
};

/**
 * Bare names to resolve against PATH when no absolute candidate exists.
 * Platform-specific: POSIX names never match on Windows, where the
 * executables carry a `.exe` suffix and are named differently.
 */
const PATH_CANDIDATES: Record<string, string[]> = {
  win32: ['chrome.exe', 'msedge.exe', 'brave.exe', 'chromium.exe'],
  default: [
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'microsoft-edge',
    'brave-browser',
  ],
};

const defaultFileExists = async (path: string): Promise<boolean> => {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function defaultProfileDir(): string {
  // Keep the raw home path until validation. join() would erase traversal.
  return [homedir(), '.config', 'slackcli', 'browser-profile'].join(sep);
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error: any) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Inspect every existing component without following links. Use the same
// normalized absolute path for ownership, the browser argument and deletion.
async function validatedProfilePath(raw: string): Promise<string | null> {
  if (!isAbsolute(raw) || raw.split(sep).includes('..')) return null;
  if (process.platform === 'win32' && (!/^[a-z]:\\/i.test(raw) || raw.includes('/'))) return null;
  const path = normalize(raw);
  const { root } = parse(path);
  if (path === root) return null;
  const target = path.endsWith(sep) ? path.slice(0, -1) : path;
  let current = root;
  for (const part of target.slice(root.length).split(sep)) {
    current = join(current, part);
    const dir = await statIfPresent(current);
    if (!dir) break;
    if (!dir.isDirectory()) return null;
    if (current === target && process.getuid && dir.uid !== process.getuid()) return null;
  }
  return target;
}

/**
 * Resolve a usable browser executable.
 *
 * `SLACKCLI_BROWSER` wins outright so a user with an unusual install (or a
 * browser we do not enumerate) is never blocked by our table.
 */
export async function findBrowser(
  fileExists: (path: string) => Promise<boolean> = defaultFileExists,
  platform: string = process.platform
): Promise<string | null> {
  const platformPath = platform === 'win32' ? win32 : posix;
  const absolute = (path: string) => platform === 'win32'
    ? /^[a-z]:[\\/]/i.test(path)
    : posix.isAbsolute(path);
  const override = process.env.SLACKCLI_BROWSER;
  if (override !== undefined) {
    return absolute(override) && await fileExists(override) ? override : null;
  }

  for (const candidate of BROWSER_PATHS[platform] ?? []) {
    if (absolute(candidate) && await fileExists(candidate)) return candidate;
  }

  // PATH scan covers installs outside the standard prefixes (Nix, Flatpak
  // shims, distro variants, Scoop/Chocolatey on Windows) without hardcoding
  // every layout.
  //
  // Use the path module for the *simulated* platform, not the host's. The
  // top-level `join`/`delimiter` always follow the real host OS, so on a
  // real Windows machine they silently produce backslash paths even when
  // `platform` says 'linux' or 'freebsd' (as the tests do). CI runs on
  // Linux, where the host-OS behavior happens to match posix, so this bug
  // was invisible there and only surfaces on an actual Windows machine.
  const pathDirs = (process.env.PATH ?? '').split(platformPath.delimiter).filter(absolute);
  const names = PATH_CANDIDATES[platform] ?? PATH_CANDIDATES.default;
  for (const name of names) {
    for (const dir of pathDirs) {
      const full = platformPath.join(dir, name);
      if (await fileExists(full)) return full;
    }
  }

  return null;
}

/** Read the port the browser bound, or null while it has not written it yet. */
async function readDevToolsPort(profileDir: string): Promise<number | null> {
  try {
    const contents = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf-8');
    const firstLine = contents.split('\n')[0]?.trim();
    if (!firstLine) return null;
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Discard a profile written in a format this build can no longer read.
 *
 * Only ever touches a directory carrying our own sentinel, so the same
 * ownership rule that guards `clearBrowserProfile` applies here — a profile
 * directory we did not create is left alone even if it looks stale.
 */
export async function resetProfileIfStale(raw: string): Promise<boolean> {
  const target = await validatedProfilePath(raw);
  if (!target || !await statIfPresent(target)) return false;
  const lock = lockProfile(target);
  if (!lock) return false;
  try {
    lock.beginWrite();
    return await resetOwnedProfile(target);
  } finally {
    lock.release();
  }
}

async function resetOwnedProfile(profileDir: string): Promise<boolean> {
  if (!(await isOwnedProfile(profileDir))) return false;
  let sentinel: string;
  try {
    sentinel = await readFile(join(profileDir, PROFILE_SENTINEL), 'utf-8');
  } catch {
    // No sentinel: either a brand-new profile, or one we do not own. Creating
    // is handled by the caller; deleting an unowned directory is never ours.
    return false;
  }

  // Line-exact, not a substring: `includes('v2')` would also match `v20`.
  if (sentinel.split('\n').some((line) => line.trim() === PROFILE_FORMAT)) return false;

  await rm(profileDir, { recursive: true, force: true });
  return true;
}

/**
 * Only http(s) URLs may be handed to the browser as positional argv.
 *
 * Rejects anything that could be read as a switch, plus non-web schemes
 * (`file:`, `javascript:`) that would give a caller-supplied string more
 * reach than opening a page.
 */
export function isSafeStartUrl(candidate: string): boolean {
  if (candidate.startsWith('-')) return false;
  try {
    const { protocol } = new URL(candidate);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/** Whether the browser process has exited or been killed by a signal. Exported for tests. */
export function hasExited(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

// On macOS detached:true creates a new session and can break Chrome's
// Keychain access. Bun's spawn cannot request just setpgid. The system Perl
// helper creates and checks a private group in the same session, then execs
// the browser in place. Never fall back to an ungrouped browser or a shell.
function spawnBrowser(executable: string, args: string[]): ChildProcess {
  if (process.platform !== 'darwin') {
    return spawn(executable, args, { stdio: 'ignore', detached: process.platform !== 'win32' });
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PERL')) delete env[key];
  }
  const launch = 'setpgrp(0,0) && getpgrp(0)==$$ or exit 125; exec {$ARGV[0]} @ARGV or exit 126';
  return spawn('/usr/bin/perl', ['-fe', launch, '--', executable, ...args], {
    stdio: 'ignore', detached: false, env,
  });
}

function posixGroupGone(pid: number | undefined): boolean {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error: any) {
    return error.code === 'ESRCH';
  }
}

// POSIX launches have their own process group. Its ID is the spawned
// child's PID, even after the leader exits. Never search process arguments.
export function signalBrowserTree(
  child: Pick<ChildProcess, 'pid' | 'kill' | 'exitCode' | 'signalCode'>,
  signal: NodeJS.Signals,
  platform = process.platform,
  killGroup: (pid: number, signal: NodeJS.Signals) => void = process.kill,
  taskkill: (pid: number) => { status: number | null; error?: Error; signal?: string | null } =
    (pid) => spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
): boolean {
  if (!child.pid || child.pid <= 1) return false;
  if (platform === 'win32') {
    if (hasExited(child)) return false;
    try {
      const result = taskkill(child.pid);
      return result.status === 0 && !result.error && !result.signal;
    } catch {
      return false;
    }
  }
  if (signal === 'SIGKILL') {
    try {
      killGroup(-child.pid, signal);
      return true;
    } catch (error: any) {
      // The leader may still be starting its group. Target only that child
      // as a fallback, and retain the lock on any error except a missing group.
      if (!hasExited(child)) child.kill(signal);
      return error.code === 'ESRCH';
    }
  }
  if (!hasExited(child)) child.kill(signal);
  return true;
}

/**
 * The browser's argv for this launch, or the refusal to return when the start
 * URL is unsafe. Exported for tests.
 */
export function buildLaunchArgs(
  profileDir: string,
  options: Pick<LaunchOptions, 'headless' | 'startUrl'>
): { ok: true; args: string[] } | Extract<BrowserLaunchResult, { ok: false }> {
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // Slack serves a degraded client to obviously-automated browsers.
    '--disable-blink-features=AutomationControlled',
  ];
  if (options.headless) args.push('--headless=new');
  if (!options.startUrl) return { ok: true, args };
  // Defence in depth against argument injection: a start URL is positional
  // argv, so any value beginning with `-` would be read by the browser as a
  // switch instead. `--proxy-server=...` alone would route the user's entire
  // sign-in through an attacker's host. Callers validate too; this is the
  // last gate before exec, so it must not trust them.
  if (!isSafeStartUrl(options.startUrl)) {
    logger.warn('Refusing an unsupported start URL', { reason: 'invalid_start_url' });
    return {
      ok: false,
      reason: 'invalid_start_url',
      message: 'Refusing to open an unsupported URL.',
    };
  }
  args.push(options.startUrl);
  return { ok: true, args };
}

/**
 * Log fields for a launch. Flags only, with the profile path tildified: the
 * positional start URL is reduced to its origin, since a caller-supplied URL
 * could carry a query.
 */
function launchLogFields(
  args: string[],
  profileDir: string,
  home: string,
  options: Pick<LaunchOptions, 'headless' | 'startUrl'>
): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    args: args
      .filter((arg) => arg !== options.startUrl)
      .map((arg) => (arg.startsWith('--user-data-dir=') ? `--user-data-dir=${tildify(profileDir, home)}` : arg)),
    headless: Boolean(options.headless),
  };
  if (options.startUrl) fields.start_url_origin = new URL(options.startUrl).origin;
  return fields;
}

/**
 * Launch the browser and wait until its DevTools endpoint is addressable.
 *
 * `--remote-debugging-port=0` lets the OS assign a free port, which the
 * browser reports via `DevToolsActivePort`. Binding an explicit port would
 * collide with any other automated browser the user is running.
 */
export async function launchBrowser(
  options: LaunchOptions = {}
): Promise<BrowserLaunchResult> {
  if (process.env.SLACKCLI_BROWSER_PROFILE) {
    return { ok: false, reason: 'invalid_profile', message: 'Unset SLACKCLI_BROWSER_PROFILE. Only the dedicated default profile is supported.' };
  }
  const profileDir = await validatedProfilePath(options.profileDir ?? defaultProfileDir());
  if (!profileDir) {
    return { ok: false, reason: 'invalid_profile', message: 'Use a real profile path without symlinks or traversal.' };
  }
  if (!options.profileDir) await ensureConfigDir();
  const lock = lockProfile(profileDir);
  if (!lock) {
    return { ok: false, reason: 'profile_busy', message: 'The browser profile is locked. Close any other automatic login first.' };
  }
  try {
    const result = await launchLockedBrowser(options, profileDir, lock);
    if (!result.ok) lock.release();
    return result;
  } catch (error) {
    lock.release();
    throw error;
  }
}

async function launchLockedBrowser(
  options: LaunchOptions, profileDir: string, lock: ProfileLock
): Promise<BrowserLaunchResult> {
  const fileExists = options.fileExists ?? defaultFileExists;
  const launchTimeoutMs = options.launchTimeoutMs ?? 30_000;
  const home = homedir();
  const browserSource = process.env.SLACKCLI_BROWSER !== undefined ? 'SLACKCLI_BROWSER' : 'auto-detect';

  const executable = await findBrowser(fileExists);
  if (!executable) {
    logger.warn('No browser found ({source})', {
      source: browserSource,
      platform: process.platform,
      reason: 'browser_not_found',
    });
    return {
      ok: false,
      reason: 'browser_not_found',
      message:
        'No Chrome, Edge, Chromium, or Brave installation found.\n' +
        '   Install one, or set SLACKCLI_BROWSER to the absolute path of a trusted executable.',
    };
  }

  logger.info('Browser resolved: {executable} ({source})', {
    executable: tildify(executable, home),
    source: browserSource,
  });

  lock.beginWrite();
  if (await resetOwnedProfile(profileDir)) {
    logger.info('Discarded a browser profile in an outdated format', {
      profile_dir: tildify(profileDir, home),
    });
  }

  const claim = await claimProfileDir(profileDir);
  if (!claim.ok) {
    logger.warn('Refusing a browser profile slackcli does not own: {profile_dir}', {
      profile_dir: tildify(profileDir, home),
      reason: 'invalid_profile',
    });
    return { ok: false, reason: 'invalid_profile', message: claim.message };
  }
  logger.info('Browser profile {profile_state}: {profile_dir}', {
    profile_dir: tildify(profileDir, home),
    profile_state: claim.created ? 'created' : 'reused',
    source: options.profileDir ? 'option' : 'default',
  });

  // A port file left by a previous run would otherwise be read as this run's
  // port, pointing the session at a browser that is already gone.
  await rm(join(profileDir, 'DevToolsActivePort'), { force: true });
  lock.finishProfileWrite();

  const built = buildLaunchArgs(profileDir, options);
  if (!built.ok) return built;
  const { args } = built;

  logger.info('Launching browser', launchLogFields(args, profileDir, home, options));

  let child: ChildProcess;
  try {
    child = spawnBrowser(executable, args);
    // A missing executable can return a ChildProcess without a PID and
    // emit an asynchronous error. Wait for that result before tracking a tree.
    if (!child.pid) await once(child, 'spawn');
  } catch {
    logger.warn('Browser failed to start', {
      reason: 'browser_not_found',
    });
    return {
      ok: false,
      reason: 'browser_not_found',
      message: process.platform === 'darwin'
        ? 'Cannot start the browser with the macOS process group helper /usr/bin/perl.'
        : 'Failed to start the browser.',
    };
  }

  let exitedEarly = false;
  let windowsTreeStopped: boolean | undefined;
  let signalFailed = false;
  const reap = (): void => {
    if (process.platform === 'win32') {
      // taskkill /T needs a live leader. Never retry against a possibly reused PID.
      windowsTreeStopped ??= !exitedEarly && signalBrowserTree(child, 'SIGKILL');
      return;
    }
    if (!signalBrowserTree(child, 'SIGKILL')) signalFailed = true;
  };

  child.on('exit', () => {
    exitedEarly = true;
  });
  // A later process error does not prove that the browser exited.
  child.on('error', () => {
    logger.warn('Browser process error', { pid: child.pid });
  });

  async function shutdown(): Promise<void> {
    if (process.platform !== 'win32' && !exitedEarly) {
      // Give the POSIX parent time to flush the profile before stopping helpers.
      signalBrowserTree(child, 'SIGTERM');
      for (let i = 0; i < 30 && !exitedEarly; i++) await sleep(100);
    }
    reap();
    if (signalFailed || windowsTreeStopped === false) throw new BrowserShutdownError();
    for (let i = 0; i < 30; i++) {
      if (exitedEarly && (windowsTreeStopped ?? posixGroupGone(child.pid))) {
        lock.browserClosed();
        return;
      }
      await sleep(100);
    }
    throw new BrowserShutdownError();
  }

  let stopping: Promise<void> | undefined;
  const closeBrowser = () => stopping ??= shutdown().catch(() => {
    child.unref?.();
    lock.abandon();
    throw new BrowserShutdownError();
  });
  const stop = () => closeBrowser().then(lock.release);
  lock.browserStarted(reap, stop);

  const launchedAt = Date.now();
  const deadline = launchedAt + launchTimeoutMs;
  while (Date.now() < deadline) {
    const port = await readDevToolsPort(profileDir);
    if (port !== null && !exitedEarly) {
      logger.info('DevTools port {port} discovered in {duration_ms} ms', {
        port,
        duration_ms: Date.now() - launchedAt,
      });
      return { ok: true, port, executable, closeBrowser, stop, lock };
    }
    if (exitedEarly) {
      await stop();
      if (process.platform === 'darwin' && (child.exitCode === 125 || child.exitCode === 126 || !child.pid)) {
        return { ok: false, reason: 'browser_exited', message: 'Cannot start a private browser process group with /usr/bin/perl on macOS.' };
      }
      logger.warn('Browser exited before exposing a DevTools port', {
        exit_code: child.exitCode,
        signal: child.signalCode,
        duration_ms: Date.now() - launchedAt,
        reason: 'browser_exited',
      });
      return {
        ok: false,
        reason: 'browser_exited',
        message:
          'The browser exited before exposing its DevTools endpoint.\n' +
          '   Most often the profile is already open in another slackcli window —\n' +
          '   close it and retry. On a headless machine with no display, add --headless.',
      };
    }
    await sleep(100);
  }

  logger.warn('No DevTools port after {timeout_ms} ms', {
    timeout_ms: launchTimeoutMs,
    reason: 'launch_timeout',
  });
  await stop();
  return {
    ok: false,
    reason: 'launch_timeout',
    message: `The browser did not expose a DevTools endpoint within ${Math.round(
      launchTimeoutMs / 1000
    )}s.`,
  };
}

const PROFILE_SENTINEL = '.slackcli-browser-profile';

/**
 * Bumped when a launch-flag change makes an existing profile unusable.
 *
 * Cookie encryption is the reason this exists. Chrome's key comes from the OS
 * keyring, so any change to how the browser reaches that keyring makes existing
 * cookies undecryptable — the session is unrecoverable and the only honest
 * outcome is one fresh sign-in. Doing that automatically beats failing with
 * "the `d` cookie was not readable" and leaving the user to work out why.
 *
 * v2 briefly used `--use-mock-keychain`; that suppressed a macOS keychain
 * prompt but made Chrome mint a new key per launch, so the saved session never
 * survived a restart. v3 is the revert.
 */
export const PROFILE_FORMAT = 'v3';

export type ClearProfileResult =
  | { cleared: true }
  | { cleared: false; reason: 'absent' | 'not_ours' | 'busy'; path: string };

export async function clearBrowserProfile(raw = defaultProfileDir()): Promise<ClearProfileResult> {
  const target = await validatedProfilePath(raw);
  if (!target) return { cleared: false, reason: 'not_ours', path: raw };
  const parent = await statIfPresent(dirname(target));
  if (!parent) return { cleared: false, reason: 'absent', path: target };
  const lock = lockProfile(target);
  if (!lock) return { cleared: false, reason: 'busy', path: target };
  try {
    lock.beginWrite();
    return await clearOwnedProfile(target);
  } finally {
    lock.release();
  }
}

async function clearOwnedProfile(target: string): Promise<ClearProfileResult> {
  if (!await isOwnedProfile(target)) {
    const exists = await statIfPresent(target);
    return { cleared: false, reason: exists ? 'not_ours' : 'absent', path: target };
  }
  await rm(target, { recursive: true, force: true });
  return { cleared: true };
}

// All workspace mutations share the sibling lock even when the profile is absent.
// Never drop the lock between profile removal and the final credential write.
export async function withAuthLock<T>(action: (lock: AuthLock) => Promise<T>, options: { clearProfile?: boolean } = {}): Promise<T> {
  const profile = defaultProfileDir();
  if (options.clearProfile && !await validatedProfilePath(profile)) {
    throw new Error('Cannot safely clear the browser profile. Check its path before retrying logout.');
  }
  await ensureConfigDir();
  const lock = lockProfile(profile);
  if (!lock) throw new Error('The browser profile is locked. Wait for the other workspace operation to finish and retry.');
  try {
    if (options.clearProfile) {
      lock.beginWrite();
      const target = await validatedProfilePath(profile);
      const result = target && await clearOwnedProfile(target);
      if (!result || (!result.cleared && result.reason !== 'absent')) {
        throw new Error('Cannot safely clear the browser profile. Check its path and ownership before retrying logout.');
      }
    }
    return await action(lock);
  } finally {
    lock.release();
  }
}

async function claimProfileDir(
  profileDir: string
): Promise<{ ok: true; created: boolean } | { ok: false; message: string }> {
  if (await isOwnedProfile(profileDir)) {
    // mkdir's mode only applies on creation, so an existing profile (restored
    // from backup, or made by an older build) could hold a live cookie store
    // with looser bits.
    await chmod(profileDir, 0o700);
    return { ok: true, created: false };
  }

  let existing: string[] | null = null;
  try {
    existing = await readdir(profileDir);
  } catch (error: any) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (existing !== null && existing.length > 0) {
    return {
      ok: false,
      message: 'Refusing a nonempty browser directory that SlackCLI does not own.',
    };
  }

  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  await chmod(profileDir, 0o700);
  await stampSentinel(profileDir);
  return { ok: true, created: true };
}

/** Record ownership and the profile format this build writes. */
async function stampSentinel(profileDir: string): Promise<void> {
  await writeFile(
    join(profileDir, PROFILE_SENTINEL),
    `slackcli browser profile\n${PROFILE_FORMAT}\n`,
    { mode: 0o600, flag: 'wx' }
  );
}

/**
 * Is this a profile directory slackcli created?
 *
 * `lstat`, not `stat`: a symlink pointing at a real profile would otherwise
 * pass the check, and `rm` would unlink the symlink while the credential store
 * it referenced survived — reporting a logout that never happened. The sentinel
 * must be a regular file for the same reason: a *directory* by that name
 * satisfies a mere existence test and would let the guard delete a tree we
 * never created.
 */
async function isOwnedProfile(target: string): Promise<boolean> {
  try {
    const dir = await lstat(target);
    if (!dir.isDirectory()) return false;
    const sentinel = await lstat(join(target, PROFILE_SENTINEL));
    if (!sentinel.isFile() || sentinel.nlink !== 1) return false;
    const marker = await readFile(join(target, PROFILE_SENTINEL), 'utf8');
    return marker.startsWith('slackcli browser profile\n');
  } catch {
    return false;
  }
}

/**
 * Find the page target's WebSocket URL.
 *
 * A fresh profile also reports extension `background_page` targets, so the
 * `page` filter is load-bearing, not defensive.
 */
export async function findPageTarget(port: number): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      verbose: false,
      redirect: 'manual',
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok) {
      logger.warn('DevTools /json/list returned HTTP {http_status}', { port, http_status: response.status });
      return null;
    }
    const targets = (await response.json()) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    logger.debug('DevTools /json/list: {targets} targets, page {page}', {
      port,
      targets: targets.length,
      page: page ? 'found' : 'missing',
    });
    const url = page?.webSocketDebuggerUrl;
    const prefix = `ws://127.0.0.1:${port}/devtools/page/`;
    if (typeof url !== 'string' || !url.startsWith(prefix) || !/^[a-zA-Z0-9_-]+$/.test(url.slice(prefix.length))) return null;
    return url;
  } catch {
    logger.warn('DevTools /json/list failed', { port });
    return null;
  }
}

/** Budget for the initial tab to register after the DevTools port is up. */
const PAGE_TARGET_BUDGET_MS = 5_000;
const PAGE_TARGET_POLL_MS = 100;

export interface WaitForPageTargetOptions {
  /** Overrides the default 5s budget. */
  timeoutMs?: number;
  /** Seams for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Probe seam; defaults to a real /json/list lookup. */
  probe?: (port: number) => Promise<string | null>;
}

/**
 * Poll until a page target is attachable, or the budget runs out.
 *
 * The one-shot lookup above is not sufficient at launch time: Chrome writes
 * DevToolsActivePort the moment the DevTools HTTP server answers, but the
 * initial tab only registers in /json/list a few hundred milliseconds later
 * (measured 2026-09-26: +200–300 ms on a fast Mac, 5/5 launches). A single
 * immediate probe therefore finds nothing and the caller tears down a
 * browser that was about to become attachable — login-auto failing with
 * "exposed no page" while the window flashes open and shut.
 */
export async function waitForPageTarget(
  port: number,
  options: WaitForPageTargetOptions = {}
): Promise<string | null> {
  const sleepFn = options.sleep ?? sleep;
  const now = options.now ?? (() => Date.now());
  const probe = options.probe ?? findPageTarget;
  const deadline = now() + (options.timeoutMs ?? PAGE_TARGET_BUDGET_MS);

  // Probe before checking the deadline: even a zero budget gets one attempt,
  // and an immediate hit returns without sleeping at all.
  while (true) {
    const wsUrl = await probe(port);
    if (wsUrl) return wsUrl;
    if (now() >= deadline) return null;
    await sleepFn(PAGE_TARGET_POLL_MS);
  }
}

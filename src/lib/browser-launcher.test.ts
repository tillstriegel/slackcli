import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { resetSync, type LogRecord } from '@logtape/logtape';
import { configureLogging } from './logger';
import {
  findBrowser,
  findPageTarget,
  defaultProfileDir,
  isSafeStartUrl,
  launchBrowser,
  waitForPageTarget,
  clearBrowserProfile,
  resetProfileIfStale,
  PROFILE_FORMAT,
  hasExited,
  signalBrowserTree,
  buildLaunchArgs,
} from './browser-launcher';

const CHROME_MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const EDGE_MAC = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const CHROME_LINUX = '/usr/bin/google-chrome';

/** Probe that reports only the given paths as present. */
const existsAmong = (present: string[]) => async (path: string) =>
  present.includes(path);

const savedEnv = { ...process.env };

// Start every test from a known environment. Without this the suite inherits
// whatever the developer (or CI) happens to have exported: a machine with
// SLACKCLI_BROWSER set fails nine of these for reasons that have nothing to do
// with the code.
beforeEach(() => {
  delete process.env.SLACKCLI_BROWSER;
  delete process.env.SLACKCLI_BROWSER_PROFILE;
  delete process.env.LOCALAPPDATA;
});

afterEach(() => {
  // PATH is mutated by the PATH-scan case; leaving it set leaks into every
  // later test file in the run (clipboard.ts resolves pbpaste via PATH).
  process.env.PATH = savedEnv.PATH;
  process.env.SLACKCLI_BROWSER = savedEnv.SLACKCLI_BROWSER;
  process.env.SLACKCLI_BROWSER_PROFILE = savedEnv.SLACKCLI_BROWSER_PROFILE;
  process.env.LOCALAPPDATA = savedEnv.LOCALAPPDATA;
  if (savedEnv.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
  if (savedEnv.SLACKCLI_BROWSER === undefined) delete process.env.SLACKCLI_BROWSER;
  if (savedEnv.SLACKCLI_BROWSER_PROFILE === undefined) {
    delete process.env.SLACKCLI_BROWSER_PROFILE;
  }
});

describe('findBrowser', () => {
  it('finds Chrome on macOS', async () => {
    expect(await findBrowser(existsAmong([CHROME_MAC]), 'darwin')).toBe(CHROME_MAC);
  });

  it('prefers Chrome over Edge when both are installed', async () => {
    const found = await findBrowser(existsAmong([CHROME_MAC, EDGE_MAC]), 'darwin');
    expect(found).toBe(CHROME_MAC);
  });

  it('falls back to Edge when Chrome is absent', async () => {
    expect(await findBrowser(existsAmong([EDGE_MAC]), 'darwin')).toBe(EDGE_MAC);
  });

  it('finds Chrome on Linux', async () => {
    expect(await findBrowser(existsAmong([CHROME_LINUX]), 'linux')).toBe(CHROME_LINUX);
  });

  it('returns null when nothing is installed', async () => {
    expect(await findBrowser(existsAmong([]), 'darwin')).toBeNull();
  });

  it('honours SLACKCLI_BROWSER over the built-in table', async () => {
    process.env.SLACKCLI_BROWSER = '/custom/brave';
    const found = await findBrowser(existsAmong(['/custom/brave', CHROME_MAC]), 'darwin');
    expect(found).toBe('/custom/brave');
  });

  it('returns null when SLACKCLI_BROWSER points at nothing, rather than falling back', async () => {
    // Silently ignoring a bad override would hide the user's own typo behind a
    // different browser launching.
    process.env.SLACKCLI_BROWSER = '/nonexistent/browser';
    expect(await findBrowser(existsAmong([CHROME_MAC]), 'darwin')).toBeNull();
  });

  it('refuses empty or relative overrides and relative PATH entries', async () => {
    for (const value of ['', '.', './chrome', 'chrome', '../chrome']) {
      process.env.SLACKCLI_BROWSER = value;
      expect(await findBrowser(async () => true, 'darwin')).toBeNull();
    }
    process.env.SLACKCLI_BROWSER = '\\chrome.exe';
    expect(await findBrowser(async () => true, 'win32')).toBeNull();
    delete process.env.SLACKCLI_BROWSER;
    process.env.PATH = '.:bin::../tools';
    expect(await findBrowser(async candidate => !candidate.startsWith('/'), 'linux')).toBeNull();
  });

  it('resolves a bare executable name from PATH', async () => {
    process.env.PATH = '/opt/bin';
    const found = await findBrowser(existsAmong(['/opt/bin/chromium']), 'freebsd');
    expect(found).toBe('/opt/bin/chromium');
  });
});

// Windows ships a released binary (`build:windows`), and per-user installs
// under %LOCALAPPDATA% are the norm on machines where the user has no admin
// rights — exactly the population most likely to reach for this command.
describe('findBrowser on Windows', () => {
  const LOCALAPPDATA = 'C:\\Users\\dev\\AppData\\Local';
  const PER_USER_CHROME = `${LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`;
  const SYSTEM_CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const BRAVE = 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';

  it('finds a per-user Chrome install', async () => {
    process.env.LOCALAPPDATA = LOCALAPPDATA;
    // Table is built at module load, so this asserts the shape rather than
    // the interpolation; both entries must be present for the case to pass.
    const found = await findBrowser(existsAmong([PER_USER_CHROME, SYSTEM_CHROME]), 'win32');
    expect(found).not.toBeNull();
  });

  it('finds a system-wide Chrome install', async () => {
    expect(await findBrowser(existsAmong([SYSTEM_CHROME]), 'win32')).toBe(SYSTEM_CHROME);
  });

  it('finds Brave when it is the only browser present', async () => {
    expect(await findBrowser(existsAmong([BRAVE]), 'win32')).toBe(BRAVE);
  });

  it('scans PATH for .exe names, not POSIX ones', async () => {
    // The regression this guards: PATH_CANDIDATES previously held only
    // extension-less POSIX names ('google-chrome'), which can never match a
    // Windows executable. findBrowser resolves 'win32' paths with the win32
    // path module regardless of the host OS running the test, so the
    // expected value here is composed with `win32.join`, not the host's
    // `join` — the assertion is about the executable *name*, not about
    // whichever path syntax the test happens to run on.
    const dir = 'C:\\tools\\chrome';
    process.env.PATH = dir;
    const probed: string[] = [];
    const found = await findBrowser(async (p) => {
      probed.push(p);
      return p === win32.join(dir, 'chrome.exe');
    }, 'win32');

    expect(found).toBe(win32.join(dir, 'chrome.exe'));
    expect(probed.some((p) => p.endsWith('.exe'))).toBe(true);
    expect(probed).not.toContain(win32.join(dir, 'google-chrome'));
  });

  it('returns null when no browser is installed', async () => {
    process.env.PATH = '';
    expect(await findBrowser(existsAmong([]), 'win32')).toBeNull();
  });
});

describe('isSafeStartUrl (launcher gate)', () => {
  it('rejects a value that would become a browser switch', () => {
    expect(isSafeStartUrl('--proxy-server=127.0.0.1:9931')).toBe(false);
  });

  it('accepts an https URL', () => {
    expect(isSafeStartUrl('https://app.slack.com/client')).toBe(true);
  });
});

describe('buildLaunchArgs', () => {
  const BASE_ARGS = [
    '--remote-debugging-port=0',
    '--user-data-dir=/p',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
  ];

  it('builds the base flags with no headless flag and no start URL', () => {
    expect(buildLaunchArgs('/p', {})).toEqual({ ok: true, args: BASE_ARGS });
  });

  it('adds --headless=new and appends a safe start URL last', () => {
    expect(buildLaunchArgs('/p', { headless: true, startUrl: 'https://acme.slack.com/' })).toEqual({
      ok: true,
      args: [...BASE_ARGS, '--headless=new', 'https://acme.slack.com/'],
    });
  });

  it.each(['--proxy-server=http://evil', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url'])(
    'refuses the unsafe start URL %p instead of passing it as argv',
    (startUrl) => {
      const result = buildLaunchArgs('/p', { startUrl });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('invalid_start_url');
        expect(result.message).not.toContain(startUrl);
      }
    }
  );
});

describe('hasExited', () => {
  it('is false only while neither an exit code nor a signal is recorded', () => {
    expect(hasExited({ exitCode: null, signalCode: null })).toBe(false);
    expect(hasExited({ exitCode: 0, signalCode: null })).toBe(true);
    expect(hasExited({ exitCode: null, signalCode: 'SIGTERM' })).toBe(true);
  });
});

describe('signalBrowserTree', () => {
  it('only targets the spawned group, including after its leader exits', () => {
    const signals: unknown[] = [];
    const child = { pid: 42, exitCode: null, signalCode: null,
      kill(signal?: string | number) { signals.push(signal); return true; } };
    const group = (pid: number, signal?: string | number) => { signals.push([pid, signal]); return true; };
    signalBrowserTree(child, 'SIGTERM', 'darwin', group);
    signalBrowserTree({ ...child, exitCode: 0 }, 'SIGKILL', 'linux', group);
    signalBrowserTree({ ...child, pid: undefined }, 'SIGKILL', 'linux', group);
    expect(signals).toEqual(['SIGTERM', [-42, 'SIGKILL']]);
  });

  it('only treats a missing group as a harmless signal failure', () => {
    const child = { pid: 42, exitCode: 0, signalCode: null, kill: () => true };
    for (const code of ['ESRCH', 'EPERM', 'EINVAL', undefined]) {
      const deny = () => { throw Object.assign(new Error('Cannot signal group'), { code }); };
      expect(signalBrowserTree(child, 'SIGKILL', 'linux', deny)).toBe(code === 'ESRCH');
    }
  });

  it('does not pass the PID of a dead Windows process to taskkill', () => {
    const pids: number[] = [];
    const taskkill = (pid: number) => { pids.push(pid); return { status: 0 }; };
    const child = { pid: 42, exitCode: null, signalCode: null, kill: () => true };
    signalBrowserTree(child, 'SIGKILL', 'win32', undefined, taskkill);
    signalBrowserTree({ ...child, exitCode: 0 }, 'SIGKILL', 'win32', undefined, taskkill);
    expect(pids).toEqual([42]);
  });
});

describe('launchBrowser', () => {
  it('refuses to exec a start URL that would be read as a switch', async () => {
    // SLACKCLI_BROWSER rather than a path from the platform table: the table is
    // per-OS, so a macOS path resolves to nothing on the Linux CI runner and
    // the run fails at browser_not_found before it ever reaches the URL check.
    const fakeBrowser = join(tmpdir(), 'slackcli-fake-browser');
    process.env.SLACKCLI_BROWSER = fakeBrowser;
    const result = await launchBrowser({
      startUrl: '--proxy-server=127.0.0.1:9931',
      fileExists: existsAmong([fakeBrowser]),
      profileDir: join(tmpdir(), `slackcli-launch-guard-${Math.random().toString(36).slice(2)}`),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Its own reason, not browser_not_found — the command layer branches on
    // that one to suggest installing a browser, which is unhelpful advice when
    // the real problem is the URL.
    expect(result.reason).toBe('invalid_start_url');
    expect(result.message).toContain('Refusing to open an unsupported URL');
  });

  it('reports browser_not_found when nothing resolves', async () => {
    process.env.SLACKCLI_BROWSER = join(tmpdir(), 'slackcli-nonexistent-browser');
    const result = await launchBrowser({
      fileExists: existsAmong([]),
      profileDir: join(tmpdir(), 'slackcli-launch-missing-test'),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('browser_not_found');
  });
});

describe('waitForPageTarget', () => {
  const PAGE = 'ws://127.0.0.1:1234/devtools/page/ABC';

  /** Fake clock where sleeping advances time. */
  const fakeTiming = () => {
    let now = 0;
    const sleeps: number[] = [];
    return {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
      sleeps,
    };
  };

  it('returns an immediately-available page target without polling', async () => {
    const timing = fakeTiming();
    let probes = 0;
    const wsUrl = await waitForPageTarget(1234, {
      ...timing,
      probe: async () => {
        probes++;
        return PAGE;
      },
    });

    expect(wsUrl).toBe(PAGE);
    expect(probes).toBe(1);
    expect(timing.sleeps).toHaveLength(0);
  });

  it('keeps polling when the page target registers late', async () => {
    // The launch race this exists for: Chrome answers on the DevTools port a
    // few hundred ms before the initial tab appears in /json/list, so the
    // first probes come back empty.
    const timing = fakeTiming();
    let probes = 0;
    const wsUrl = await waitForPageTarget(1234, {
      ...timing,
      probe: async () => {
        probes++;
        return probes >= 3 ? PAGE : null;
      },
    });

    expect(wsUrl).toBe(PAGE);
    expect(probes).toBe(3);
    expect(timing.sleeps).toEqual([100, 100]);
  });

  it('gives up with null once the budget expires', async () => {
    const timing = fakeTiming();
    let probes = 0;
    const wsUrl = await waitForPageTarget(1234, {
      ...timing,
      timeoutMs: 200,
      probe: async () => {
        probes++;
        return null;
      },
    });

    expect(wsUrl).toBeNull();
    // Probes at t=0, 100, 200: the attempt at the deadline still runs, then
    // the loop exits without another sleep.
    expect(probes).toBe(3);
    expect(timing.sleeps).toEqual([100, 100]);
  });

  it('always probes at least once, even with a zero budget', async () => {
    const timing = fakeTiming();
    let probes = 0;
    const wsUrl = await waitForPageTarget(1234, {
      ...timing,
      timeoutMs: 0,
      probe: async () => {
        probes++;
        return null;
      },
    });

    expect(wsUrl).toBeNull();
    expect(probes).toBe(1);
    expect(timing.sleeps).toHaveLength(0);
  });
});

describe('clearBrowserProfile', () => {
  const scratch = () => join(tmpdir(), `slackcli-clear-test-${Math.random().toString(36).slice(2)}`);

  it('deletes a profile slackcli created', async () => {
    const dir = scratch();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '.slackcli-browser-profile'), 'slackcli browser profile\n');
    await writeFile(join(dir, 'Cookies'), 'session');

    const result = await clearBrowserProfile(dir);

    expect(result.cleared).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('refuses to delete a directory it did not create', async () => {
    const dir = scratch();
    await mkdir(join(dir, 'irreplaceable'), { recursive: true });
    await writeFile(join(dir, 'irreplaceable', 'photos.jpg'), 'precious');

    const result = await clearBrowserProfile(dir);

    expect(result.cleared).toBe(false);
    if (result.cleared) return;
    expect(result.reason).toBe('not_ours');
    expect(existsSync(join(dir, 'irreplaceable', 'photos.jpg'))).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });

  it('reports absent rather than failing when there is no profile', async () => {
    const result = await clearBrowserProfile(scratch());

    expect(result.cleared).toBe(false);
    if (result.cleared) return;
    expect(result.reason).toBe('absent');
  });

  // A stat-based check follows the symlink and passes, then `rm` unlinks the
  // link while the real credential store survives — a logout that reports
  // success but leaves a signed-in profile behind.
  it('refuses a symlink pointing at a real profile', async () => {
    const real = scratch();
    const link = scratch();
    await mkdir(real, { recursive: true });
    await writeFile(join(real, '.slackcli-browser-profile'), `slackcli browser profile\n${PROFILE_FORMAT}\n`);
    await writeFile(join(real, 'Cookies'), 'live session');
    await symlink(real, link);

    const result = await clearBrowserProfile(link);

    expect(result.cleared).toBe(false);
    expect(existsSync(join(real, 'Cookies'))).toBe(true);

    await rm(link, { force: true });
    await rm(real, { recursive: true, force: true });
  });

  // A *directory* named like the sentinel satisfies a mere existence test, so
  // the ownership guard would delete a tree slackcli never created.
  it('refuses when the sentinel is a directory rather than a file', async () => {
    const dir = scratch();
    await mkdir(join(dir, '.slackcli-browser-profile'), { recursive: true });
    await writeFile(join(dir, 'important.txt'), 'not ours');

    const result = await clearBrowserProfile(dir);

    expect(result.cleared).toBe(false);
    expect(existsSync(join(dir, 'important.txt'))).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });
});

describe('resetProfileIfStale', () => {
  const scratch = () => join(tmpdir(), `slackcli-stale-test-${Math.random().toString(36).slice(2)}`);

  it('discards a profile written in an older format', async () => {
    // v1 profiles encrypted cookies with the OS keyring key; the mock keyring
    // cannot decrypt them, so the session is unrecoverable and the profile is
    // worse than useless — it fails with a confusing "cookie not readable".
    const dir = scratch();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '.slackcli-browser-profile'), 'slackcli browser profile\n');
    await writeFile(join(dir, 'Cookies'), 'undecryptable');

    expect(await resetProfileIfStale(dir)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('keeps a profile in the current format', async () => {
    const dir = scratch();
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, '.slackcli-browser-profile'),
      `slackcli browser profile\n${PROFILE_FORMAT}\n`
    );

    expect(await resetProfileIfStale(dir)).toBe(false);
    expect(existsSync(dir)).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });

  it('never deletes a directory without our sentinel', async () => {
    const dir = scratch();
    await mkdir(join(dir, 'nested'), { recursive: true });
    await writeFile(join(dir, 'nested', 'photo.jpg'), 'precious');

    expect(await resetProfileIfStale(dir)).toBe(false);
    expect(existsSync(join(dir, 'nested', 'photo.jpg'))).toBe(true);

    await rm(dir, { recursive: true, force: true });
  });

  it('is a no-op when the profile does not exist yet', async () => {
    expect(await resetProfileIfStale(scratch())).toBe(false);
  });
});

describe('defaultProfileDir', () => {
  it('is a dedicated slackcli directory, never the browser default', () => {
    delete process.env.SLACKCLI_BROWSER_PROFILE;
    const dir = defaultProfileDir();
    expect(dir).toContain('slackcli');
    expect(dir).toContain('browser-profile');
  });

  it('ignores SLACKCLI_BROWSER_PROFILE for cleanup', () => {
    process.env.SLACKCLI_BROWSER_PROFILE = '/tmp/custom-profile';
    expect(defaultProfileDir()).not.toBe('/tmp/custom-profile');
  });
});

// A real launch against a stand-in "browser" that exits at once: the path a
// broken or mismatched install takes. POSIX-only, since it execs a shell script.
describe.skipIf(process.platform === 'win32')('launchBrowser logging', () => {
  let dir: string;
  let records: LogRecord[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'slackcli-launch-log-'));
    const browser = join(dir, 'fake-browser');
    await writeFile(browser, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    process.env.SLACKCLI_BROWSER = browser;
    records = [];
    configureLogging({ level: 'trace', verbose: false, sinks: { capture: (r) => records.push(r) } });
  });

  afterEach(async () => {
    resetSync();
    await rm(dir, { recursive: true, force: true });
  });

  const find = (text: string) => records.find((r) => r.message.join('').includes(text));

  it('rejects symlink ancestors and traversal before launch, reset or deletion', async () => {
    const target = join(dir, 'target');
    await mkdir(join(target, 'nested'), { recursive: true });
    await symlink(join(target, 'nested'), join(dir, 'link'));
    for (const root of [dir, target, join(target, 'nested')]) {
      await mkdir(join(root, 'profile'));
      await writeFile(join(root, 'profile', '.slackcli-browser-profile'), 'slackcli browser profile\nv1\n');
      await writeFile(join(root, 'profile', 'keep'), 'dummy');
    }
    for (const profileDir of [dir + '/link/profile', dir + '/link/../profile', dir + '/target/../profile']) {
      expect(await clearBrowserProfile(profileDir)).toMatchObject({ cleared: false });
      expect(await resetProfileIfStale(profileDir)).toBe(false);
      expect(await launchBrowser({ profileDir })).toMatchObject({ ok: false });
      expect(find('Launching browser')).toBeUndefined();
    }
    for (const root of [dir, target, join(target, 'nested')]) {
      expect(existsSync(join(root, 'profile', 'keep'))).toBe(true);
    }
  });

  it('excludes a second launch and logout while the profile is in use', async () => {
    const profileDir = join(dir, 'busy profile');
    await writeFile(process.env.SLACKCLI_BROWSER!, '#!/bin/sh\necho 1234 > "${2#--user-data-dir=}/DevToolsActivePort"\nexec sleep 10\n');
    const first = await launchBrowser({ profileDir, launchTimeoutMs: 1200 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    try {
      const second = await launchBrowser({ profileDir, launchTimeoutMs: 1200 });
      if (second.ok) await second.stop();
      expect(second.ok).toBe(false);
      expect(await clearBrowserProfile(profileDir)).toMatchObject({ cleared: false, reason: 'busy' });
      expect(existsSync(join(profileDir, 'DevToolsActivePort'))).toBe(true);
    } finally {
      await first.stop();
    }
    expect(await clearBrowserProfile(profileDir)).toEqual({ cleared: true });
  });

  it('rejects directories and non-executable browser overrides', async () => {
    const file = join(dir, 'untrusted');
    await writeFile(file, 'exit 1', { mode: 0o600 });
    for (const path of [dir, file]) {
      process.env.SLACKCLI_BROWSER = path;
      expect(await findBrowser()).toBeNull();
    }
  });

  it.skipIf(process.platform !== 'darwin')('keeps the login session and isolates the macOS group', async () => {
    const { dlopen } = await import('bun:ffi');
    const libc = dlopen('/usr/lib/libSystem.B.dylib', {
      getpgid: { args: ['i32'], returns: 'i32' },
      getsid: { args: ['i32'], returns: 'i32' },
    });
    const profileDir = join(dir, 'session');
    await writeFile(process.env.SLACKCLI_BROWSER!, [
      '#!/bin/sh',
      'echo $$ > "${2#--user-data-dir=}/pid"',
      'echo 1234 > "${2#--user-data-dir=}/DevToolsActivePort"',
      'exec sleep 10',
    ].join('\n'));
    const result = await launchBrowser({ profileDir, launchTimeoutMs: 1200 });
    try {
      expect(result.ok).toBe(true);
      const pid = Number(await Bun.file(join(profileDir, 'pid')).text());
      expect(libc.symbols.getsid(pid)).toBe(libc.symbols.getsid(0));
      expect(libc.symbols.getpgid(pid)).toBe(pid);
      expect(libc.symbols.getpgid(pid)).not.toBe(libc.symbols.getpgid(0));
    } finally {
      if (result.ok) await result.stop();
      libc.close();
    }
  });

  it('keeps the lock if group shutdown cannot be verified', async () => {
    const profileDir = join(dir, 'unverified');
    const kill = process.kill;
    try {
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 0) throw Object.assign(new Error('Probe denied'), { code: 'EPERM' });
        return kill(pid, signal);
      };
      await expect(launchBrowser({ profileDir, launchTimeoutMs: 1200 })).rejects.toThrow('remains locked');
      expect(existsSync(profileDir + '.lock')).toBe(true);
    } finally {
      process.kill = kill;
    }
  }, 8000);

  for (const denied of [true, false]) {
    it('retains the Linux lock on interrupt with a surviving helper and signal denied=' + denied, async () => {
      const profileDir = join(dir, 'survivor');
      await writeFile(process.env.SLACKCLI_BROWSER!, [
        '#!/bin/sh',
        'sleep 15 &',
        'echo $! > "${2#--user-data-dir=}/helper"',
        'echo 1234 > "${2#--user-data-dir=}/DevToolsActivePort"',
        'wait',
      ].join('\n'));
      // Use the host group setup. Select the Linux shutdown path only inside
      // the subprocess, and simulate either EPERM or an ineffective SIGKILL.
      const launcher = Bun.spawn([process.execPath, '-e', `
        import { launchBrowser } from ${JSON.stringify(join(import.meta.dir, 'browser-launcher.ts'))};
        const result = await launchBrowser({ profileDir: ${JSON.stringify(profileDir)}, launchTimeoutMs: 1200 });
        if (!result.ok) throw new Error(result.reason);
        Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
        const kill = process.kill;
        process.kill = (pid, signal) => {
          if (pid < 0 && signal === 'SIGKILL') {
            if (${denied}) throw Object.assign(new Error('Denied'), { code: 'EPERM' });
            return true;
          }
          return kill(pid, signal);
        };
        await Bun.write('ready', 'yes');
        await Bun.sleep(6000);
        await result.stop();
      `], {
        cwd: dir, stderr: 'pipe',
        env: { HOME: dir, TMPDIR: dir, SLACKCLI_BROWSER: process.env.SLACKCLI_BROWSER, PATH: '/usr/bin:/bin' },
      });
      try {
        for (let i = 0; i < 200 && !existsSync(join(dir, 'ready')); i++) await Bun.sleep(10);
        expect(existsSync(join(dir, 'ready'))).toBe(true);
        launcher.kill('SIGTERM');
        expect(await launcher.exited).toBe(143);
        expect(await new Response(launcher.stderr).text()).toContain('remains locked');
        expect(process.kill(Number(await Bun.file(join(profileDir, 'helper')).text()), 0)).toBe(true);
        expect(existsSync(profileDir + '.lock')).toBe(true);
      } finally {
        if (launcher.exitCode === null && !launcher.signalCode) launcher.kill();
        await launcher.exited;
        const file = Bun.file(join(profileDir, 'helper'));
        if (await file.exists()) {
          const helper = Number(await file.text());
          if (Number.isSafeInteger(helper) && helper > 1) process.kill(helper, 'SIGKILL');
        }
      }
    }, 10000);
  }

  it('stops its own helpers but leaves a process with a space-suffixed profile alive', async () => {
    const profileDir = join(dir, 'a profile');
    const executable = process.env.SLACKCLI_BROWSER!;
    await writeFile(executable, [
      '#!/bin/sh',
      'sleep 15 &',
      'echo $! > "${2#--user-data-dir=}/helper"',
      'echo 1234 > "${2#--user-data-dir=}/DevToolsActivePort"',
      'wait',
    ].join('\n'));
    const unrelated = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 15000)', '--',
      '--user-data-dir=' + profileDir + ' backup']);
    try {
      const first = await launchBrowser({ profileDir, launchTimeoutMs: 1200 });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const helper = Number(await Bun.file(join(profileDir, 'helper')).text());
      await first.stop();
      await first.stop();
      await Bun.sleep(100);
      expect(unrelated.exitCode).toBeNull();
      expect(unrelated.signalCode).toBeNull();
      expect(process.kill(unrelated.pid, 0)).toBe(true);
      expect(() => process.kill(helper, 0)).toThrow();
    } finally {
      unrelated.kill();
      await unrelated.exited;
    }
  });

  it('records the browser, the profile, the launch flags and why it failed', async () => {
    const profileDir = join(dir, 'profile');
    const result = await launchBrowser({
      profileDir,
      startUrl: 'https://acme.slack.com/?redir=secret-value',
      launchTimeoutMs: 10_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('browser_exited');

    expect(find('Browser resolved')?.properties).toMatchObject({
      executable: join(dir, 'fake-browser'),
      source: 'SLACKCLI_BROWSER',
    });
    expect(find('Browser profile')?.properties).toMatchObject({
      profile_dir: profileDir,
      profile_state: 'created',
      source: 'option',
    });
    const launch = find('Launching browser');
    expect(launch?.properties.args).toContain(`--user-data-dir=${profileDir}`);
    expect(launch?.properties.start_url_origin).toBe('https://acme.slack.com');
    const exited = find('exited before exposing');
    expect(exited?.level).toBe('warning');
    expect(exited?.properties).toMatchObject({ reason: 'browser_exited', exit_code: 3 });

    // The start URL's path and query never reach the log.
    const output = JSON.stringify(records.map((r) => [r.message, r.properties]));
    expect(output).not.toContain('secret-value');
  });

  it('records a reused profile on the second launch', async () => {
    const profileDir = join(dir, 'profile');
    await launchBrowser({ profileDir, launchTimeoutMs: 10_000 });
    records.length = 0;

    await launchBrowser({ profileDir, launchTimeoutMs: 10_000 });

    expect(find('Browser profile')?.properties.profile_state).toBe('reused');
  });

  it('records browser_not_found with where it looked', async () => {
    process.env.SLACKCLI_BROWSER = join(dir, 'missing');
    const result = await launchBrowser({ profileDir: join(dir, 'profile') });

    expect(result.ok).toBe(false);
    expect(find('No browser found')?.properties).toMatchObject({
      source: 'SLACKCLI_BROWSER',
      reason: 'browser_not_found',
    });
  });

  it('records a refused profile directory without the directory contents', async () => {
    const profileDir = join(dir, 'someone-elses-profile');
    await mkdir(profileDir);
    await writeFile(join(profileDir, 'Cookies'), 'not ours');

    const result = await launchBrowser({ profileDir });

    expect(result.ok).toBe(false);
    expect(find('does not own')?.level).toBe('warning');
  });
});

it('only accepts a page WebSocket on the discovered loopback port', async () => {
  const original = globalThis.fetch;
  try {
    for (const url of [
      'ws://outside.example/devtools/page/ABC',
      'ws://127.0.0.1:1235/devtools/page/ABC',
      'ws://127.0.0.1:1234/devtools/page/ABC?private',
    ]) {
      globalThis.fetch = (async () => Response.json([{ type: 'page', webSocketDebuggerUrl: url }])) as unknown as typeof fetch;
      expect(await findPageTarget(1234)).toBeNull();
    }
  } finally { globalThis.fetch = original; }
});

// Keep platform changes, signal handlers and built-in module mocks in a child.
describe('browser profile lifecycle', () => {
  let dir: string;
  let profile: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'slackcli-lifecycle-'));
    profile = join(dir, 'profile');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  function run(script: string) {
    return Bun.spawnSync([process.execPath, '-e', `
      import { mock } from 'bun:test';
      import * as processes from 'node:child_process';
      import { join } from 'node:path';
      const profile = ${JSON.stringify(profile)};
      const launcher = ${JSON.stringify(join(import.meta.dir, 'browser-launcher.ts'))};
      const options = { profileDir: profile, launchTimeoutMs: 500, fileExists: async () => true };
      ${script}
    `], {
      cwd: dir,
      env: {
        HOME: dir, USERPROFILE: dir, TMPDIR: dir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
        SLACKCLI_BROWSER: join(dir, 'missing-browser'),
      },
    });
  }

  it('allows a retry after an asynchronous spawn error without a PID', () => {
    const result = run(`
      // Bypass the macOS Perl wrapper so spawn itself receives the missing path.
      if (process.platform === 'darwin') Object.defineProperty(process, 'platform', { value: 'linux' });
      const { launchBrowser } = await import(launcher);
      for (let i = 0; i < 2; i++) console.log((await launchBrowser(options)).reason);
    `);
    expect(result.stderr.toString()).toBe('');
    expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual(['browser_not_found', 'browser_not_found']);
    expect(existsSync(profile + '.lock')).toBe(false);
  });

  for (const scenario of ['success', 'denied', 'missing', 'throws', 'already exited', 'no exit']) {
    it('checks Windows tree shutdown with a fake child and taskkill: ' + scenario, () => {
      const result = run(`
        import { EventEmitter } from 'node:events';
        import { writeFileSync } from 'node:fs';
        const scenario = ${JSON.stringify(scenario)};
        const child = Object.assign(new EventEmitter(), { pid: 4294967295, exitCode: null, signalCode: null });
        function exit() { child.exitCode = 0; child.emit('exit', 0); }
        mock.module('node:child_process', () => ({
          ...processes,
          spawn() {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            if (scenario === 'already exited') queueMicrotask(exit);
            else writeFileSync(join(profile, 'DevToolsActivePort'), '1234');
            return child;
          },
          spawnSync(command, args) {
            console.log(command, ...args);
            if (scenario !== 'no exit') exit(); // Even a failed taskkill can coincide with leader exit.
            if (scenario === 'throws') throw new Error('taskkill failed');
            if (scenario === 'missing') return { status: null, error: new Error('ENOENT') };
            return { status: scenario === 'denied' ? 1 : 0 };
          },
        }));
        const { launchBrowser, BrowserShutdownError } = await import(launcher);
        // Exercise session shutdown too. A graceful CDP quit would lose the live tree root.
        mock.module(launcher, () => ({
          launchBrowser: () => launchBrowser(options),
          waitForPageTarget: async () => 'fake',
        }));
        mock.module(${JSON.stringify(join(import.meta.dir, 'cdp-client.ts'))}, () => ({
          connectCdpSocket: async () => ({}),
          createCdpSession: () => ({ close() {}, async send(method) { console.log(method); exit(); } }),
        }));
        const { openBrowserSession } = await import(${JSON.stringify(join(import.meta.dir, 'browser-auth.ts'))});
        try {
          const browser = await openBrowserSession({ workspaceUrl: 'https://alpha.slack.com' });
          if (browser.ok) await browser.stop();
          console.log('released');
        } catch (error) {
          if (!(error instanceof BrowserShutdownError)) throw error;
          console.log('retained');
        }
      `);
      expect(result.stderr.toString()).toBe('');
      const calls = scenario === 'already exited' ? [] : ['taskkill /pid 4294967295 /T /F'];
      expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual([
        ...calls, scenario === 'success' ? 'released' : 'retained',
      ]);
      expect(existsSync(profile + '.lock')).toBe(scenario !== 'success');
    });
  }

  for (const stage of ['launch reset', 'standalone reset', 'clear', 'sentinel']) {
    it.skipIf(process.platform === 'win32')('defers SIGTERM during ' + stage + ' and never spawns', async () => {
      const marker = join(profile, '.slackcli-browser-profile');
      if (stage !== 'sentinel') {
        await mkdir(profile);
        await writeFile(marker, 'slackcli browser profile\nv1\n');
        await writeFile(join(profile, 'stale'), 'dummy');
      }
      const result = run(`
        import * as fs from 'node:fs/promises';
        import { existsSync, writeFileSync } from 'node:fs';
        const original = { ...fs };
        const marker = ${JSON.stringify(marker)};
        const stage = ${JSON.stringify(stage)};
        async function interrupt() {
          const delivered = new Promise(resolve => process.once('SIGTERM', resolve));
          process.kill(process.pid, 'SIGTERM');
          await delivered;
          if (!existsSync(profile + '.lock')) throw new Error('Unlocked during mutation');
          writeFileSync('deferred', 'yes');
        }
        mock.module('node:fs/promises', () => ({
          ...original,
          async rm(path, options) {
            if (path === profile) {
              await original.rm(marker);
              await interrupt();
            }
            return original.rm(path, options);
          },
          async writeFile(path, data, options) {
            if (path !== marker || stage !== 'sentinel') return original.writeFile(path, data, options);
            await original.writeFile(path, data.slice(0, 3), options);
            await interrupt();
            await original.appendFile(path, data.slice(3));
          },
        }));
        mock.module('node:child_process', () => ({
          ...processes,
          spawn() { writeFileSync('spawned', 'yes'); throw new Error('Unexpected spawn'); },
          spawnSync() { throw new Error('Unexpected taskkill'); },
        }));
        const api = await import(launcher);
        if (stage === 'standalone reset') await api.resetProfileIfStale(profile);
        else if (stage === 'clear') await api.clearBrowserProfile(profile);
        else await api.launchBrowser(options);
      `);
      expect(result.exitCode).toBe(143);
      expect(existsSync(join(dir, 'deferred'))).toBe(true);
      expect(existsSync(join(dir, 'spawned'))).toBe(false);
      expect(existsSync(profile + '.lock')).toBe(false);
      expect(existsSync(join(profile, 'stale'))).toBe(false);
      if (stage === 'sentinel' || stage === 'launch reset') {
        expect(await Bun.file(marker).text()).toBe(`slackcli browser profile\n${PROFILE_FORMAT}\n`);
        expect(await clearBrowserProfile(profile)).toEqual({ cleared: true });
      } else {
        expect(existsSync(profile)).toBe(false);
      }
    });
  }
});

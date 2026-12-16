import { constants, mkdirSync, rmdirSync } from 'node:fs';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { constants as osConstants, homedir } from 'node:os';
import { join } from 'node:path';

export const CONFIG_DIR = join(homedir(), '.config', 'slackcli');

// Refuse symlinked config paths rather than write credentials through them.
export async function ensureConfigDir(): Promise<void> {
  const parent = join(homedir(), '.config');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await lstat(parent)).isDirectory()) throw new Error('Config parent must be a real directory');
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const directory = await lstat(CONFIG_DIR);
  if (!directory.isDirectory() || (process.getuid && directory.uid !== process.getuid())) {
    throw new Error('Config path must be an owner-controlled real directory');
  }
  if (process.platform === 'win32') { await chmod(CONFIG_DIR, 0o700); return; }
  const handle = await open(CONFIG_DIR, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isDirectory()) throw new Error('Config path must be a real directory');
    await handle.chmod(0o700);
  } finally { await handle.close(); }
}

const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

// Login passes this capability to the writer after verification. Reacquiring
// the same directory lock there would make every login fail.
export interface AuthLock {
  beginWrite(): void;
}

export interface ProfileLock extends AuthLock {
  finishProfileWrite(): void;
  browserStarted(reap: () => void, stop: () => Promise<void>): void;
  browserClosed(): void;
  release(): void;
  abandon(): void;
}

// Never steal an existing lock. After SIGKILL a browser can still be active.
export function lockProfile(target: string): ProfileLock | null {
  const path = target + '.lock';
  let held = false;
  let writing = false;
  let interrupted: number | undefined;
  let browser: { reap: () => void; stop: () => Promise<void> } | undefined;

  function abandon() {
    held = false;
    process.off('exit', onExit);
    for (const signal of signals) process.off(signal, onSignal);
  }

  function release() {
    if (!held || browser) return;
    rmdirSync(path);
    abandon();
    if (interrupted) process.exit(interrupted);
  }

  function onExit() {
    // Synchronous exit cannot wait for child shutdown. Leave the lock in place.
    if (browser) browser.reap();
    else if (!writing) release();
  }

  function onSignal(signal: NodeJS.Signals) {
    if (interrupted) return;
    interrupted = 128 + osConstants.signals[signal];
    // Let profile mutations and workspace read-modify-writes finish.
    if (writing) return;
    if (!browser) return release();
    browser.reap();
    void browser.stop().catch(() => {
      console.error('Could not confirm browser shutdown. The profile remains locked.');
      process.exit(interrupted);
    });
  }

  process.once('exit', onExit);
  for (const signal of signals) process.on(signal, onSignal);
  try {
    mkdirSync(path, { mode: 0o700 });
    held = true;
  } catch (error: any) {
    abandon();
    if (error.code === 'EEXIST') return null;
    throw error;
  }

  return {
    browserStarted(reap, stop) { browser = { reap, stop }; },
    browserClosed() { browser = undefined; },
    beginWrite() {
      if (!held || browser || (interrupted && !writing)) throw new Error('Workspace lock unavailable.');
      writing = true;
    },
    finishProfileWrite() {
      writing = false;
      // The launcher's error path releases the lock and exits with the signal code.
      if (interrupted) throw new Error('Browser launch interrupted.');
    },
    release,
    abandon,
  };
}

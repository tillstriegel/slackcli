import { afterEach, beforeEach, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockProfile } from './auth-lock.ts';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'auth-lock-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it('refuses writes while the browser is active or the lock has been released', () => {
  const profile = join(home, 'profile');
  const lock = lockProfile(profile)!;
  try {
    lock.browserStarted(() => {}, async () => {});
    lock.release();
    expect(lockProfile(profile)).toBeNull();
    expect(() => lock.beginWrite()).toThrow('lock');
    lock.browserClosed();
    lock.beginWrite();
  } finally {
    lock.release();
  }
  expect(() => lock.beginWrite()).toThrow('lock');
  expect(existsSync(profile + '.lock')).toBe(false);
});

for (const writing of [false, true]) {
  it.skipIf(process.platform === 'win32')('handles SIGTERM with the lock held and writing=' + writing, async () => {
    const child = Bun.spawn([process.execPath, '-e', `
      import { lockProfile } from ${JSON.stringify(join(import.meta.dir, 'auth-lock.ts'))};
      const lock = lockProfile('profile');
      if (${writing}) lock.beginWrite();
      await Bun.write('ready', 'yes');
      for (let i = 0; i < 300 && !await Bun.file('resume').exists(); i++) await Bun.sleep(10);
      await Bun.write('finished', 'yes');
      lock.release();
    `], { cwd: home, env: { HOME: home, TMPDIR: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' } });
    try {
      for (let i = 0; i < 150 && !existsSync(join(home, 'ready')); i++) await Bun.sleep(10);
      expect(existsSync(join(home, 'ready'))).toBe(true);
      child.kill('SIGTERM');
      if (writing) {
        await Bun.sleep(100);
        expect(existsSync(join(home, 'profile.lock'))).toBe(true);
        await writeFile(join(home, 'resume'), 'yes');
      }
      expect(await child.exited).toBe(143);
      expect(existsSync(join(home, 'profile.lock'))).toBe(false);
      expect(existsSync(join(home, 'finished'))).toBe(writing);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await child.exited;
    }
  });
}

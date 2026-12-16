import { afterEach, beforeEach, expect, it } from 'bun:test';
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { readWorkspacesFile } from './workspaces.ts';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'slackcli-storage-private-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
const modulePath = join(import.meta.dir, 'workspaces.ts');
function run(body: string, expectedHome = home) {
  return Bun.spawnSync([process.execPath, '-e', `
    import { homedir } from 'node:os';
    import { CONFIG_DIR } from ${JSON.stringify(join(import.meta.dir, 'auth-lock.ts'))};
    import { clearAllWorkspaces, setDefaultWorkspace } from ${JSON.stringify(modulePath)};
    if (homedir() !== ${JSON.stringify(expectedHome)} ||
        CONFIG_DIR !== ${JSON.stringify(join(expectedHome, '.config', 'slackcli'))}) {
      throw new Error('Unsafe test config directory');
    }
    ${body}
  `], {
    cwd: home,
    // Do not inherit Windows home fallbacks or mixed-case environment keys.
    env: { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
  });
}
it('repairs existing directory and file modes without losing profile metadata', async () => {
  const dir = join(home, '.config/slackcli'); const file = join(dir, 'workspaces.json');
  await mkdir(dir, { recursive: true }); await chmod(dir, 0o755);
  await writeFile(file, '{"workspaces":{"TFake":{"workspace_id":"TFake"}},"default_workspace":"TFake"}', { mode: 0o644 });
  const result = run('await setDefaultWorkspace("TFake");');
  expect(result.exitCode).toBe(0);
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8')).default_workspace).toBe('TFake');
});
it('refuses file symlinks and hard links without reading or changing the target', async () => {
  const target = join(home, 'target.json'); await writeFile(target, '{"workspaces":{}}', { mode: 0o644 });
  const alias = join(home, 'alias.json'); await symlink(target, alias);
  await expect(readWorkspacesFile(alias)).rejects.toThrow();
  expect((await stat(target)).mode & 0o777).toBe(0o644);
  await rm(alias); await link(target, alias);
  await expect(readWorkspacesFile(alias)).rejects.toThrow('hard links');
  expect((await stat(target)).mode & 0o777).toBe(0o644);
});
it('refuses config directory symlinks before writing credentials', async () => {
  const outside = join(home, 'outside'); await mkdir(outside);
  await mkdir(join(home, '.config')); await symlink(outside, join(home, '.config/slackcli'));
  const result = run('await clearAllWorkspaces();');
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('Config path must be an owner-controlled real directory');
  expect(await Bun.file(join(outside, 'workspaces.json')).exists()).toBe(false);
});
it('refuses a symlinked .config parent before creating the credential directory', async () => {
  const outside = join(home, 'outside'); await mkdir(outside); await symlink(outside, join(home, '.config'));
  const result = run('await clearAllWorkspaces();');
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('Config parent must be a real directory');
  expect(await Bun.file(join(outside, 'slackcli/workspaces.json')).exists()).toBe(false);
});

it('isolates Windows home resolution from inherited profile and drive settings', () => {
  const result = run(`
    import { win32 } from 'node:path';
    const { HOME, USERPROFILE, HOMEDRIVE, HOMEPATH } = process.env;
    if (USERPROFILE !== HOME || HOMEDRIVE || HOMEPATH) throw new Error('Inherited Windows home');
    console.log(win32.resolve('C:/Users/outside', USERPROFILE, '.config', 'slackcli'));
  `);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString().trim()).toBe(win32.resolve('C:/', home, '.config', 'slackcli'));
});

it('stops before the test body when the resolved config directory is unexpected', async () => {
  const result = run('await Bun.write(process.env.HOME + "/ran", "unexpected");', join(home, 'wrong'));
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain('Unsafe test config directory');
  expect(await Bun.file(join(home, 'ran')).exists()).toBe(false);
});

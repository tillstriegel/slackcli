import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const selected = ['--workspace-url', 'https://Alpha.slack.com:443/'];
const config = '.config/slackcli/workspaces.json';
let home: string;
const path = (name: string) => join(home, name);
const read = (file: string) => existsSync(path(file)) ? readFileSync(path(file), 'utf8') : '';

describe.skipIf(process.platform === 'win32')('login-auto CLI', () => {
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'auto-'));
    await copyFile(join(import.meta.dir, 'fixtures/auto-browser.js'), path('browser.js'));
    await chmod(path('browser.js'), 0o700);
  });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  async function run(scenario: string, args = selected, env = {}, signal?: NodeJS.Signals) {
    const child = Bun.spawn([process.execPath, '--preload', join(import.meta.dir, 'fixtures/auto-network.js'),
      join(import.meta.dir, '../index.ts'), '-v', 'auth', 'login-auto', '--timeout', '1', ...args], {
      env: {
        PATH: process.execPath.slice(0, process.execPath.lastIndexOf('/')) + ':/usr/bin:/bin',
        HOME: home, TMPDIR: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', SLACKCLI_BROWSER: path('browser.js'),
        SLACKCLI_LOG_DIR: path('logs'), SCENARIO: scenario, ...env,
      },
      stdout: 'pipe', stderr: 'pipe',
    });
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    let logout;
    if (scenario === 'verifying') {
      for (let i = 0; i < 200 && !read('requests').includes('auth.test') && child.exitCode === null; i++) await Bun.sleep(10);
      expect(read('requests')).toContain('auth.test');
      expect(alive(Number(read('pid')))).toBe(false);
      if (signal) child.kill(signal);
      else {
        try {
          logout = auth('logout');
          const keep = auth('logout', {}, ['--keep-browser-session']);
          expect(keep.exitCode).toBe(1);
          expect(keep.stderr.toString()).toContain('locked');
        } finally {
          await writeFile(path('resume-verification'), 'yes');
        }
      }
    }
    if (scenario === 'interrupt') {
      for (let i = 0; i < 150 && !read('events') && child.exitCode === null; i++) await Bun.sleep(10);
      if (child.exitCode === null) child.kill('SIGINT');
    }
    const code = await child.exited;
    expect(existsSync(path('.config/slackcli/browser-profile.lock'))).toBe(signal === 'SIGKILL');
    const logs = readdirSync(path('logs')).map(file => read('logs/' + file)).join('');
    expect(logs.length).toBeGreaterThan(0);
    expect((await output).join('') + logs + read('argv')).not.toMatch(/xox[cd]-|CANARY/);
    expect(read('requests') + read('events')).not.toContain('unexpected');
    if (read('pid')) {
      const pid = Number(read('pid'));
      for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(10);
      expect(alive(pid)).toBe(false);
    }
    if (logout) {
      expect(logout.exitCode).toBe(1);
      expect(logout.stderr.toString()).toContain('locked');
    }
    return code;
  }

  function alive(pid: number) {
    try { process.kill(pid, 0); return true; } catch { return false; }
  }

  it('rejects invalid input and proxies before browser, profile, credentials or network', async () => {
    for (const args of [[], ['--workspace-url=https://app.slack.com'], ['--workspace-url=https://bad.example'],
      ['--workspace-url=https://alpha.slack.com/?xoxc-CANARY'], [...selected, ...selected],
      [...selected, 'extra'], [...selected, '--timeout', '0'], [...selected, '--secret-backend', 'keychain']]) {
      expect(await run('invalid', args)).toBe(1);
    }
    expect(await run('invalid', selected, { HTTPS_PROXY: 'http://xoxd-CANARY' })).toBe(1);
    expect(readdirSync(home).sort()).toEqual(['browser.js', 'logs']);
  });

  function auth(command: string, env = {}, args: string[] = []) {
    return Bun.spawnSync([process.execPath, join(import.meta.dir, '../index.ts'), 'auth', command, ...args], {
      env: { HOME: home, TMPDIR: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', ...env },
    });
  }

  it('keeps logout from racing the final identity check and save', async () => {
    expect(await run('verifying')).toBe(0);
    expect(auth('logout').exitCode).toBe(0);
    expect(existsSync(path('.config/slackcli/browser-profile'))).toBe(false);
    expect(JSON.parse(read(config)).workspaces).toEqual({});
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'] as const) {
    it('handles ' + signal + ' during verification', async () => {
      expect(await run('verifying', selected, {}, signal)).not.toBe(0);
      expect(read(config)).toBe('');
      expect(auth('logout').exitCode).toBe(signal === 'SIGKILL' ? 1 : 0);
    });
  }

  for (const value of ['2147484', '9007199254740991', '1e999']) {
    it('rejects timeout ' + value + ' before launch', async () => {
      expect(await run('invalid', [...selected, '--timeout', value])).toBe(1);
      expect(readdirSync(home).sort()).toEqual(['browser.js', 'logs']);
    });
  }

  it('accepts the largest whole-second timer', async () => {
    expect(await run('success', [...selected, '--timeout', '2147483'])).toBe(0);
  });

  it('stops at a resolved navigation error without logging its text', async () => {
    expect(await run('navigation')).toBe(1);
    expect(read('events')).not.toContain('Runtime.evaluate');
    expect(read('requests')).toBe('discovery\n');
  });

  it('refuses logout during profile creation or reset', async () => {
    await mkdir(path('.config/slackcli/browser-profile.lock'), { recursive: true });
    expect(auth('logout').exitCode).toBe(1);
    expect(read(config)).toBe('');
  });

  async function pauseWrites() {
    await writeFile(path('pause.js'), `
      import { WebClient } from ${JSON.stringify(import.meta.resolve('@slack/web-api'))};
      const unexpected = () => { throw new Error('Unexpected verification'); };
      WebClient.prototype.apiCall = unexpected;
      globalThis.fetch = unexpected;
      import { MacOSKeychainSecretStore } from ${JSON.stringify(join(import.meta.dir, '../lib/secret-store.ts'))};
      MacOSKeychainSecretStore.prototype.delete = async () => {};
      import { open } from 'node:fs/promises';
      const probe = await open(import.meta.path);
      const prototype = Object.getPrototypeOf(probe);
      await probe.close();
      const truncate = prototype.truncate;
      prototype.truncate = async function(size) {
        await Bun.write(process.env.HOME + '/clearing', 'yes');
        for (let i = 0; i < 400 && !await Bun.file(process.env.HOME + '/resume').exists(); i++) await Bun.sleep(10);
        return truncate.call(this, size);
      };
    `);
  }

  const mutations = [
    ['set-default', 'TB'],
    ['remove', 'TB'],
    ['migrate-secrets', '--to', 'file', '--yes'],
  ];
  for (const keep of [false, true]) {
    for (const [command, ...args] of mutations) {
      it('prevents stale ' + command + ' writes across logout with keep=' + keep, async () => {
        await mkdir(path('.config/slackcli'), { recursive: true });
        const record = { auth_type: 'standard', token: 'xoxb-CANARY' };
        await writeFile(path(config), JSON.stringify({
          default_workspace: 'TA',
          workspaces: {
            TA: { ...record, workspace_id: 'TA', secret_cleanup_pending: 'keychain' },
            TB: { ...record, workspace_id: 'TB' },
          },
        }));
        await pauseWrites();
        const child = Bun.spawn([process.execPath, '--preload', path('pause.js'), join(import.meta.dir, '../index.ts'),
          'auth', command, ...args], {
          env: { HOME: home, TMPDIR: home, PATH: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
          stdout: 'pipe', stderr: 'pipe',
        });
        const logoutArgs = keep ? ['--keep-browser-session'] : [];
        try {
          for (let i = 0; i < 200 && !read('clearing') && child.exitCode === null; i++) await Bun.sleep(10);
          expect(read('clearing')).toBe('yes');
          const logout = auth('logout', {}, logoutArgs);
          expect(logout.exitCode).toBe(1);
          expect(logout.stderr.toString()).toContain('locked');
          expect(auth('remove', {}, ['TA']).exitCode).toBe(1);
        } finally {
          await writeFile(path('resume'), 'yes');
          await child.exited;
        }
        expect(child.exitCode).toBe(0);
        const data = JSON.parse(read(config));
        expect(Object.keys(data.workspaces)).toEqual(command === 'remove' ? ['TA'] : ['TA', 'TB']);
        expect(data.default_workspace).toBe(command === 'set-default' ? 'TB' : 'TA');
        if (command === 'migrate-secrets') expect(data.workspaces.TA.secret_cleanup_pending).toBeUndefined();
        expect(auth('logout', {}, logoutArgs).exitCode).toBe(0);
        expect(JSON.parse(read(config)).workspaces).toEqual({});
      }, 10000);
    }

    it('holds the profile lock through credential clearing with keep=' + keep, async () => {
      const profile = path('.config/slackcli/browser-profile');
      await mkdir(profile, { recursive: true });
      await writeFile(join(profile, '.slackcli-browser-profile'), 'slackcli browser profile\nv3\n');
      await writeFile(path(config), JSON.stringify({
        workspaces: { TA: { auth_type: 'standard', token: 'xoxb-CANARY', workspace_id: 'TA' } },
      }));
      // Pause the real logout at its final write, after any profile deletion.
      await pauseWrites();
      const child = Bun.spawn([process.execPath, '--preload', path('pause.js'), join(import.meta.dir, '../index.ts'),
        'auth', 'logout', ...(keep ? ['--keep-browser-session'] : [])], {
        env: { HOME: home, TMPDIR: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdout: 'pipe', stderr: 'pipe',
      });
      try {
        for (let i = 0; i < 200 && !read('clearing') && child.exitCode === null; i++) await Bun.sleep(10);
        expect(read('clearing')).toBe('yes');
        expect(existsSync(profile)).toBe(keep);
        expect(JSON.parse(read(config)).workspaces.TA).toBeDefined();
        for (const [command, ...args] of mutations) {
          const result = auth(command, {}, args.map(arg => arg === 'TB' ? 'TA' : arg));
          expect(result.exitCode).toBe(1);
          expect(result.stderr.toString()).toContain('locked');
        }
        for (const [command, input, ...args] of [
          ['login', 'xoxb-CANARY', '--token-stdin', '--workspace-name', 'Test'],
          ['login-browser', JSON.stringify({ xoxc: 'xoxc-CANARY', xoxd: 'xoxd-CANARY' }), '--tokens-stdin', ...selected],
        ]) {
          const manual = Bun.spawnSync([process.execPath, '--preload', path('pause.js'), join(import.meta.dir, '../index.ts'),
            'auth', command, ...args], {
            env: { HOME: home, TMPDIR: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' }, stdin: Buffer.from(input),
          });
          expect(manual.exitCode).toBe(1);
          expect(manual.stderr.toString()).toContain('locked');
          expect(manual.stderr.toString()).not.toContain('CANARY');
        }
        const login = auth('login-auto', { SLACKCLI_BROWSER: path('browser.js') }, selected);
        expect(login.exitCode).toBe(1);
        expect(login.stderr.toString()).toContain('locked');
        expect(read('pid')).toBe('');
      } finally {
        await writeFile(path('resume'), 'yes');
        await child.exited;
      }
      expect(child.exitCode).toBe(0);
      expect(existsSync(profile + '.lock')).toBe(false);
      expect(JSON.parse(read(config)).workspaces).toEqual({});
    }, 10000);
  }

  it('redacts token-shaped workspace metadata on subsequent auth list', async () => {
    expect(await run('success')).toBe(0);
    const listed = auth('list');
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout.toString()).toContain('TA');
    expect(listed.stdout.toString() + listed.stderr.toString()).not.toMatch(/xoxc-|CANARY/);
  });

  it('rejects a custom profile even when the directory does not exist', async () => {
    expect(await run('custom', selected, { SLACKCLI_BROWSER_PROFILE: path('custom') })).toBe(1);
    expect(existsSync(path('custom'))).toBe(false);
    expect(read('argv')).toBe('');
  });

  it('clears only the default on logout and warns about old overrides', async () => {
    expect(await run('success')).toBe(0);
    await mkdir(path('custom'));
    await writeFile(path('custom/.slackcli-browser-profile'), 'slackcli browser profile\nv3\n');
    const result = auth('logout', { SLACKCLI_BROWSER_PROFILE: path('custom') });
    expect(result.exitCode).toBe(0);
    expect(existsSync(path('custom/.slackcli-browser-profile'))).toBe(true);
    expect(existsSync(path('.config/slackcli/browser-profile'))).toBe(false);
    expect(result.stderr.toString()).toContain('SLACKCLI_BROWSER_PROFILE');
    expect(result.stdout.toString()).not.toContain('Logged out from all');
  });

  it('rejects unowned profiles and symlinks', async () => {
    await mkdir(path('other'));
    await writeFile(path('other/data'), 'untouched');
    await symlink(path('other'), path('link'));
    for (const dir of ['other', 'link']) {
      expect(await run('foreign', selected, { SLACKCLI_BROWSER_PROFILE: path(dir) })).toBe(1);
    }
    expect(read('argv') + read('requests')).toBe('');
    expect(readdirSync(path('other'))).toEqual(['data']);
  });

  it('refuses a linked config directory before creating a browser profile', async () => {
    await mkdir(path('other'));
    await symlink(path('other'), path('.config'));
    expect(await run('linked')).toBe(1);
    expect(read('argv') + read('requests')).toBe('');
    expect(readdirSync(path('other'))).toEqual([]);
  });

  it('leaves a linked credential file untouched after capture', async () => {
    await mkdir(path('.config/slackcli'), { recursive: true });
    await writeFile(path('other'), 'untouched');
    await symlink(path('other'), path(config));
    expect(await run('write')).toBe(1);
    expect(read('events')).toContain('Browser.close');
    expect(read('requests')).toBe('discovery\nauth.test\n');
    expect(read('other')).toBe('untouched');
  });

  it('waits for a delayed cookie, refreshes the storage record and verifies an unkeyed team', async () => {
    expect(await run('delayed')).toBe(0);
    expect(read('events').match(/Network.getCookies/g)).toHaveLength(2);
    expect(read('requests')).toBe('discovery\nauth.test\n');
    expect(JSON.parse(read(config)).workspaces.TA.workspace_url).toBe('https://alpha.slack.com');
  });

  it('captures only the requested workspace and saves through Slack auth.test', async () => {
    expect(await run('success', [...selected, '--headless'])).toBe(0);
    expect(JSON.parse(read('argv'))).toContain('--user-data-dir=' + path('.config/slackcli/browser-profile'));
    expect(read('argv')).toContain('--headless=new');
    expect(read('events').trim().split('\n')).toEqual([
      'Runtime.enable', 'Page.navigate', 'https://app.slack.com/client', 'Runtime.evaluate',
      'localConfig_v2', 'Network.getCookies', '["https://alpha.slack.com/api/auth.test"]', 'Browser.close',
    ]);
    expect(read('requests')).toBe('discovery\nauth.test\n');
    const data = JSON.parse(read(config));
    expect(Object.keys(data.workspaces)).toEqual(['TA']);
    expect(data.workspaces.TA).toMatchObject({
      user_agent: 'Browser/CANARY', dbd_cookie: 'files CANARY%2F==',
      workspace_url: 'https://alpha.slack.com', xoxc_token: 'xoxc-CANARY-alpha', xoxd_token: 'xoxd-CANARY-cookie+',
    });
    expect((await stat(path(config))).mode & 0o777).toBe(0o600);
    expect((await stat(path('.config/slackcli/browser-profile'))).mode & 0o777).toBe(0o700);
  });

  it.each(['missing-ua', 'missing-dbd', 'missing-both'])('does not save on auth.test HTTP 403 for %s', async scenario => {
    expect(await run(scenario)).toBe(1);
    expect(read('requests')).toBe('discovery\nauth.test\n403\n');
    expect(read(config)).toBe('');
  });

  for (const scenario of ['origin', 'duplicate', 'cookie', 'protocol', 'exit', 'denied', 'redirect', 'mismatch', 'wrong-url', 'missing-url-with-id', 'missing-url', 'keyed', 'narrow', 'attach', 'interrupt']) {
    it('cleans up without persisting on ' + scenario, async () => {
      expect(await run(scenario)).not.toBe(0);
      expect(read('pid')).not.toBe('');
      expect(existsSync(path(config))).toBe(false);
      if (scenario === 'exit' || scenario === 'attach') {
        expect(read('requests')).toBe(scenario === 'exit' ? '' : 'discovery\n');
        return;
      }
      if (scenario === 'interrupt') {
        expect(read('events')).toContain('Runtime.enable');
        return;
      }
      expect(read('events')).toContain('Browser.close');
      if (scenario === 'origin') expect(read('events')).not.toContain('localConfig_v2');
      if (['origin', 'duplicate', 'protocol'].includes(scenario)) expect(read('events')).not.toContain('Network.getCookies');
      expect(read('requests')).toBe(['denied', 'redirect', 'mismatch', 'wrong-url', 'missing-url-with-id', 'missing-url', 'keyed'].includes(scenario)
        ? 'discovery\nauth.test\n' : 'discovery\n');
    });
  }
});

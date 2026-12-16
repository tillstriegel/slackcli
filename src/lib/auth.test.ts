import { beforeEach, afterEach, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authenticateAuto } from './auth.ts';

const browser = process.env.SLACKCLI_BROWSER;
beforeEach(() => { process.env.SLACKCLI_BROWSER = '/nonexistent/auto-test'; });
afterEach(() => {
  if (browser === undefined) delete process.env.SLACKCLI_BROWSER;
  else process.env.SLACKCLI_BROWSER = browser;
});

it('requires an explicit capture origin even when called directly', async () => {
  for (const workspaceUrl of ['', 'https://join.slack.com', 'https://evil.example', 'https://a.b.slack.com']) {
    await expect(authenticateAuto({ workspaceUrl })).rejects.toThrow('--workspace-url');
  }
  // @ts-expect-error Untyped callers must also supply a workspace.
  await expect(authenticateAuto()).rejects.toThrow('--workspace-url');
});

it('rejects invalid options before direct launch', async () => {
  const workspaceUrl = 'https://team.slack.com';
  await expect(authenticateAuto({ workspaceUrl, timeoutMs: -1 })).rejects.toThrow('timeout');
  await expect(authenticateAuto({ workspaceUrl, secretBackend: 'keychain' })).rejects.toThrow('file');
  const previous = process.env.https_proxy;
  try {
    process.env.https_proxy = 'http://proxy.invalid';
    await expect(authenticateAuto({ workspaceUrl })).rejects.toThrow('proxy');
  } finally {
    if (previous === undefined) delete process.env.https_proxy;
    else process.env.https_proxy = previous;
  }
});

it('rejects timers above the signed 32-bit limit before browser discovery', async () => {
  const workspaceUrl = 'https://team.slack.com';
  await expect(authenticateAuto({ workspaceUrl, timeoutMs: 2147483648 })).rejects.toThrow('timeout');
  await expect(authenticateAuto({ workspaceUrl, timeoutMs: 2147483647, secretBackend: 'keychain' })).rejects.toThrow('file');
});

it('keeps reflected browser headers out of authentication errors', async () => {
  // The lock directory is fixed at import time. Set HOME before loading auth.
  const home = await mkdtemp(join(tmpdir(), 'auth-error-'));
  try {
    const script = `
      import { authenticateBrowser } from ${JSON.stringify(join(import.meta.dir, 'auth.ts'))};
      globalThis.fetch = async () => Response.json({
        ok: false, error: 'dbd=CANARY; xoxc-CANARY Browser/CANARY',
      });
      await authenticateBrowser('xoxd-test', 'xoxc-test', 'https://alpha.slack.com',
        undefined, undefined, 'file', 'Browser/CANARY', 'CANARY', 'api')
        .catch(err => console.log(err.message));
    `;
    const result = Bun.spawnSync([process.execPath, '-'], {
      stdin: Buffer.from(script),
      env: { HOME: home, USERPROFILE: home, TMPDIR: home },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain('Authentication failed');
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain('CANARY');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

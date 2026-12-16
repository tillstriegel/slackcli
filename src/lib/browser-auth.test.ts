import { afterEach, describe, expect, it } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { resetSync, type LogRecord } from '@logtape/logtape';
import { configureLogging } from './logger';
import {
  captureSlackTokens,
  extractXoxdFromCookies,
  isSlackWorkspaceUrl,
  SLACK_CLIENT_URL,
} from './browser-auth';
import { isSafeStartUrl } from './browser-launcher';
import type { CdpSession } from './cdp-client';

const ALPHA = 'https://alpha.slack.com';
const CLIENT = 'https://app.slack.com';

// Synthetic bodies must be ignored, even when their declared encoding matches.
const MULTIPART_BODY =
  '------WebKitFormBoundaryAbc\r\n' +
  'Content-Disposition: form-data; name="token"\r\n\r\n' +
  'xoxc-111222333-444555666-abcdefghij\r\n' +
  '------WebKitFormBoundaryAbc\r\n' +
  'Content-Disposition: form-data; name="channel"\r\n\r\n' +
  'C038K56TGNB\r\n' +
  '------WebKitFormBoundaryAbc--\r\n';

const JSON_BODY = '{"token":"xoxc-json-test-111-222","as_admin":false}';

const URLENCODED_BODY =
  'token=xoxc-urlencoded-999-888&channel=C123456&limit=100';

const LOCAL_CONFIG = JSON.stringify({
  teams: {
    T111: {
      id: 'T111',
      name: 'Alpha Team',
      domain: 'alpha',
      url: 'https://alpha.slack.com/',
      token: 'xoxc-alpha-token-111',
    },
    T222: {
      id: 'T222',
      name: 'Beta Team',
      domain: 'beta',
      token: 'xoxc-beta-token-222',
    },
  },
});

describe('extractXoxdFromCookies', () => {
  const extract = (cookies: Parameters<typeof extractXoxdFromCookies>[0]) =>
    extractXoxdFromCookies(cookies, 'https://foo.enterprise.slack.com');
  it('finds and decodes the d cookie', () => {
    const cookies = [
      { name: 'lc', domain: '.slack.com', path: '/', value: '1770041685' },
      { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-plain-token-123' },
    ];
    expect(extract(cookies)).toBe('xoxd-plain-token-123');
  });

  it('percent-decodes an encoded cookie value', () => {
    const cookies = [
      { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-encoded%2Btoken%2Fwith%3Dspecial' },
    ];
    expect(extract(cookies)).toBe('xoxd-encoded+token/with=special');
  });

  it('ignores a d cookie set on a non-Slack domain', () => {
    const cookies = [{ name: 'd', domain: '.example.com', value: 'xoxd-not-slack' }];
    expect(extract(cookies)).toBeNull();
  });

  // A substring test passes all of these; only a dot-anchored suffix rejects
  // them. Each one would otherwise hand a hostile page's value back as the
  // user's real session.
  it.each([
    'notslack.com',
    'slack.com.evil.net',
    '.slack.com.attacker.io',
    'myslack.community',
    '.slacK.com',
  ])('rejects a d cookie on look-alike domain %s', (domain) => {
    expect(extract([{ name: 'd', domain, value: 'xoxd-stolen' }])).toBeNull();
  });

  it('requires the shared root domain even on enterprise workspaces', () => {
    expect(extract([{ name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-ok' }])).toBe('xoxd-ok');
    expect(
      extract([{ name: 'd', domain: 'foo.enterprise.slack.com', path: '/', value: 'xoxd-ent' }])
    ).toBeNull();
  });

  it('returns null rather than throwing on a malformed percent-sequence', () => {
    // decodeURIComponent throws URIError here; the signature promises null.
    expect(() =>
      extract([{ name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-100%bad' }])
    ).not.toThrow();
    expect(
      extract([{ name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-100%bad' }])
    ).toBeNull();
  });

  it('ignores a d cookie whose value is not an xoxd token', () => {
    const cookies = [{ name: 'd', domain: '.slack.com', path: '/', value: 'something-else' }];
    expect(extract(cookies)).toBeNull();
  });

  it.each([
    '', 'xoxd-', 'xoxd-===', 'xoxd- ', 'xoxd-a b', 'xoxd-a%20b', 'xoxd-a%09', 'xoxd-a%0A',
    'xoxd-a%00b', 'xoxd-a%3Bb', 'xoxd-a%2520b', 'xoxd-a,b', 'xoxd-a%ZZ',
  ])('rejects malformed cookie fixture %#', value => {
    expect(extract([{ name: 'd', domain: '.slack.com', path: '/', value }])).toBeNull();
  });

  it('rejects ambiguous cookies in either order, including a malformed candidate', () => {
    const parent = { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-parent' };
    for (const value of ['xoxd-other', parent.value, 'xoxd-', '', undefined, 'xoxd-%ZZ']) {
      const scoped = { name: 'd', domain: 'foo.enterprise.slack.com', path: '/', value };
      expect(extract([parent, scoped])).toBeNull();
      expect(extract([scoped, parent])).toBeNull();
    }
    expect(extract([parent, parent])).toBeNull();
  });

  const enterprise = { name: 'd', domain: '.enterprise.slack.com', path: '/', value: 'xoxd-enterprise' };
  const exact = { name: 'd', domain: 'foo.enterprise.slack.com', path: '/', value: 'xoxd-exact' };

  it('rejects a single enterprise parent cookie', () => {
    expect(extract([enterprise])).toBeNull();
    expect(extract([{ ...enterprise, domain: '.ENTERPRISE.SLACK.COM' }])).toBeNull();
  });

  it.each(['.slack.com', exact.domain])('rejects an enterprise parent competing with %s', domain => {
    const other = { ...exact, domain };
    for (const value of [other.value, enterprise.value, 'xoxd-%ZZ', undefined]) {
      const parent = { ...enterprise, value };
      expect(extract([parent, other])).toBeNull();
      expect(extract([other, parent])).toBeNull();
    }
  });

  const shared = { ...exact, domain: '.slack.com' };

  it('matches whole Slack labels and excludes unrelated domains', () => {
    for (const domain of ['.com', '.prise.slack.com', '.bar.enterprise.slack.com', '.example.org']) {
      const unrelated = { ...enterprise, domain };
      expect(extract([unrelated])).toBeNull();
      expect(extract([unrelated, shared])).toBe(shared.value);
    }
  });

  it('ignores the enterprise parent for an ordinary workspace', () => {
    expect(extractXoxdFromCookies([enterprise], ALPHA)).toBeNull();
    expect(extractXoxdFromCookies([enterprise, shared], ALPHA)).toBe(shared.value);
    expect(extractXoxdFromCookies([shared, { ...exact, domain: 'alpha.slack.com' }], ALPHA)).toBeNull();
  });

  it('rejects host-only and enterprise scope even when explicitly specified', () => {
    const parent = { ...enterprise, domain: 'enterprise.slack.com', hostOnly: true };
    expect(extract([{ ...exact, hostOnly: true }, parent])).toBeNull();
    expect(extract([{ ...parent, domain: 'slack.com' }])).toBeNull();
    expect(extract([{ ...parent, hostOnly: false }, exact])).toBeNull();
    expect(extract([{ ...parent, hostOnly: false }])).toBeNull();
  });

  it('treats a bare CDP domain as host-only when there is no explicit scope', () => {
    for (const domain of ['slack.com', 'enterprise.slack.com']) {
      const parent = { ...enterprise, domain };
      expect(extract([parent])).toBeNull();
      expect(extract([parent, shared])).toBe(shared.value);
    }
  });

  it('fails closed on malformed parent scope', () => {
    const invalid = { ...enterprise, hostOnly: 'false' as unknown as boolean };
    expect(extract([invalid, shared])).toBeNull();
    for (const domain of ['..enterprise.slack.com', '.enterprise.slack.com.', 'enterprise..slack.com']) {
      expect(extract([{ ...enterprise, domain }, shared])).toBeNull();
    }
  });

  it('requires explicit root path, shared domain and no partition restriction', () => {
    for (const override of [{ path: undefined }, { path: '/api' }, { hostOnly: true },
      { domain: 'foo.enterprise.slack.com' }, { domain: '.enterprise.slack.com' },
      { partitionKey: { topLevelSite: 'https://slack.com' } }, { partitionKeyOpaque: true }]) {
      expect(extract([{ ...shared, ...override }])).toBeNull();
    }
  });

  it('rejects expired persistent cookies and preserves session cookies', () => {
    const now = Date.now() / 1000;
    for (const expires of [0, now - 1, now]) {
      expect(extract([{ ...shared, session: false, expires }])).toBeNull();
      expect(extract([{ ...shared, expires }])).toBeNull();
    }
    expect(extract([{ ...shared, session: false, expires: now + 60 }])).toBe(shared.value);
    expect(extract([{ ...shared, session: true, expires: -1 }])).toBe(shared.value);
    expect(extract([{ ...shared, expires: -1 }])).toBe(shared.value);
    expect(extract([{ ...shared, session: false }])).toBeNull();
    expect(extract([{ ...shared, expires: NaN }])).toBeNull();
  });

  it('returns null when no cookies are present', () => {
    expect(extract([])).toBeNull();
  });
});

// Exercise malformed client state through the same evaluated JS as capture.
async function readConfig(raw: string, workspaceUrl = ALPHA) {
  const page = syntheticPage([CLIENT], raw);
  const result = await captureSlackTokens(page.session, {
    workspaceUrl, now: advancingClock(), sleep: async () => {}, timeoutMs: 2000,
  });
  return result.ok ? result.workspaces : [];
}

describe('scoped localConfig', () => {
  it('reads one selected team and derives its URL from domain when url is absent', async () => {
    const workspaces = await readConfig(LOCAL_CONFIG);
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toEqual({
      workspaceUrl: 'https://alpha.slack.com',
      xoxc: 'xoxc-alpha-token-111',
      teamId: 'T111',
      teamName: 'Alpha Team',
    });
    const beta = await readConfig(LOCAL_CONFIG, 'https://beta.slack.com');
    expect(beta).toEqual([{ workspaceUrl: 'https://beta.slack.com', xoxc: 'xoxc-beta-token-222',
      teamId: 'T222', teamName: 'Beta Team' }]);
  });

  it('skips teams without a browser token', async () => {
    const raw = JSON.stringify({
      teams: { T1: { id: 'T1', domain: 'alpha' }, T2: { id: 'T2', domain: 'b', token: 'xoxc-ok-1' } },
    });
    expect(await readConfig(raw, ALPHA)).toEqual([]);
    expect(await readConfig(raw, 'https://b.slack.com')).toHaveLength(1);
  });

  it('degrades to empty on malformed JSON rather than throwing', async () => {
    expect(await readConfig('not json at all')).toEqual([]);
  });

  it('degrades to empty when the teams key is missing', async () => {
    expect(await readConfig('{"other":true}')).toEqual([]);
  });

  // localStorage is only as trustworthy as whatever page the browser has
  // open, and this URL becomes the host the live session cookie is sent to.
  it.each([
    ['plain http', 'http://attacker.example:8731'],
    ['non-Slack https host', 'https://attacker.example'],
    ['look-alike host', 'https://slack.com.evil.net'],
    ['the client host itself', 'https://app.slack.com'],
    ['a file URL', 'file:///etc/passwd'],
    ['unparseable', 'not a url at all'],
  ])('refuses a team whose url is %s', async (_label, url) => {
    const raw = JSON.stringify({ teams: { T1: { id: 'T1', url, token: 'xoxc-x' } } });
    expect(await readConfig(raw)).toEqual([]);
  });

  it('projects only the validated origin and keyed ID for a local workspace path', async () => {
    const url = 'https://ALPHA.slack.com:443/messages/C1';
    const raw = JSON.stringify({ teams: { T1: { url, token: 'xoxc-a' } } });
    expect(await readConfig(raw)).toEqual([{ workspaceUrl: ALPHA, teamId: 'T1', xoxc: 'xoxc-a' }]);
    expect(isSlackWorkspaceUrl(url)).toBe(false);
  });

  it.each(['https://a@alpha.slack.com/path', 'https://alpha.slacK.com/path',
    'https://alpha%2eslack.com/path', 'https://alpha.slack.com:0443/path',
    ALPHA + '/bad%zz', ALPHA + '/bad\\path', ALPHA + '/../path', ALPHA + '//evil.test',
    ALPHA + '/bad path'])('rejects malformed local URL %s', async url => {
    expect(await readConfig(JSON.stringify({ teams: [{ url, token: 'xoxc-a' }] }))).toEqual([]);
  });

  it('rejects conflicting team IDs and path injection in the domain fallback', async () => {
    for (const team of [{ id: 'T2', url: ALPHA }, { domain: 'alpha.slack.com/messages' }]) {
      expect(await readConfig(JSON.stringify({ teams: { T1: { ...team, token: 'xoxc-a' } } }))).toEqual([]);
    }
  });

  // Undocumented client state: every one of these shapes must cost us the
  // workspaces, never throw out of the capture.
  it.each([
    ['JSON null', 'null'],
    ['a JSON string', '"teams"'],
    ['a JSON number', '42'],
    ['teams set to null', '{"teams":null}'],
    ['teams set to a string', '{"teams":"T1"}'],
    ['teams set to a number', '{"teams":7}'],
    ['teams set to false', '{"teams":false}'],
    ['an empty teams object', '{"teams":{}}'],
    ['an empty string', ''],
  ])('returns [] without throwing for %s', async (_label, raw) => {
    expect(await readConfig(raw)).toEqual([]);
  });

  it.each([
    ['a null team', null],
    ['a string team', 'T1'],
    ['a team with no token', { id: 'T1', domain: 'alpha' }],
    ['a numeric token', { id: 'T1', domain: 'alpha', token: 123 }],
    ['an xoxb token', { id: 'T1', domain: 'alpha', token: 'xoxb-bot-1' }],
    ['an xoxp token', { id: 'T1', domain: 'alpha', token: 'xoxp-user-1' }],
    ['a token that only contains xoxc-', { id: 'T1', domain: 'alpha', token: 'Bearer xoxc-1' }],
    ['neither domain nor url', { id: 'T1', token: 'xoxc-1' }],
    ['an empty domain and no url', { id: 'T1', domain: '', token: 'xoxc-1' }],
    ['a non-string domain and url', { id: 'T1', domain: 5, url: ['x'], token: 'xoxc-1' }],
  ])('skips %s', async (_label, team) => {
    expect(await readConfig(JSON.stringify({ teams: { T1: team } }))).toEqual([]);
  });

  it('keeps the well-formed teams alongside malformed ones', async () => {
    const raw = JSON.stringify({
      teams: {
        T0: null,
        T1: { id: 'T1', name: 'Alpha', domain: 'alpha', token: 'xoxc-alpha-1' },
        T2: { id: 'T2', token: 'xoxb-bot-2', domain: 'beta' },
        T3: { id: 'T3', token: 'xoxc-nohost-3' },
        T4: { id: 'T4', url: 'https://attacker.example', token: 'xoxc-evil-4' },
        T5: { id: 'T5', url: 'https://gamma.slack.com/', token: 'xoxc-gamma-5' },
      },
    });
    expect(await readConfig(raw)).toEqual([
      { workspaceUrl: 'https://alpha.slack.com', xoxc: 'xoxc-alpha-1', teamId: 'T1', teamName: 'Alpha' },
    ]);
    expect(await readConfig(raw, 'https://gamma.slack.com')).toEqual([
      { workspaceUrl: 'https://gamma.slack.com', xoxc: 'xoxc-gamma-5', teamId: 'T5' },
    ]);
  });

  it('prefers url over domain when both are present', async () => {
    const raw = JSON.stringify({
      teams: { T1: { domain: 'ignored', url: 'https://real.slack.com/', token: 'xoxc-1' } },
    });
    expect(await readConfig(raw, 'https://real.slack.com')).toEqual([
      { workspaceUrl: 'https://real.slack.com', xoxc: 'xoxc-1', teamId: 'T1' },
    ]);
  });

  it('falls back to domain when url is an empty string', async () => {
    const raw = JSON.stringify({ teams: { T1: { domain: 'alpha', url: '', token: 'xoxc-1' } } });
    expect(await readConfig(raw)).toEqual([
      { workspaceUrl: 'https://alpha.slack.com', xoxc: 'xoxc-1', teamId: 'T1' },
    ]);
  });

  // An unparseable url must not fall through to domain: the team is dropped.
  it('does not fall back to domain when url is present but unparseable', async () => {
    const raw = JSON.stringify({ teams: { T1: { domain: 'alpha', url: 'not a url', token: 'xoxc-1' } } });
    expect(await readConfig(raw)).toEqual([]);
  });

  it('rejects a domain that tries to smuggle in another host', async () => {
    const raw = JSON.stringify({ teams: { T1: { domain: 'evil.net/x', token: 'xoxc-1' } } });
    expect(await readConfig(raw)).toEqual([]);
  });

  it('uses the keyed ID and omits a non-string name', async () => {
    const raw = JSON.stringify({ teams: { T1: { id: 1, name: null, domain: 'alpha', token: 'xoxc-1' } } });
    const [workspace] = await readConfig(raw);
    expect(workspace).toEqual({ workspaceUrl: 'https://alpha.slack.com', xoxc: 'xoxc-1', teamId: 'T1' });
  });

  it('reads teams stored as an array', async () => {
    const raw = JSON.stringify({ teams: [{ domain: 'alpha', token: 'xoxc-1' }] });
    expect(await readConfig(raw)).toEqual([
      { workspaceUrl: 'https://alpha.slack.com', xoxc: 'xoxc-1' },
    ]);
  });
});

describe('isSlackWorkspaceUrl', () => {
  it.each([
    'https://alpha.slack.com',
    'https://myorg.enterprise.slack.com',
    'https://uploads-team.slack.com',
    'https://hooks.enterprise.slack.com',
  ])('accepts %s', (url) => {
    expect(isSlackWorkspaceUrl(url)).toBe(true);
  });

  it.each([
    'http://alpha.slack.com',
    'https://join.slack.com',
    'HTTPS://STATUS.SLACK.COM:443/',
    'https://app.slack.com',
    'https://slack.com.evil.net',
    'https://notslack.com',
    'javascript:alert(1)',
    '',
  ])('rejects %s', (url) => {
    expect(isSlackWorkspaceUrl(url)).toBe(false);
  });
});

describe('isSafeStartUrl', () => {
  // A start URL is positional browser argv: a leading dash makes it a switch.
  it.each([
    '--proxy-server=127.0.0.1:9931',
    '--remote-debugging-address=0.0.0.0',
    '-incognito',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
  ])('rejects %s', (url) => {
    expect(isSafeStartUrl(url)).toBe(false);
  });

  it('accepts an ordinary https URL', () => {
    expect(isSafeStartUrl('https://alpha.slack.com/')).toBe(true);
  });
});

interface FakeOptions {
  userAgent?: unknown;
  cookies?: Array<{ name: string; domain: string; path?: string; value: string }>;
  localConfig?: string | null;
  throwOn?: string;
  /** Every command starts failing after this many calls — a browser the user
   *  closed mid-capture. */
  dieAfterCalls?: number;
  /** Fail exactly this many calls, then recover — a tab renavigating, which
   *  tears down the execution context without the browser going anywhere. */
  transientFailures?: number;
}

function evaluatePage(
  params: Record<string, unknown> | undefined,
  config: string | null | undefined,
  page: { origin: unknown; opaque?: boolean; reads?: unknown[]; userAgent?: unknown } = { origin: CLIENT }
) {
  return runInNewContext(String(params?.expression), {
    navigator: { userAgent: page.userAgent },
    location: { origin: page.origin },
    origin: page.opaque ? 'null' : page.origin,
    localStorage: {
      getItem(key: string) {
        page.reads?.push(page.origin);
        return key === 'localConfig_v2' ? config ?? null : null;
      },
    },
  });
}

function makeFakeSession(options: FakeOptions = {}) {
  const subscriptions: string[] = [];
  const commands: string[] = [];
  const handlers = new Set<(params: any) => void>();
  const emit = (event: unknown) => {
    for (const handler of handlers) handler(event);
  };
  let transientRemaining = options.transientFailures ?? 0;
  const session: CdpSession = {
    on(method, handler) {
      subscriptions.push(method);
      if (method === 'Network.requestWillBeSent') handlers.add(handler);
      return () => handlers.delete(handler);
    },
    async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      commands.push(method);
      if (options.dieAfterCalls !== undefined && commands.length > options.dieAfterCalls) {
        throw new Error('CDP Runtime.evaluate failed: socket closed');
      }
      // Models a renavigation: only evaluations fail, and only for a while.
      // The socket is fine, so setup and cookie reads are unaffected.
      if (method === 'Runtime.evaluate' && transientRemaining > 0) {
        transientRemaining -= 1;
        throw new Error('CDP Runtime.evaluate failed: Execution context was destroyed');
      }
      if (options.throwOn === method) throw new Error('boom');
      if (method === 'Storage.getCookies') return { cookies: options.cookies ?? [] } as T;
      if (method === 'Network.getCookies') {
        const urls = (params?.urls as string[]).map(url => new URL(url));
        // Preserve jar order. A path prefix must end at a slash boundary.
        const cookies = (options.cookies ?? []).filter(({ domain, path = '/' }) =>
          urls.some(({ hostname, pathname }) => {
            const matchesHost = domain.startsWith('.')
              ? hostname === domain.slice(1) || hostname.endsWith(domain)
              : hostname === domain;
            return matchesHost && (pathname === path ||
              pathname.startsWith(path.endsWith('/') ? path : path + '/'));
          })
        );
        return { cookies } as T;
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: evaluatePage(params, options.localConfig, { origin: CLIENT, userAgent: options.userAgent }) } } as T;
      }
      return {} as T;
    },
    close() {},
  };
  return { ...session, emit, subscriptions, commands };
}

// Capture polls a clock. Advance it without waiting for real time.
const advancingClock = (step = 250) => {
  let t = 0;
  return () => (t += step);
};

const captureDeps = {
  workspaceUrl: ALPHA,
  sleep: async () => {},
};

// Each evaluation can run in a different document. Record actual storage
// accesses and the by-value CDP responses, including on unsuccessful polls.
function syntheticPage(origins: unknown[], config: string, opaque = false) {
  const reads: unknown[] = [];
  const replies: unknown[] = [];
  const cookieQueries: unknown[] = [];
  const base = makeFakeSession();
  const session: CdpSession = {
    ...base,
    async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      if (method === 'Runtime.evaluate') {
        const origin = origins[Math.min(replies.length, origins.length - 1)];
        const value = evaluatePage(params, config, { origin, opaque, reads });
        replies.push(value);
        return { result: { value } } as T;
      }
      if (method.endsWith('.getCookies')) {
        cookieQueries.push([method, params]);
        return { cookies: [
          { name: 'd', domain: 'unrelated.slack.com', value: 'xoxd-foreign' },
          { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-fixture' },
        ] } as T;
      }
      return base.send<T>(method, params);
    },
  };
  return { session, replies, reads, cookieQueries, emit: base.emit };
}

describe('scoped capture', () => {
  const options = () => ({
    workspaceUrl: 'HTTPS://Alpha.Slack.COM:443/',
    now: advancingClock(500),
    timeoutMs: 3000,
    sleep: async () => {},
  });

  it('refuses direct capture with fetch diagnostics before sending any command', async () => {
    const saved = process.env.BUN_CONFIG_VERBOSE_FETCH;
    const session = makeFakeSession();
    try {
      process.env.BUN_CONFIG_VERBOSE_FETCH = 'curl';
      expect(await captureSlackTokens(session, options())).toMatchObject({ ok: false, reason: 'verbose_fetch' });
      expect(session.commands).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.BUN_CONFIG_VERBOSE_FETCH;
      else process.env.BUN_CONFIG_VERBOSE_FETCH = saved;
    }
  });

  it('keeps polling past expired cookies until the deadline or a valid replacement', async () => {
    for (const replace of [false, true]) {
      let now = 0;
      const cookie = { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-expired', session: false, expires: 1 };
      const session = makeFakeSession({ localConfig: LOCAL_CONFIG, cookies: [cookie] });
      const result = await captureSlackTokens(session, {
        workspaceUrl: ALPHA, now: () => now, timeoutMs: 1200,
        sleep: async ms => {
          now += ms;
          if (replace) Object.assign(cookie, { value: 'xoxd-replacement', expires: Date.now() / 1000 + 60 });
        },
      });
      expect(session.commands.filter(method => method === 'Network.getCookies')).toHaveLength(replace ? 2 : 3);
      if (replace) expect(result).toMatchObject({ ok: true, xoxd: 'xoxd-replacement' });
      else {
        expect(now).toBe(1200);
        expect(result).toMatchObject({ ok: false, reason: 'no_cookie' });
      }
    }
  });

  it('requires an explicit workspace before subscribing or sending any command', async () => {
    const calls: string[] = [];
    const session: CdpSession = {
      on(method) { calls.push(method); return () => {}; },
      async send(method) { calls.push(method); throw new Error('unexpected command'); },
      close() { calls.push('close'); },
    };
    for (const workspaceUrl of [undefined, null, 123, [], '', '*', 'alpha', 'https://slack.com',
      CLIENT, 'https://files.slack.com', 'https://api.slack.com', 'https://www.slack.com',
      'https://join.slack.com', 'https://STATUS.slack.com:443/',
      'https://UPLOADS.slack.com:443/', 'https://files-edge.slack.com', 'https://hooks.slack.com',
      'https://sub.alpha.slack.com', 'https://alpha.slack.com.evil.test', 'http://alpha.slack.com',
      ALPHA + ':8443', ALPHA + '/client', ALPHA + '/?', 'https://private@alpha.slack.com',
      'https://alpha%2eslack.com', ALPHA + '/#private', ALPHA + ':', 'https://alpha。slack.com']) {
      const result = await captureSlackTokens(session, { ...options(), workspaceUrl: workspaceUrl as string });
      expect(calls).toEqual([]);
      expect(result).toMatchObject({ ok: false, reason: 'invalid_workspace' });
      expect(JSON.stringify(result)).not.toContain('private');
    }
    // Simulate an untyped caller omitting the options object altogether.
    const result = await captureSlackTokens(session, undefined as never);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ ok: false, reason: 'invalid_workspace' });
  });

  for (const origin of [undefined, null, 'null', '', 'invalid', 'http://app.slack.com',
    'https://app.slack.com:444', 'https://app.slack.com.evil.test', 'https://evilapp.slack.com',
    'https://slack.com', ALPHA, 'https://sso.example', CLIENT + '/', CLIENT + '?private']) {
    it(`does not read storage on untrusted origin ${String(origin)}`, async () => {
      const page = syntheticPage([origin], LOCAL_CONFIG);
      const result = await captureSlackTokens(page.session, options());
      expect(page.reads).toEqual([]);
      expect(page.cookieQueries).toEqual([]);
      expect(result).toMatchObject({ ok: false, reason: 'capture_timeout' });
    });
  }

  it.each([
    ['form declared as JSON', 'application/json', URLENCODED_BODY],
    ['form declared as text', 'text/plain', URLENCODED_BODY],
    ['wrong multipart boundary', 'multipart/form-data; boundary=other', MULTIPART_BODY],
    ['matching JSON', 'application/json', JSON_BODY],
    ['matching form', 'application/x-www-form-urlencoded', URLENCODED_BODY],
  ])('ignores request bodies even on the selected origin (%s)', async (_, contentType, body) => {
    const page = syntheticPage([CLIENT], '{}');
    let inspected = false;
    const result = await captureSlackTokens(page.session, {
      ...options(),
      sleep: async () => page.emit({
        documentURL: SLACK_CLIENT_URL,
        request: {
          method: 'POST', url: ALPHA + '/api/x',
          headers: { Origin: CLIENT, 'Content-Type': contentType },
          get postData() { inspected = true; return body; },
        },
      }),
    });
    expect(result.ok).toBe(false);
    expect(inspected).toBe(false);
    expect(page.cookieQueries).toEqual([]);
  });

  it('rejects duplicate canonical workspace records before projecting either one', async () => {
    const first = { id: 'T1', domain: 'alpha', token: 'xoxc-first' };
    for (const second of [
      { id: 'T2', url: 'https://ALPHA.slack.com:443/', token: 'xoxc-second' },
      { id: 'T2', url: ALPHA + '/messages/C1', token: 'xoxc-second' },
      { ...first, id: 'T2' },
      { ...first, token: 'xoxc-other' },
      { ...first, token: '' },
      first,
    ]) {
      for (const records of [[first, second], [second, first]]) {
        for (const teams of [records, { a: records[0], b: records[1] }]) {
          const page = syntheticPage([CLIENT], JSON.stringify({ teams }));
          const result = await captureSlackTokens(page.session, options());
          expect(result).toMatchObject({ ok: false, reason: 'ambiguous_workspace' });
          expect(page.cookieQueries).toEqual([]);
          expect(JSON.stringify(page.replies)).not.toContain('xoxc-');
        }
      }
    }
  });

  it('checks and reads in the same evaluation and projects only the requested team', async () => {
    const page = syntheticPage([CLIENT, 'https://sso.example'], JSON.stringify({ teams: {
      T2: { domain: 'beta', token: 'xoxc-foreign' },
      T1: { url: 'https://ALPHA.slack.com:443/', token: 'xoxc-selected', extra: 'private' },
    }, private: 'other-data' }));
    const result = await captureSlackTokens(page.session, options());
    expect(page.reads).toEqual([CLIENT]);
    expect(page.replies).toHaveLength(1);
    expect(JSON.stringify(page.replies)).not.toMatch(/beta|foreign|private|other-data/);
    expect(page.cookieQueries).toEqual([['Network.getCookies', { urls: [ALPHA + '/api/auth.test'] }]]);
    expect(result).toEqual({ ok: true, xoxd: 'xoxd-fixture',
      workspaces: [{ workspaceUrl: ALPHA, xoxc: 'xoxc-selected', teamId: 'T1' }] });
  });

  const rootCookie = { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-root' };
  const apiCookie = { name: 'd', domain: 'alpha.slack.com', path: '/api/', value: 'xoxd-api' };

  it('rejects a sole /api/ cookie for the selected workspace', async () => {
    const session = makeFakeSession({ localConfig: LOCAL_CONFIG, cookies: [apiCookie] });
    expect(await captureSlackTokens(session, options())).toMatchObject({
      ok: false, reason: 'no_cookie',
    });
  });

  it.each([
    ['parent first', [rootCookie, apiCookie]],
    ['workspace first', [apiCookie, rootCookie]],
  ] as const)('rejects competing root and /api/ cookies (%s)', async (_, cookies) => {
    const session = makeFakeSession({ localConfig: LOCAL_CONFIG, cookies: [...cookies] });
    const result = await captureSlackTokens(session, options());
    expect(result).toMatchObject({ ok: false, reason: 'no_cookie' });
    expect(JSON.stringify(result)).not.toMatch(/xox[cd]-/);
  });

  it('excludes cookies scoped to other API methods', async () => {
    const other = { ...apiCookie, path: '/api/users.info' };
    const session = makeFakeSession({ localConfig: LOCAL_CONFIG, cookies: [rootCookie, other] });
    expect(await captureSlackTokens(session, options())).toMatchObject({ ok: true, xoxd: rootCookie.value });
  });

  it('refuses an opaque document even if the location looks like the client', async () => {
    const page = syntheticPage([CLIENT], LOCAL_CONFIG, true);
    const result = await captureSlackTokens(page.session, options());
    expect(page.reads).toEqual([]);
    expect(result.ok).toBe(false);
  });

  it('rejects non-ASCII URLs before projection and continues to the next team', async () => {
    const page = syntheticPage([CLIENT], JSON.stringify({ teams: [
      { url: 'https://alpha.slacK.com', token: 'xoxc-decoy' },
      { url: ALPHA, token: 'xoxc-selected' },
    ] }));
    const result = await captureSlackTokens(page.session, options());
    expect(JSON.stringify(page.replies)).not.toContain('decoy');
    expect(result).toMatchObject({ ok: true, workspaces: [{ xoxc: 'xoxc-selected' }] });
  });

  it('rejects a foreign workspace even if CDP supplies an unexpected response', async () => {
    const page = syntheticPage([CLIENT], LOCAL_CONFIG);
    const send = page.session.send;
    page.session.send = async <T>(method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        return { result: { value: { url: 'https://beta.slack.com', token: 'xoxc-other' } } } as T;
      }
      return send<T>(method, params);
    };
    expect(await captureSlackTokens(page.session, options())).toMatchObject({ ok: false, reason: 'capture_timeout' });
    expect(page.cookieQueries).toEqual([]);
  });

  it('checks the new document again on every poll after navigation', async () => {
    const page = syntheticPage(['https://sso.example', 'https://sso.example', CLIENT], LOCAL_CONFIG);
    const result = await captureSlackTokens(page.session, options());
    expect(page.reads).toEqual([CLIENT]);
    expect(result.ok).toBe(true);
    expect(JSON.stringify([page.replies, result])).not.toMatch(/beta|T222/i);
  });

  it('ignores a foreign workspace even if its domain field matches', async () => {
    const page = syntheticPage([CLIENT], JSON.stringify({ teams: {
      T2: { url: 'https://beta.slack.com', domain: 'alpha', token: 'xoxc-foreign' },
    } }));
    const result = await captureSlackTokens(page.session, options());
    expect(result).toMatchObject({ ok: false, reason: 'capture_timeout' });
    expect(page.cookieQueries).toEqual([]);
    expect(JSON.stringify(page.replies)).not.toMatch(/beta|foreign/);
  });

  it.each([
    ['SSO document', 'https://sso.example/login', { Origin: CLIENT }],
    ['missing document', undefined, { Origin: CLIENT }],
    ['deceptive authority', CLIENT + '@sso.example/', { Origin: CLIENT }],
    ['opaque origin', SLACK_CLIENT_URL, { Origin: 'null' }],
    ['missing origin', SLACK_CLIENT_URL, {}],
    ['conflicting origins', SLACK_CLIENT_URL, { Origin: CLIENT, origin: 'https://sso.example' }],
  ] as const)('ignores a forged initiator with %s before reading the body', async (_, documentURL, headers) => {
    const page = syntheticPage(['https://sso.example'], '{}');
    let inspected = false;
    const result = await captureSlackTokens(page.session, {
      ...options(),
      sleep: async () => page.emit({
        documentURL,
        initiator: { type: 'script', url: SLACK_CLIENT_URL, stack: { callFrames: [{ url: SLACK_CLIENT_URL }] } },
        request: {
          method: 'POST', headers, url: ALPHA + '/api/x',
          get postData() { inspected = true; return JSON_BODY; },
        },
      }),
    });
    expect(inspected).toBe(false);
    expect(page.cookieQueries).toEqual([]);
    expect(result).toMatchObject({ ok: false, reason: 'capture_timeout' });
  });

  it('does not enable network events or subscribe to traffic, including on session reuse', async () => {
    const session = makeFakeSession({ localConfig: LOCAL_CONFIG, cookies: [
      { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-fixture' },
    ] });
    const result = await captureSlackTokens(session, options());
    expect(result).toMatchObject({ ok: true, workspaces: [{ xoxc: 'xoxc-alpha-token-111', teamId: 'T111' }] });
    await captureSlackTokens(session, { ...options(), workspaceUrl: 'https://other.slack.com' });
    expect(session.subscriptions).toEqual([]);
    expect(session.commands.filter(method => method.startsWith('Network.'))).toEqual(['Network.getCookies']);
  });

  it('cannot add a trusted storage origin through a caller-supplied start URL', async () => {
    const page = syntheticPage([ALPHA], LOCAL_CONFIG);
    const callerOptions = { ...options(), startUrl: ALPHA };
    const result = await captureSlackTokens(page.session, callerOptions);
    expect(result.ok).toBe(false);
    expect(page.reads).toEqual([]);
  });

  it('canonicalizes an enterprise workspace in local storage', async () => {
    const page = syntheticPage([CLIENT], JSON.stringify({ teams: [
      { url: ALPHA, token: 'xoxc-other' },
      { url: 'https://GRID.enterprise.Slack.com:443/', token: 'xoxc-selected' },
    ] }));
    const workspaceUrl = 'https://grid.enterprise.slack.com';
    const result = await captureSlackTokens(page.session, { ...options(), workspaceUrl });
    expect(page.cookieQueries).toEqual([['Network.getCookies', { urls: [workspaceUrl + '/api/auth.test'] }]]);
    expect(result).toEqual({ ok: true, xoxd: 'xoxd-fixture',
      workspaces: [{ workspaceUrl, xoxc: 'xoxc-selected' }] });
    expect(JSON.stringify(page.replies)).not.toMatch(/alpha|beta/i);
  });
});

describe('SLACK_CLIENT_URL', () => {
  it('targets the client, not the Slack home page', () => {
    expect(SLACK_CLIENT_URL).toBe('https://app.slack.com/client');
  });
});

describe('captureSlackTokens', () => {
  const SLACK_COOKIES = [{ name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-session-abc' }];

  it('fails immediately on a resolved Page.navigate errorText', async () => {
    const calls: string[] = [];
    const session: CdpSession = {
      ...makeFakeSession(),
      async send<T>(method: string): Promise<T> {
        calls.push(method);
        return (method === 'Page.navigate' ? { errorText: 'CANARY' } : {}) as T;
      },
    };
    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock(), timeoutMs: 1000 });
    expect(result).toMatchObject({ ok: false, reason: 'navigation_failed' });
    expect(JSON.stringify(result)).not.toContain('CANARY');
    expect(calls).toEqual(['Runtime.enable', 'Page.navigate']);
  });

  it('rejects overflowing timers before sending CDP commands', async () => {
    const session = makeFakeSession();
    const result = await captureSlackTokens(session, { ...captureDeps, timeoutMs: 2147483648, now: advancingClock(1e9) });
    expect(result).toMatchObject({ ok: false, reason: 'invalid_timeout' });
    expect(session.commands).toEqual([]);
  });

  it('navigates to the client URL by default', async () => {
    const navigated: string[] = [];
    const base = makeFakeSession({
      localConfig: LOCAL_CONFIG,
      cookies: SLACK_COOKIES,
    });
    const session: CdpSession = {
      ...base,
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Page.navigate') navigated.push(String(params?.url));
        return base.send<T>(method, params);
      },
    };

    await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });

    expect(navigated).toEqual([SLACK_CLIENT_URL]);
  });

  it('times out when there is no matching local record', async () => {
    const session = makeFakeSession({ cookies: SLACK_COOKIES });

    const result = await captureSlackTokens(session, {
      ...captureDeps,
      now: advancingClock(),
      timeoutMs: 3000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('capture_timeout');
  });

  it('reports no_cookie when a session is found but the d cookie is missing', async () => {
    const session = makeFakeSession({
      localConfig: LOCAL_CONFIG,
      cookies: [],
    });

    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no_cookie');
  });

  it('reports devtools_unreachable when the session breaks during setup', async () => {
    const session = makeFakeSession({ throwOn: 'Runtime.enable' });

    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('devtools_unreachable');
  });

  it('reports no_cookie without exposing ambiguous values', async () => {
    const session = makeFakeSession({
      localConfig: LOCAL_CONFIG,
      cookies: [...SLACK_COOKIES, { name: 'd', domain: 'alpha.slack.com', value: 'xoxd-other' }],
    });
    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });
    expect(result).toMatchObject({ ok: false, reason: 'no_cookie' });
    expect(JSON.stringify(result)).not.toMatch(/xox[cd]-/);
  });

  // Without a liveness probe this waited out the full timeout — five minutes
  // by default — then told the user to finish signing in inside a window that
  // no longer existed.
  it('reports browser_closed instead of waiting out the timeout', async () => {
    const session = makeFakeSession({ dieAfterCalls: 3, cookies: SLACK_COOKIES });

    const result = await captureSlackTokens(session, {
      ...captureDeps,
      now: advancingClock(),
      timeoutMs: 300_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('browser_closed');
  });

  // An SSO redirect tears down the execution context, so this probe fails
  // transiently while the browser is perfectly alive. Treating one failure as
  // death aborts the sign-in at the moment the user is typing their password.
  it('survives transient probe failures without declaring the browser closed', async () => {
    const session = makeFakeSession({
      transientFailures: 3,
      cookies: SLACK_COOKIES,
      localConfig: LOCAL_CONFIG,
    });

    const result = await captureSlackTokens(session, {
      ...captureDeps,
      now: advancingClock(),
      timeoutMs: 60_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.workspaces.length).toBeGreaterThan(0);
  });

  it('fails closed when local storage cannot be read', async () => {
    const session = makeFakeSession({ cookies: SLACK_COOKIES, throwOn: 'Runtime.evaluate' });
    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });
    expect(result.ok).toBe(false);
    expect(session.commands).not.toContain('Network.getCookies');
  });

  function makeScriptedSession(script: {
    localConfigs?: Array<string | null>;
    cookies?: FakeOptions['cookies'];
    cookieReads?: NonNullable<FakeOptions['cookies']>[];
    /** 1-based liveness probes that fail, as a renavigating tab's do. */
    failingProbes?: number[];
  }) {
    const stats = { localConfigReads: 0, probes: 0 };
    const session: CdpSession = {
      on() { throw new Error('Unexpected subscription'); },
      async send<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'Storage.getCookies' || method === 'Network.getCookies') {
          return { cookies: script.cookieReads?.shift() ?? script.cookies ?? SLACK_COOKIES } as T;
        }
        if (method !== 'Runtime.evaluate') return {} as T;
        if (params?.expression === '1') {
          stats.probes += 1;
          if (script.failingProbes?.includes(stats.probes)) {
            throw new Error('CDP Runtime.evaluate failed: Execution context was destroyed');
          }
          return { result: { value: 1 } } as T;
        }
        stats.localConfigReads += 1;
        const configs = script.localConfigs ?? [null];
        const value = configs[Math.min(stats.localConfigReads, configs.length) - 1];
        return { result: { value: evaluatePage(params, value) } } as T;
      },
      close() {},
    };
    return { session, stats };
  }

  const countingSleep = () => {
    const calls: number[] = [];
    return { calls, sleep: async (ms: number) => void calls.push(ms) };
  };

  it('rereads stale storage while waiting for the delayed cookie', async () => {
    const { session } = makeScriptedSession({
      localConfigs: [LOCAL_CONFIG, null, LOCAL_CONFIG.replace('alpha-token-111', 'fresh')],
      cookieReads: [[], SLACK_COOKIES],
    });
    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock(100), timeoutMs: 2000 });
    expect(result).toMatchObject({ ok: true, workspaces: [{ xoxc: 'xoxc-fresh' }] });
  });

  it('keeps the original deadline for stale storage without a cookie', async () => {
    const { session, stats } = makeScriptedSession({ localConfigs: [LOCAL_CONFIG], cookies: [] });
    let t = 0;
    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA, timeoutMs: 720, now: () => t, sleep: async ms => { t += ms; },
    });
    expect(result).toMatchObject({ ok: false, reason: 'no_cookie' });
    expect(stats.localConfigReads).toBe(2);
    expect(t).toBe(720);
  });

  it('bounds a stalled cookie command by the sign-in deadline', async () => {
    const session = makeFakeSession({ localConfig: LOCAL_CONFIG });
    const send = session.send;
    session.send = async (method, params) => {
      if (method === 'Network.getCookies') await Bun.sleep(350);
      return send(method, params);
    };
    const start = Date.now();
    const result = await captureSlackTokens(session, { workspaceUrl: ALPHA, timeoutMs: 40 });
    expect(result.ok).toBe(false);
    expect(Date.now() - start).toBeLessThan(250);
  });

  it('does not retry an ambiguous cookie set until it looks valid', async () => {
    const { session, stats } = makeScriptedSession({
      localConfigs: [LOCAL_CONFIG], cookieReads: [[...SLACK_COOKIES, ...SLACK_COOKIES], SLACK_COOKIES],
    });
    expect(await captureSlackTokens(session, { ...captureDeps, now: advancingClock() }))
      .toMatchObject({ ok: false, reason: 'no_cookie' });
    expect(stats.localConfigReads).toBe(1);
  });

  it('finishes on the first poll without sleeping when a token is already there', async () => {
    const { session, stats } = makeScriptedSession({
      localConfigs: [LOCAL_CONFIG],
    });
    const { calls, sleep } = countingSleep();

    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA,
      sleep,
      now: advancingClock(),
      timeoutMs: 300_000,
    });

    expect(result).toEqual({
      ok: true,
      xoxd: 'xoxd-session-abc',
      workspaces: [{
        workspaceUrl: ALPHA, xoxc: 'xoxc-alpha-token-111', teamId: 'T111', teamName: 'Alpha Team',
      }],
    });
    // A single match ends capture without waiting for other workspaces.
    expect(stats.probes).toBe(0);
    expect(stats.localConfigReads).toBe(1);
    expect(calls).toEqual([]);
  });

  it('keeps polling until localStorage is populated, then stops early', async () => {
    const { session, stats } = makeScriptedSession({
      localConfigs: [null, null, LOCAL_CONFIG],
    });

    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA,
      sleep: async () => {},
      now: advancingClock(),
      timeoutMs: 300_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.workspaces.map((w) => w.workspaceUrl)).toEqual([
      'https://alpha.slack.com',
    ]);
    expect(stats.probes).toBe(2);
  });

  it('polls once per interval until the deadline, then times out', async () => {
    const { session, stats } = makeScriptedSession({});
    let t = 0;
    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA,
      sleep: async ms => { t += ms; },
      now: () => t,
      timeoutMs: 5000,
    });
    expect(result).toMatchObject({ ok: false, reason: 'capture_timeout' });
    expect(stats.localConfigReads).toBe(10);
    expect(stats.probes).toBe(10);
    expect(t).toBe(5000);
  });

  it('tells a headless run its saved session probably expired on timeout', async () => {
    const { session } = makeScriptedSession({});

    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA,
      sleep: async () => {},
      now: advancingClock(),
      timeoutMs: 3000,
      headless: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('capture_timeout');
    expect(result.message).toContain('re-run without --headless');
  });

  // Only a *consecutive* run of failures means the browser is gone. Two SSO
  // hops back to back fail three probes each, with one success between them.
  it('resets the probe-failure count after a successful probe', async () => {
    const { session } = makeScriptedSession({
      failingProbes: [1, 2, 3, 5, 6, 7],
      localConfigs: [null, null, null, null, null, null, null, LOCAL_CONFIG],
    });

    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA,
      sleep: async () => {},
      now: advancingClock(),
      timeoutMs: 300_000,
    });

    expect(result.ok).toBe(true);
  });

  it('declares the browser closed on the fourth consecutive failed probe', async () => {
    const { session, stats } = makeScriptedSession({ failingProbes: [1, 2, 3, 4, 5, 6] });

    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA,
      sleep: async () => {},
      now: advancingClock(),
      timeoutMs: 300_000,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('browser_closed');
    expect(stats.probes).toBe(4);
  });

  it('waits for the selected workspace even when a different one has already booted', async () => {
    const oneTeam = JSON.stringify({
      teams: { T111: { id: 'T111', domain: 'alpha', token: 'xoxc-alpha-token-111' } },
    });
    const { session, stats } = makeScriptedSession({ localConfigs: [oneTeam, oneTeam, LOCAL_CONFIG] });

    const result = await captureSlackTokens(session, {
      workspaceUrl: 'https://beta.slack.com',
      sleep: async () => {},
      now: advancingClock(),
      timeoutMs: 300_000,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.workspaces.map((w) => w.workspaceUrl)).toEqual([
      'https://beta.slack.com',
    ]);
    expect(stats.localConfigReads).toBe(3);
  });

  it('never puts a token value in a failure message', async () => {
    const { session } = makeScriptedSession({
      localConfigs: [LOCAL_CONFIG],
      cookies: [],
    });

    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('no_cookie');
    expect(result.message).not.toContain('xoxc-');
  });
});

describe('captureSlackTokens logging', () => {
  afterEach(() => resetSync());

  // Realistic token shapes, assembled at runtime so the literals never trip
  // secret scanning on push.
  const token = (prefix: string, ...parts: string[]) => [prefix, ...parts].join('-');
  const XOXC = token('xoxc', '7342581920', '7342581921', '8234567890123', '3f9c1e5b7a2d4c6e8f0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6a');
  const LOCAL_XOXC = token('xoxc', '1111111111', '2222222222', '3333333333333', '9e8d7c6b5a49382716059f8e7d6c5b4a39281706f5e4d3c2b1a0918273645546');
  const XOXD_BODY = 'Zm9vYmFyL2JhenF1eCtzb21lbG9uZ3ZhbHVl/YmF6cXV4+c29tZWxvbmd2YWx1ZQ==';
  const XOXD = token('xoxd', XOXD_BODY);
  const COOKIES = [{ name: 'd', domain: '.slack.com', path: '/', value: encodeURIComponent(XOXD) }];

  function captureLogs(): LogRecord[] {
    const records: LogRecord[] = [];
    configureLogging({ level: 'trace', verbose: false, sinks: { capture: (r) => records.push(r) } });
    return records;
  }

  const serialize = (records: LogRecord[]) =>
    JSON.stringify(records.map((r) => ({ category: r.category, message: r.message, properties: r.properties })));

  it('does not expose CDP errors or workspace URLs in failures, progress or logs', async () => {
    const records = captureLogs();
    const progress: string[] = [];
    const session = makeFakeSession();
    session.send = async () => { throw new Error('https://private.example/?token=' + XOXC); };
    const result = await captureSlackTokens(session, {
      workspaceUrl: ALPHA, onProgress: line => progress.push(line),
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, progress, serialize(records)])).not.toMatch(/https:|xoxc-/);
  });

  function expectNoSecrets(records: LogRecord[]): void {
    const output = serialize(records);
    for (const secret of [XOXC, LOCAL_XOXC, XOXD_BODY, encodeURIComponent(XOXD_BODY)]) {
      expect(output).not.toContain(secret);
    }
    expect(output).not.toContain('postData');
    expect(output).not.toContain('localConfig_v2');
  }

  it('logs the outcome without workspace data, tokens, cookies or request bodies', async () => {
    const records = captureLogs();
    const session = makeFakeSession({
      cookies: COOKIES,
      localConfig: JSON.stringify({
        teams: {
          T111: { id: 'T111', name: 'Alpha', domain: 'alpha', token: XOXC },
          T222: { id: 'T222', name: 'Beta', domain: 'beta', token: LOCAL_XOXC },
        },
      }),
    });

    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });

    expect(result.ok).toBe(true);
    const success = records.find((r) => r.message.join('').startsWith('Token capture succeeded'));
    expect(success?.level).toBe('info');
    expect(success?.properties.workspaces).toBe(1);
    expect(serialize(records)).not.toMatch(/T111|T222|beta|alpha|slack\.com/i);
    const cookie = records.find((r) => r.properties.method === 'Network.getCookies');
    expect(cookie?.properties.outcome).toBe('found');
    expectNoSecrets(records);
  });

  it.each([
    ['no_cookie', { localConfig: LOCAL_CONFIG, cookies: [] }],
    ['capture_timeout', { cookies: COOKIES }],
    ['devtools_unreachable', { throwOn: 'Runtime.enable' }],
  ] as const)('logs the typed failure reason %s at warning', async (reason, options) => {
    const records = captureLogs();

    const result = await captureSlackTokens(makeFakeSession(options as FakeOptions), {
      ...captureDeps,
      now: advancingClock(),
      timeoutMs: 3000,
    });

    expect(result.ok).toBe(false);
    const failure = records.find((r) => r.message.join('').startsWith('Token capture failed'));
    expect(failure?.level).toBe('warning');
    expect(failure?.properties.reason).toBe(reason);
    expectNoSecrets(records);
  });

  it('fails closed when the scoped cookie read fails without dumping the cookie store', async () => {
    const records = captureLogs();
    const session = makeFakeSession({
      localConfig: LOCAL_CONFIG,
      cookies: COOKIES,
      throwOn: 'Network.getCookies',
    });

    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });
    expect(result).toMatchObject({ ok: false, reason: 'no_cookie' });
    const failed = records.find((r) => r.properties.method === 'Network.getCookies');
    expect(failed?.level).toBe('debug');
    expectNoSecrets(records);
  });

  it('logs browser_closed when the session dies mid-wait', async () => {
    const records = captureLogs();

    const result = await captureSlackTokens(makeFakeSession({ dieAfterCalls: 3 }), {
      ...captureDeps,
      now: advancingClock(1),
    });

    expect(result.ok).toBe(false);
    const failure = records.find((r) => r.message.join('').startsWith('Token capture failed'));
    expect(failure?.properties.reason).toBe('browser_closed');
  });
});

it.each(['https://user@team.slack.com/', 'https://team%2eslack.com/', 'https://team.slack.com:444',
  'https://team.slack.com/?query=1', 'https://team.slack.com/#fragment'])('refuses unsafe raw localConfig origin %s', async url => {
  const raw = JSON.stringify({ teams: { T1: { url, token: 'xoxc-FAKE' } } });
  expect(await readConfig(raw, 'https://team.slack.com')).toEqual([]);
});

describe('scoped session headers', () => {
  const d = { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-session' };
  const dbd = { ...d, name: 'dbd', value: 'opaque%2F' };
  async function capture(cookies: NonNullable<FakeOptions['cookies']>, userAgent = 'Browser/1') {
    const session = makeFakeSession({ cookies: [d, ...cookies], userAgent, localConfig: LOCAL_CONFIG });
    const result = await captureSlackTokens(session, { ...captureDeps, now: advancingClock() });
    expect(session.commands).toEqual(['Runtime.enable', 'Page.navigate', 'Runtime.evaluate', 'Network.getCookies']);
    if (!result.ok) throw new Error(result.reason);
    return result;
  }

  it('reads the User-Agent in the storage evaluation and sanitizes it on the host', async () => {
    expect((await capture([])).userAgent).toBe('Browser/1');
    expect((await capture([], 'bad\r\nua')).userAgent).toBeUndefined();
  });

  it.each([
    ['.slack.com', '/', 'files'], ['alpha.slack.com', '/', 'workspace'],
    ['.alpha.slack.com', '/', 'workspace'], ['.slack.com', '/api', 'api'],
    ['alpha.slack.com', '/api/', 'api'], ['.slack.com', undefined, 'api'],
  ] as const)('limits %s %s to %s', async (domain, path, scope) => {
    const result = await capture([{ ...dbd, domain, path }]);
    expect(result.workspaces[0]).toMatchObject({ dbd: dbd.value, dbdDownloadScope: scope });
  });

  it('ignores expired, invalid, foreign and opaque cookies', async () => {
    const ignored = [
      { expires: 0 }, { session: false, expires: Date.now() / 1000 }, { session: false },
      { expires: NaN }, { domain: 'beta.slack.com' }, { path: '/client' }, { value: 'bad;cookie' },
      { partitionKeyOpaque: true }, { partitionKey: { topLevelSite: 'https://other.example' } },
      { partitionKey: { topLevelSite: 'https://slack.com', hasCrossSiteAncestor: true } },
    ].map(fields => ({ ...dbd, value: 'ignored', ...fields }));
    const current = { ...dbd, expires: -1, partitionKey: { topLevelSite: 'https://slack.com' } };
    expect((await capture([...ignored, current])).workspaces[0].dbd).toBe(dbd.value);
    expect((await capture(ignored)).workspaces[0]).not.toHaveProperty('dbd');
  });

  it('omits conflicting values and combines identical valid scopes in either order', async () => {
    const api = { ...dbd, path: '/api' };
    for (const cookies of [[api, dbd], [dbd, api]]) {
      expect((await capture(cookies)).workspaces[0].dbdDownloadScope).toBe('files');
      const [first, second] = cookies;
      const team = (await capture([first, { ...second, value: 'other' }])).workspaces[0];
      expect(team).not.toHaveProperty('dbd');
      expect(team).not.toHaveProperty('dbdDownloadScope');
    }
  });
});

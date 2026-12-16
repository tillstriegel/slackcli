// Bun preload for the CLI subprocess only. Never forward a Slack request.
import { appendFileSync } from 'node:fs';
const { HOME, SCENARIO } = process.env;
const fetchLocal = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  const local = /^http:\/\/127\.0\.0\.1:\d+\/json\/list$/.test(request.url);
  const event = line => appendFileSync(HOME + '/requests', line + '\n');
  if (local && request.method === 'GET' && request.redirect === 'manual' &&
      !request.headers.has('cookie') && !request.headers.has('authorization')) {
    event('discovery');
    return fetchLocal(url, init);
  }
  if (request.url !== 'https://alpha.slack.com/api/auth.test' ||
      request.method !== 'POST' || request.redirect !== 'manual' ||
      request.headers.get('cookie') !== 'd=xoxd-CANARY-cookie%2B' ||
      await request.text() !== 'token=xoxc-CANARY-alpha') {
    event('unexpected');
    throw new Error('xoxc-CANARY-request');
  }
  event('auth.test');
  if (SCENARIO === 'verifying') await Bun.sleep(600);
  if (SCENARIO === 'redirect') return Response.redirect('https://outside.example/');
  if (SCENARIO === 'denied') return Response.json({ ok: false, error: 'xoxc-CANARY-denied' });
  return Response.json({
    ok: true, team_id: SCENARIO === 'mismatch' ? 'TB' : 'TA', user_id: 'UA',
    url: SCENARIO.startsWith('missing-url') ? undefined : SCENARIO === 'wrong-url' ? 'https://beta.slack.com' : 'https://alpha.slack.com/', team: 'xoxc-CANARY-name',
  });
};

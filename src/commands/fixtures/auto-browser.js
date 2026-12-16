#!/usr/bin/env bun
// A child process with a real loopback discovery endpoint and WebSocket.
import { appendFileSync, writeFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const { HOME, SCENARIO } = process.env;
const profile = process.argv.find(arg => arg.startsWith('--user-data-dir=')).split('=')[1];
const record = line => appendFileSync(HOME + '/events', line + '\n');
writeFileSync(HOME + '/argv', JSON.stringify(process.argv));
writeFileSync(HOME + '/pid', String(process.pid));
console.error('xoxc-CANARY-child-error');
if (SCENARIO === 'exit') process.exit(3);

let cookieReads = 0;
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req, server) {
    if (new URL(req.url).pathname === '/json/list') {
      return Response.json([{ type: 'page', webSocketDebuggerUrl:
        'ws://127.0.0.1:' + server.port + '/devtools/page/ABC' }]);
    }
    if (SCENARIO === 'attach') return new Response('xoxc-CANARY-attach', { status: 403 });
    if (!server.upgrade(req)) return new Response(null, { status: 400 });
  },
  websocket: {
    message(ws, input) {
      const { id, method, params } = JSON.parse(input);
      record(method);
      const reply = result => ws.send(JSON.stringify({ id, result }));
      switch (method) {
        case 'Runtime.enable':
          if (SCENARIO === 'protocol') {
            ws.send(JSON.stringify({ id, error: { message: 'xoxd-CANARY-protocol' } }));
            return;
          }
          break;
        case 'Page.navigate':
          record(params.url);
          if (SCENARIO === 'navigation') {
            reply({ errorText: 'xoxc-CANARY-navigation' });
            return;
          }
          break;
        case 'Runtime.evaluate': {
          const team = { id: 'TA', domain: 'alpha', token: 'xoxc-CANARY-alpha' };
          if (SCENARIO === 'missing-url' || SCENARIO === 'keyed') delete team.id;
          if (SCENARIO === 'delayed') {
            delete team.id;
            team.url = 'https://ALPHA.slack.com:443/client/TA/C1';
            if (cookieReads === 0) team.token = 'xoxc-CANARY-stale';
          }
          let teams = [team, { domain: 'beta', token: 'xoxc-CANARY-beta' }];
          if (SCENARIO === 'keyed') teams = { TB: team };
          if (SCENARIO === 'duplicate') teams.push(team);
          const origin = ['origin', 'interrupt'].includes(SCENARIO) ? 'https://sso.example' : 'https://app.slack.com';
          const value = runInNewContext(params.expression, {
            origin, location: { origin },
            navigator: {
              get userAgent() {
                if (origin !== 'https://app.slack.com') record('unexpected');
                return ['missing-ua', 'missing-both'].includes(SCENARIO) ? undefined : 'Browser/CANARY';
              },
            },
            localStorage: { getItem(key) { record(key); return JSON.stringify({ teams }); } },
          });
          reply({ result: { value } });
          return;
        }
        case 'Network.getCookies': {
          record(JSON.stringify(params.urls));
          if (SCENARIO === 'delayed' && cookieReads++ === 0) {
            reply({ cookies: [] });
            return;
          }
          const cookie = { name: 'd', domain: '.slack.com', path: '/', value: 'xoxd-CANARY-cookie%2B' };
          if (SCENARIO === 'narrow') cookie.domain = 'alpha.slack.com';
          const cookies = [cookie];
          if (SCENARIO === 'cookie') cookies.push(cookie);
          if (!['missing-dbd', 'missing-both'].includes(SCENARIO)) {
            cookies.push({ ...cookie, name: 'dbd', value: 'CANARY%2F==' });
          }
          reply({ cookies });
          return;
        }
        case 'Browser.close':
          reply({});
          server.stop(true);
          return;
        default: record('unexpected');
      }
      reply({});
    },
  },
});
writeFileSync(profile + '/DevToolsActivePort', String(server.port));

# Testing

Tests use **Bun's native test runner**. There is no Jest, no Vitest, no config
file to learn.

```bash
bun test                                  # everything
bun test src/lib/curl-parser.test.ts      # one file
bun test --watch                          # while iterating
bun test -t "enterprise"                  # by test name
```

`bun test` also runs as a pre-commit hook and in CI, so a failing test blocks the
commit, not just the PR.

## Layout

Tests live **beside the code they cover**:

```
src/lib/curl-parser.ts
src/lib/curl-parser.test.ts
```

`src/lib/curl-parser.test.ts` is the reference: it is the most thoroughly
covered file in the repo and shows the house style. Read it before writing a new
suite.

## What is actually tested

Roughly two thirds of `src/lib` is test code, and the distribution is
deliberate:

- **Pure functions get exhaustive coverage** — parsers (`curl-parser`,
  `slack-url-parser`, `canvas-parser`, `mrkdwn`), the workspace key/resolution
  logic, and formatters. These carry the tricky rules, so they carry the tests.
- **Impure edges get seams, not mocks of the world.** `cdp-client` is driven
  through a `CdpSocket` interface so a session can be unit-tested with no
  browser; only `connectCdpSocket`, the untestable transport edge, is left
  uncovered — and it is kept a few lines long for exactly that reason.
- **Command files have thin tests.** They are argument plumbing; anything worth
  asserting should have been pushed down into `src/lib/`.

## Conventions

**Use `bun:test` imports directly.**

```ts
import { afterEach, describe, expect, it } from 'bun:test';
```

**Subclass rather than mock the network.** The established pattern for
`SlackClient` is a test subclass that overrides `request()` and records calls:

```ts
class TestSlackClient extends SlackClient {
  public readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  override async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ method, params });
    return { ok: true, /* canned response */ };
  }
}
```

This asserts on the *exact* method and params sent to Slack — which is what
regressions actually look like here (a dropped `parse: 'none'`, a wrong endpoint
for one auth type).

**Never touch the real config.** Anything that writes to disk uses a temp
directory:

```ts
const dir = await mkdtemp(join(tmpdir(), 'slackcli-'));
afterEach(() => rm(dir, { recursive: true, force: true }));
```

**Restore environment variables.** `browser-launcher.test.ts` snapshots and
restores `SLACKCLI_BROWSER`, `SLACKCLI_BROWSER_PROFILE`, `PATH`, and
`LOCALAPPDATA` — a developer with one of those set locally must not see
different results from CI.

**Test both auth types** whenever you touch a method that branches on
`auth_type`. That branch is where this codebase's bugs live.

**Name the behaviour, not the function.** Existing tests read like
`it('honours SLACKCLI_BROWSER over the built-in table')` and
`it('returns null when SLACKCLI_BROWSER points at nothing, rather than falling
back')` — the name states the rule, so a failure tells you what broke without
opening the file.

**No network, no real Slack, no live credentials.** Tests must pass offline on a
machine that has never authenticated.

## CI

Three workflows exercise tests:

- **Tests** (`test.yml`) — `unit-tests` runs `bun test`; `integration-tests`
  builds the binary and smoke-tests `--help` and `--version` on the real
  artefact.
- **CI** (`ci.yml`) — lints workflow files with `actionlint`, then type-checks,
  builds, verifies the binary runs, and enforces the 150 MB size budget.
- **SonarQube Cloud** (`sonar.yml`) — runs
  `bun test --coverage --coverage-reporter=lcov` and uploads the analysis plus
  `coverage/lcov.info` to SonarQube Cloud. It is non-blocking for now (see
  [build and release](build-and-release.md#sonarqube-cloud)).

To produce the same coverage report locally, run
`bun test --coverage --coverage-reporter=lcov`. It writes `coverage/lcov.info`,
which is git-ignored.

See [build and release](build-and-release.md).

## Privacy fork verification

Run with the pinned Bun and a throwaway HOME/TMPDIR. `privacy-hardening.test.ts`
exercises browser and SDK transport boundaries with fake credentials, including
unsafe origins/methods, redirects, upload validation and proxy rejection.
`sdk-http-transport.test.ts` keeps the SDK's selected Axios HTTP adapter and
intercepts Node HTTP requests with writable/readable streams in an isolated
process. It checks credentialed redirect refusal and proxy suppression without
creating sockets; it does not test real TLS, DNS or live Slack behavior.
`privacy-auth.test.ts` tests real CLI stdin/output against intercepted network;
`workspace-security.test.ts` tests modes and linked-path rejection. Explicit log
tests opt in. No real Slack, Keychain, clipboard or browser profile is used.
Update commands are tested offline. On POSIX, `login-auto.test.ts` runs the CLI
against a child process serving fake DevTools over loopback HTTP and WebSocket.
A Bun preload intercepts the HTTPS fetch boundary and checks the exact Slack
URL, form, cookie and redirect policy. It never forwards Slack requests.
The suite checks browser shutdown, interruption, cookie scope, identity,
logout during verification, navigation errors, timer bounds, output redaction
and file modes. Paused writes test both logout modes against concurrent
workspace changes. The migration test replaces Keychain deletion with a stub.
Signal tests interrupt verification and check that a surviving helper keeps
the profile locked. On macOS, the Linux shutdown test starts a private macOS
group before selecting the Linux code path in a subprocess. A compiled CLI test runs in a directory with hostile dotenv
and bunfig files. Subprocess tests reject verbose fetch diagnostics from
the environment and dotenv before any credential request. On macOS, a
stand-in checks process group and session IDs without Keychain access.
Launcher tests
use dummy directories and processes to check traversal, exclusive profile
ownership and cleanup when an unrelated process has a similar argument.
Run it with outbound networking denied except for loopback. `browser-auth.test.ts`
evaluates the storage expression in synthetic JavaScript contexts and changes
the document origin between evaluations to test navigation races. Synthetic
requests use body getters to detect any read, including when the declared
encoding or multipart boundary is wrong. Tests check that capture never
subscribes to traffic. They also check that duplicate workspace records stop
projection, that malformed or competing cookies fail in either order, and
that known shared hosts are rejected before the first CDP command.
Inherited Sonar jobs are original-repository-only. Test job failures are no
longer masked.

# SlackCLI privacy fork

Version `0.13.0-till.4` identifies this fork. It keeps regular Slack reads,
searches, messages and files. Requested Slack operations send credentials and
request data to Slack; results can contain private data on stdout. This is not
a promise of zero data egress. No real Slack account was used to test this fork.

## Network policy

- Standard API calls use the pinned SDK base `https://slack.com/api/`, with
  absolute method URLs disabled, proxies disabled and no automatic redirects.
- Browser credentials require an HTTPS workspace origin under `*.slack.com`,
  including enterprise subdomains. `app.slack.com` is an app entry point, not a
  workspace origin. The apex, userinfo, encoded authority, trailing dot,
  nondefault ports, paths, queries and fragments are refused. A root slash and
  explicit port 443 normalize to the origin.
- API methods must be dotted Slack method names. Browser API and upload POSTs
  refuse all 3xx responses. Upload URLs must use HTTPS on `slack.com` or its
  subdomains and are checked before file bytes are read.
- The shared request boundary refuses `files.uploadV2` and legacy `files.upload`
  before invoking the SDK or reading file parameters. The compound SDK helper
  can post bytes to server-provided URLs outside this policy; disabling absolute
  API method URLs does not protect that path. Uploads use `uploadFileExternal`
  with destination checks; the actual `files.getUploadURLExternal` and
  `files.completeUploadExternal` API methods remain available.
- Downloads, including every redirect hop, allow only HTTPS on `slack.com`,
  `*.slack.com`, `slack-edge.com` or `*.slack-edge.com`. Credentials are attached
  only on Slack hosts, never on the CDN. Downloads allow at most five redirects.
  Userinfo, nondefault ports and ambiguous authorities are refused for files too.
- Slack requests fail before transport if any `HTTP_PROXY`, `HTTPS_PROXY` or
  `ALL_PROXY` variable (upper or lower case) is set, even with `NO_PROXY`.
  Unset these for the CLI. System VPNs, DNS, TLS trust and local host security
  remain outside this policy.

There are no telemetry sinks. Background GitHub checks, upstream self-update
and explicit update checks are disabled without an environment override.
`update` and `update check` give an offline explanation.

Compiled binaries ignore `.env` and `bunfig.toml` in the working directory.
Run source commands only in a trusted directory. SlackCLI rejects
`BUN_CONFIG_VERBOSE_FETCH` before capture and Slack requests because Bun
can write credentials to standard error outside the CLI's logging controls.

## Automatic browser login

`slackcli auth login-auto --workspace-url https://team.slack.com` requires
one explicit workspace origin. SlackCLI checks the origin and proxy environment
before starting a dedicated browser. One expression checks the document and
location origins against `https://app.slack.com`, reads storage and gets the
browser's User-Agent. SlackCLI accepts only one matching team record. It
waits for that record and its session cookie together. Expired persistent
cookies are ignored. Exactly one `d` cookie must apply to the workspace's
`/api/auth.test` URL. API and file requests can use different
Slack hosts and paths, so capture requires an unpartitioned domain cookie
for `.slack.com` with path `/`. SlackCLI does not intercept requests or read
their bodies.

The same scoped cookie query can supply an optional `dbd` cookie. SlackCLI
ignores expired or invalid values, opaque or cross-site partitions and
cookies outside the selected workspace. Conflicting values cause SlackCLI
to omit `dbd`. It never requests the entire cookie store.

Browser API calls, including the first `auth.test`, replay the captured
User-Agent and optional `dbd`. The User-Agent can identify your browser
and OS. Slack-hosted downloads also use it. On each download hop, SlackCLI
sends `dbd` only to the selected workspace for a workspace root cookie, or
to that workspace and `files.slack.com` for a `.slack.com` root cookie.
For all other scopes and cURL imports, only API calls receive `dbd`. CDN requests
receive neither the captured User-Agent nor credentials.

The Chrome DevTools Protocol (CDP) endpoint on loopback is unauthenticated.
While the browser is open, a local process that can reach the port, including
one running as your user, could control the browser or read session credentials.
The profile lock does not prevent this access. Use a trusted machine and browser.

SlackCLI closes the browser before verifying the credentials through
the selected Slack workspace's HTTPS `auth.test` endpoint. Slack must return
the selected origin and confirm any team ID found in storage. The same redirect,
proxy and local file restrictions apply as for manual browser login. No
captured credential is sent by SlackCLI to the browser vendor, an identity
provider, analytics, a model or another external service.

**The browser has its own network traffic.** It may contact its vendor, and
Slack's sign-in flow may share information with your identity provider or other
services. SlackCLI cannot guarantee browser-wide isolation. The browser may
use the operating system's key store for its own data. SlackCLI retains the
dedicated profile in `~/.config/slackcli/browser-profile/`, even if validation
fails. Treat it as a live session. `auth logout` clears the local workspaces
and owned browser profile. With `--keep-browser-session`, it still clears
workspace credentials. Both modes exclude other workspace changes until
the write finishes.
Automatic login rejects custom browser profiles. Logout cannot clear sessions
in custom directories used by older builds.

The offline tests use synthetic credentials, a loopback browser fixture and
simulated Slack API responses. They do not verify live Slack or SSO behavior.

## Local credentials

Use `auth login --token-stdin` for one standard token, or
`auth login-browser --tokens-stdin --workspace-url https://team.slack.com` for
JSON with `xoxd` and `xoxc` fields. Pipe from an owner-only local file or a local
clipboard tool. Do not type secrets into shell commands. `auth parse-curl`
accepts local stdin or an explicitly requested `--from-clipboard`; it never
prints credential values or prefixes. Interactive secret entry fails closed
before changing terminal state. Legacy token flags and positional cURL input
remain available with warnings because argv and shell history expose secrets.
Standard access tokens include `xoxb-`, `xoxp-`, `xoxe.xoxb-` and `xoxe.xoxp-`.
Refresh tokens (`xoxe-`) and browser tokens are refused by standard login.

Credentials, including any `dbd` cookie, remain plaintext in
`~/.config/slackcli/workspaces.json` alongside the captured User-Agent. The
credential directory and file use owner-only POSIX modes (0700/0600), repaired
on existing paths. Symlinked config paths and symlinked or hard-linked files
are refused. This protects against casual access by other users, not malware
running as your user or a hostile process racing path changes. File writes are
not crash-atomic; maintain private backups. Windows needs private filesystem
ACLs; POSIX modes do not provide the same guarantee there.

Keychain writes and migration to Keychain are disabled: the inherited
`security -w` write puts secrets in argv. Existing Keychain profiles can still
be read/deleted or explicitly migrated to file; failed writes never fall back
silently to plaintext. No custom encryption has been added.

Diagnostic logs are off by default. Opt in with `-v` or an explicit
`SLACKCLI_LOG_LEVEL` (`info`, `debug`, etc.). Logs stay on local disk/stderr,
redact credentials, and exclude request values. Review logs and CLI output
before sharing: IDs and system details can still be sensitive. Usage errors
use generic output so unknown arguments cannot expose pasted credentials.

Public dependency downloads are part of development, not runtime telemetry.
The exact Axios override is 1.20.0; the OSV version query returned no advisories
on 2026-10-01. This is a dated advisory check, not a guarantee about all future
vulnerabilities. Fork workflows cannot publish releases, Homebrew updates,
Pages or Sonar scans to inherited destinations.

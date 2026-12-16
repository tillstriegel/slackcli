# Authentication in the privacy fork

Standard app tokens and browser session credentials are supported. Standard
credentials use the Slack SDK; browser credentials use a validated Slack
workspace origin. See [PRIVACY.md](../../PRIVACY.md) for the full policy.

## 1. Standard Slack app tokens

Create a Slack app with the scopes required by your commands. Save its token
in an owner-only local file, then read it through stdin:

```bash
slackcli auth login --token-stdin --workspace-name="My Team" < token.txt
# macOS, when the token is already on your local clipboard:
pbpaste | slackcli auth login --token-stdin --workspace-name="My Team"
```

The token is checked with Slack `auth.test` before storage. Do not write token
values into shell commands or history. Legacy `--token` remains with a warning
because it exposes the value in argv and shell history.
Standard login accepts `xoxb-` and `xoxp-` access tokens, including rotated
`xoxe.xoxb-` and `xoxe.xoxp-` forms. It refuses refresh tokens (`xoxe-`) and
browser tokens. Rotation does not change the stored bot/user type.

Useful scopes, by what you want to do:

| Task | Scopes |
|---|---|
| List channels | `channels:read`, `groups:read`, `im:read`, `mpim:read` |
| Read history | `channels:history`, `groups:history`, `im:history`, `mpim:history` |
| Send / edit messages | `chat:write` |
| React | `reactions:write` |
| Upload files | `files:write` |
| Search messages | `search:read` (user tokens only) |
| Read canvases | `files:read` |

## 2. Browser credentials from a local cURL request

Copy a Slack API request from your own browser DevTools with **Copy as cURL**.
Supply the saved request through stdin or explicitly read the clipboard:

```bash
slackcli auth parse-curl --login < curl-command.txt
pbpaste | slackcli auth parse-curl --login
slackcli auth parse-curl --from-clipboard --login
```

The command extracts credentials locally. Without `--login`, it reports only
safe workspace metadata and whether credentials were found. Credential values
and prefixes are never displayed. Protect the request file like a token file.
Interactive secret paste is disabled before the terminal starts reading it.
Legacy positional cURL input warns about argv/history exposure.

With `--login`, SlackCLI uses the copied User-Agent and optional `dbd`
cookie for the first verification request and later API calls. It accepts
quoted User-Agent values from `-H`, `--header`, `-A` or `--user-agent` and
can read URL-encoded token bodies. Invalid or duplicate `dbd` values
stop the import. The copied request does not show the cookie's domain
or path, so SlackCLI omits this cookie from downloads.

## 3. Manual browser token entry

An owner-only local JSON file can contain `xoxd` and `xoxc` string fields:

```bash
slackcli auth login-browser --tokens-stdin \
  --workspace-url=https://yourteam.slack.com < browser-tokens.json
```

The workspace URL must be an HTTPS Slack workspace origin. Enterprise
subdomains are supported. Paths, queries, fragments, userinfo, nondefault
ports and `app.slack.com` are refused. A trailing root slash normalizes safely.
Legacy `--xoxd`/`--xoxc` flags remain with a warning; prefer stdin.

Manual token entry and older profiles use the default User-Agent when
none was saved. If Slack returns HTTP 403, sign in again with `login-auto`
or import a fresh browser request with `parse-curl --login`.

Browser-only features include drafts and arbitrary thread-reply lookup.
Standard tokens keep their normal read, search and message behavior, subject
to Slack scopes and token-type restrictions.

## 4. Automatic browser login

```bash
slackcli auth login-auto --workspace-url https://yourteam.slack.com
```

Sign in to that workspace in the window SlackCLI opens. SlackCLI monitors
one tab. If SSO finishes in a popup or another tab, you may need to open
`https://app.slack.com/client` in the original tab and select your workspace.
SlackCLI closes the window, checks the session with Slack and saves just the
selected identity. Slack must confirm the selected workspace URL. Other
workspaces in the same client are ignored. Duplicate workspace matches or
multiple applicable `d` cookies stop login. Automatic login requires one unpartitioned `d` cookie
for the whole `.slack.com` domain and path `/`. Session cookies are accepted.
An expired persistent cookie does not end the wait for sign-in.

SlackCLI saves the browser's User-Agent and an optional `dbd` cookie.
Conflicting `dbd` values are omitted. Signing in again without this cookie
clears the previous value. SlackCLI uses the User-Agent for API calls and
Slack-hosted downloads. Only root-path cookies allow `dbd` on downloads
from the workspace, and only a shared `.slack.com` root cookie allows it
on `files.slack.com`. CDN downloads receive no credentials.

- Supply exactly one workspace origin. Use `https://yourteam.slack.com` or
  `https://yourteam.enterprise.slack.com`. Shared hosts such as
  `app.slack.com` and channel links are refused.
- Use `--timeout 600` to allow ten minutes for sign-in. The default is 300 seconds.
  The accepted range is 1 to 2,147,483 whole seconds.
- Use `--headless` only when the dedicated profile already has a working session.
  If it expires, run the command again with a visible window.
- SlackCLI looks for Chrome, Edge, Chromium or Brave. Set `SLACKCLI_BROWSER`
  only to the absolute path of a trusted executable. An invalid override
  stops login. On macOS, automatic login requires the system `/usr/bin/perl`
  to isolate browser processes within your login session.
  Automatic login uses only
  `~/.config/slackcli/browser-profile/`. Unset `SLACKCLI_BROWSER_PROFILE`.
  Run one automatic login at a time. The profile path cannot contain symlinks
  or parent directory references.
- Automatic login supports file storage only. Unset HTTP, HTTPS and ALL proxy
  environment variables, including lowercase variants.
- Unset `BUN_CONFIG_VERBOSE_FETCH` before signing in or making Slack requests.
  Bun's request diagnostics can expose credentials on standard error.

The browser may contact its vendor. Slack and your SSO provider may exchange
sign-in data. SlackCLI cannot restrict all browser traffic. The local DevTools
port is unauthenticated. While the browser is open, other processes on the
machine, including those running as your user, could access the session.
Use a trusted machine. See the [privacy policy](../../PRIVACY.md).

## Where credentials are stored

```bash
slackcli auth list
slackcli auth set-default T1234567
slackcli auth remove T1234567
slackcli auth logout
```

Profiles and default selection are preserved. `--profile <name>` works with
both stdin login paths. Logout clears the dedicated SlackCLI browser
profile by default. Use `--keep-browser-session` to retain it. If an earlier
build used a custom directory, clear that session separately. Logout never
deletes a custom directory. All logins, both logout modes, `set-default`,
`remove` and `migrate-secrets` share a lock until the changes are complete.
If another operation holds the lock, retry when it finishes. Normal logout
also checks profile ownership before removing credentials.

Credentials are stored locally as plaintext in `workspaces.json`, with POSIX
file mode 0600 in a 0700 credential directory. Existing modes are repaired.
Symlinked config paths and linked credential files are refused. These modes
are not encryption and Windows also requires suitable ACLs.

Keychain writes and migration **to** Keychain are disabled because the inherited
write command exposes secrets in argv. Existing Keychain profiles retain their
backend; refresh fails closed, with no silent plaintext fallback. Reading or
removing existing profiles and explicit migration back to file remain available:

```bash
slackcli auth migrate-secrets --to file --profile T1234567 --yes
```

Logging is off by default; `-v` or an explicit `SLACKCLI_LOG_LEVEL` opts in.
No real account authentication was used for the fork's tests.

Next: [workspaces and profiles](workspaces.md).

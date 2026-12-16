import type { AuthLock } from './auth-lock.ts';
import {
  captureOrigin, captureSlackTokens, openBrowserSession, validCaptureTimeout,
  type BrowserSessionFailure, type CaptureFailure,
} from './browser-auth.ts';
import { BrowserShutdownError, withAuthLock } from './browser-launcher.ts';
import { assertSafeSlackTransport, canonicalWorkspaceOrigin } from './slack-url-policy.ts';
import { getLogger } from '@logtape/logtape';
import { SlackClient } from './slack-client.ts';
import { addWorkspace, getWorkspace } from './workspaces.ts';
import type {
  StandardAuthConfig,
  BrowserAuthConfig,
  DbdDownloadScope,
  WorkspaceConfig,
  SecretBackend,
} from '../types/index.ts';
import { sanitizeUserAgent } from './user-agent.ts';
import { redactDiagnostic } from './log-redaction.ts';
import { extractSlackWorkspaceName } from './curl-parser.ts';

const logger = getLogger(['slackcli', 'auth']);

function logAuthenticated(authType: WorkspaceConfig['auth_type'], workspaceId: string, profileKey: string): void {
  logger.info('Authenticated {auth_type} workspace {workspace_id}', {
    auth_type: authType,
    workspace_id: workspaceId,
    profile_key: profileKey,
  });
}

function logAuthFailed(authType: WorkspaceConfig['auth_type'], error: unknown): void {
  logger.warn('{auth_type} authentication failed', {
    auth_type: authType,
    error_name: error instanceof Error ? error.name : 'UnknownError',
  });
}

// Result of a successful login: the stored config plus the profile key it was
// saved under (which may be user-chosen, the team_id, or auto-generated).
export interface AuthResult {
  config: WorkspaceConfig;
  profileKey: string;
}

// Authenticate with standard token
export async function authenticateStandard(
  token: string,
  workspaceName: string,
  profile?: string,
  secretBackend: SecretBackend = 'file'
): Promise<AuthResult> {
  assertSafeSlackTransport();
  return withAuthLock(lock => loginStandard(lock, token, workspaceName, profile, secretBackend));
}

async function loginStandard(
  lock: AuthLock,
  token: string, workspaceName: string, profile: string | undefined, secretBackend: SecretBackend
): Promise<AuthResult> {
  // Create a temporary config to test the token
  const tempConfig: StandardAuthConfig = {
    workspace_id: 'temp',
    workspace_name: workspaceName,
    auth_type: 'standard',
    token,
    token_type: /^(?:xoxe\.)?xoxb-/.test(token) ? 'bot' : 'user',
  };

  const client = new SlackClient(tempConfig);

  try {
    const authTest = await client.testAuth();

    // Update with real workspace info
    const config: StandardAuthConfig = {
      ...tempConfig,
      workspace_id: authTest.team_id,
      workspace_name: workspaceName || authTest.team,
      user_id: authTest.user_id,
    };

    // Save the workspace
    const profileKey = await addWorkspace(lock, config, profile, secretBackend);
    logAuthenticated(config.auth_type, config.workspace_id, profileKey);

    return { config, profileKey };
  } catch (error: any) {
    logAuthFailed(tempConfig.auth_type, error);
    throw new Error(`Authentication failed: ${error.message}`);
  }
}

// Authenticate with browser tokens
export async function authenticateBrowser(
  xoxdToken: string,
  xoxcToken: string,
  workspaceUrl: string,
  workspaceName?: string,
  profile?: string,
  secretBackend: SecretBackend = 'file',
  userAgent?: string,
  dbd?: string,
  dbdDownloadScope?: DbdDownloadScope,
): Promise<AuthResult> {
  const origin = canonicalWorkspaceOrigin(workspaceUrl);
  assertSafeSlackTransport();
  return withAuthLock(lock => loginBrowser(lock, xoxdToken, xoxcToken, origin, workspaceName, profile,
    secretBackend, { userAgent, dbd, dbdDownloadScope }));
}

// Automatic login already holds the profile lock through verification and save.
async function loginBrowser(
  lock: AuthLock,
  xoxdToken: string, xoxcToken: string, workspaceUrl: string, workspaceName: string | undefined,
  profile: string | undefined, secretBackend: SecretBackend,
  session: { userAgent?: string; dbd?: string; dbdDownloadScope?: DbdDownloadScope },
  expectedTeam?: { id?: string }
): Promise<AuthResult> {
  // Extract workspace name from URL if not provided
  const defaultName = extractSlackWorkspaceName(workspaceUrl);

  const userAgent = sanitizeUserAgent(session.userAgent);
  // Verify with the same browser headers that subsequent requests will use.
  const tempConfig: BrowserAuthConfig = {
    workspace_id: 'temp',
    workspace_name: workspaceName || defaultName,
    workspace_url: workspaceUrl,
    auth_type: 'browser',
    xoxd_token: xoxdToken,
    xoxc_token: xoxcToken,
    ...(userAgent ? { user_agent: userAgent } : {}),
    ...(session.dbd !== undefined ? { dbd_cookie: session.dbd, dbd_download_scope: session.dbdDownloadScope } : {}),
  };

  const client = new SlackClient(tempConfig);

  try {
    const authTest = await client.testAuth();

    // Automatic capture selects one origin. Never save a different identity
    // returned by Slack under that origin, even for a shared session cookie.
    if (expectedTeam && (
      authTest.ok !== true ||
      typeof authTest.team_id !== 'string' || !/^T[A-Z0-9]+$/.test(authTest.team_id) ||
      typeof authTest.user_id !== 'string' || !/^[UW][A-Z0-9]+$/.test(authTest.user_id) ||
      (expectedTeam.id !== undefined && expectedTeam.id !== authTest.team_id) ||
      captureOrigin(authTest.url) !== workspaceUrl
    )) throw new Error('Slack did not confirm the selected workspace');

    // Update with real workspace info
    const config: BrowserAuthConfig = {
      ...tempConfig,
      workspace_id: authTest.team_id,
      workspace_name: workspaceName || authTest.team,
      user_id: authTest.user_id,
    };

    // Save the workspace
    const profileKey = await addWorkspace(lock, config, profile, secretBackend);
    logAuthenticated(config.auth_type, config.workspace_id, profileKey);

    return { config, profileKey };
  } catch (error: any) {
    logAuthFailed(tempConfig.auth_type, error);
    // A server or transport error can reflect a header without its name.
    let message = error instanceof Error ? error.message : 'Browser login failed';
    if ([session.dbd, userAgent].some(value => value && message.includes(value))) {
      message = 'Browser login failed';
    }
    throw new Error(`Authentication failed: ${redactDiagnostic(message)}`);
  }
}

export interface AutoLoginOptions {
  headless?: boolean;
  workspaceUrl: string;
  timeoutMs?: number;
  onProgress?: (line: string) => void;
  secretBackend?: SecretBackend;
}

type AutoLoginFailure = BrowserSessionFailure | CaptureFailure | 'invalid_backend'
  | 'browser_failed' | 'workspace_mismatch' | 'authentication_failed';

export class AutoLoginError extends Error {
  constructor(readonly reason: AutoLoginFailure, message: string) {
    super(message);
  }
}

export async function authenticateAuto(options: AutoLoginOptions): Promise<void> {
  const workspaceUrl = captureOrigin(options?.workspaceUrl);
  if (!workspaceUrl) {
    throw new AutoLoginError('invalid_workspace', 'Supply one --workspace-url such as https://team.slack.com');
  }
  const { timeoutMs, headless, onProgress, secretBackend = 'file' } = options;
  if (timeoutMs !== undefined && !validCaptureTimeout(timeoutMs)) {
    throw new AutoLoginError('invalid_timeout', 'Invalid sign-in timeout.');
  }
  if (secretBackend !== 'file') throw new AutoLoginError('invalid_backend', 'Use file storage.');

  try {
    const browser = await openBrowserSession({ workspaceUrl, headless });
    if (!browser.ok) throw new AutoLoginError(browser.reason, browser.message);
    try {
      const capture = await captureSlackTokens(browser.session, { workspaceUrl, headless, timeoutMs, onProgress });
      if (!capture.ok) throw new AutoLoginError(capture.reason, capture.message);
      await browser.closeBrowser();
      const [team] = capture.workspaces;
      if (capture.workspaces.length !== 1 || team?.workspaceUrl !== workspaceUrl) {
        throw new AutoLoginError('workspace_mismatch', 'Could not identify one matching workspace.');
      }
      try {
        await loginBrowser(browser.lock, capture.xoxd, team.xoxc, workspaceUrl, undefined, undefined, 'file',
          { userAgent: capture.userAgent, dbd: team.dbd, dbdDownloadScope: team.dbdDownloadScope },
          { id: team.teamId });
      } catch {
        throw new AutoLoginError('authentication_failed', 'Could not verify or save the selected Slack workspace.');
      }
    } finally {
      await browser.stop();
    }
  } catch (error) {
    if (error instanceof AutoLoginError) throw error;
    if (error instanceof BrowserShutdownError) throw new AutoLoginError('browser_failed', error.message);
    throw new AutoLoginError('browser_failed', 'Could not complete the dedicated browser session.');
  }
}

// Get authenticated client for workspace
export async function getAuthenticatedClient(workspaceIdentifier?: string): Promise<SlackClient> {
  const workspace = await getWorkspace(workspaceIdentifier);

  if (!workspace) {
    logger.warn('No workspace resolved ({selector})', {
      selector: workspaceIdentifier ? 'explicit' : 'default',
    });
    if (workspaceIdentifier) {
      throw new Error(`Workspace not found: ${workspaceIdentifier}`);
    } else {
      throw new Error('No workspace configured. Run "slackcli auth login" first.');
    }
  }

  logger.debug('Using {auth_type} workspace {workspace_id}', {
    auth_type: workspace.auth_type,
    workspace_id: workspace.workspace_id,
  });
  return new SlackClient(workspace);
}

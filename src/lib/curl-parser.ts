/** Extract Slack authentication tokens from a copied cURL command. */
import { canonicalWorkspaceOrigin } from './slack-url-policy.ts';
import { sanitizeUserAgent } from './user-agent.ts';

export interface ParsedCurlResult {
  workspaceName: string;
  workspaceUrl: string;
  xoxd: string;
  xoxc: string;
  userAgent?: string;
  dbd?: string;
}

export interface ParseError {
  field: 'workspace' | 'xoxd' | 'xoxc' | 'dbd';
  message: string;
}

/**
 * Extract the workspace name (first subdomain segment) from a Slack workspace URL.
 * Handles both standard (myorg.slack.com) and enterprise (myorg.enterprise.slack.com) URLs.
 * Returns 'workspace' if the URL does not match.
 */
export function extractSlackWorkspaceName(url: string): string {
  const match = /https?:\/\/([\w.-]+)\.slack\.com/.exec(url);
  return match ? match[1].split('.')[0] : 'workspace';
}

/**
 * Request body of a cURL command: `--data-raw` or `--data`, followed by a
 * single-quoted ('…', $'…') or double-quoted ("…", $"…") value. Group 1 holds a
 * single-quoted body, group 2 a double-quoted one. `--data\s` cannot match
 * inside `--data-raw`, `--data-binary` or `--data-urlencode`, and a single scan
 * means the leftmost flag in the command wins.
 */
const DATA_BODY_PATTERN = /--data(?:-raw)?\s+\$?(?:'([^']+)'|"([^"]+)")/;

// Scan quoted options in order. Never execute the pasted command.
// Match quotes before trimming to avoid backtracking on long blank headers.
function sessionHeaders(input: string): { cookie: string; userAgent?: string } {
  const options = /(?:^|\s)(-H|--header|-A|--user-agent|-b|--cookie)\s+(?:'([^']*)'|"([^"]*)")/g;
  const cookies: string[] = [];
  let agent: string | undefined;
  for (const [, flag, single, double] of input.matchAll(options)) {
    const value = single ?? double;
    if (flag === '-A' || flag === '--user-agent') {
      agent ??= value;
    } else if (flag === '-b' || flag === '--cookie') {
      cookies.push(value.trimStart());
    } else if (/^cookie:/i.test(value)) {
      cookies.push(value.slice('Cookie:'.length).trimStart());
    } else if (/^user-agent:/i.test(value)) {
      // Preserve controls at both edges for the sanitizer to reject.
      agent ??= value.slice('User-Agent:'.length).replace(/^ +/, '');
    }
  }
  return { cookie: cookies.join('; '), userAgent: sanitizeUserAgent(agent) };
}

// RFC 6265 cookie-octet. Preserve the encoded value exactly as received.
export function isDbdCookieValue(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
    && !/[^\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]/.test(value);
}

/**
 * Parse a cURL command and extract Slack authentication tokens
 */
export function parseCurlCommand(curlInput: string): ParsedCurlResult {
  // Extract workspace URL — domain can be myorg.slack.com or myorg.enterprise.slack.com
  // The URL is either positional (curl 'https://...') or behind the --url flag
  // (curl --url 'https://...'), which Chrome 151+ DevTools emits for "Copy as cURL".
  const urlMatch = /(?:curl\s+|--url(?:\s+|=))['"]?(https?:\/\/[^'"\s]+)/i.exec(curlInput);
  let workspaceUrl: string;
  try {
    if (!urlMatch) throw new Error();
    const raw = urlMatch[1];
    const authority = /^https:\/\/[^/?#]+/i.exec(raw)?.[0];
    if (!authority) throw new Error();
    workspaceUrl = canonicalWorkspaceOrigin(authority);
  } catch {
    throw new CurlParseError('workspace', 'Could not find a safe Slack workspace URL in cURL command');
  }
  const workspaceName = extractSlackWorkspaceName(workspaceUrl);

  const { cookie: cookieHeader, userAgent } = sessionHeaders(curlInput);
  const xoxdMatch = /(?:^|;\s*)d=(xoxd-[^;]+)/.exec(cookieHeader);
  if (!xoxdMatch) {
    throw new CurlParseError('xoxd', 'Could not find xoxd token in cookie header (d=xoxd-...)');
  }
  const xoxdEncoded = xoxdMatch[1];
  const xoxd = decodeURIComponent(xoxdEncoded);

  const dbdMatches = [...cookieHeader.matchAll(/(?:^|;\s*)dbd=([^;]*)/g)];
  const dbd = dbdMatches[0]?.[1];
  if (dbdMatches.length > 1 || (dbd !== undefined && !isDbdCookieValue(dbd))) {
    throw new CurlParseError('dbd', 'Expected one valid dbd cookie in the cURL command');
  }

  // Extract xoxc token from data
  const dataMatch = DATA_BODY_PATTERN.exec(curlInput);
  const dataContent = dataMatch ? (dataMatch[1] ?? dataMatch[2] ?? '') : '';

  const xoxcMatch =
    /name="token".*?(xoxc-[a-zA-Z0-9-]+)/.exec(dataContent) ||
    /"token"\s*:\s*"(xoxc-[a-zA-Z0-9-]+)"/.exec(dataContent);
  const xoxc = xoxcMatch?.[1] ?? new URLSearchParams(dataContent).get('token');
  if (!xoxc || !/^xoxc-[a-zA-Z0-9-]+$/.test(xoxc)) {
    throw new CurlParseError('xoxc', 'Could not find xoxc token in request data');
  }

  return {
    workspaceName,
    workspaceUrl,
    xoxd,
    xoxc,
    ...(dbd !== undefined ? { dbd } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

/**
 * Custom error class for cURL parsing errors
 */
export class CurlParseError extends Error {
  public field: ParseError['field'];

  constructor(field: ParseError['field'], message: string) {
    super(message);
    this.name = 'CurlParseError';
    this.field = field;
  }
}

/**
 * Validate that a string looks like a cURL command
 */
export function looksLikeCurlCommand(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.startsWith('curl ') || trimmed.startsWith('curl\t');
}

import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { FastMCP } from 'fastmcp';
import { z } from 'zod';

import { jsonTextContent } from '../utils/format';

const CLIENT_ID_ENV = 'GOOGLE_OAUTH_CLIENT_ID';
const CLIENT_SECRET_ENV = 'GOOGLE_OAUTH_CLIENT_SECRET';
const REDIRECT_URI = 'http://127.0.0.1:53682/oauth2callback';
const TOKEN_PATH = join(homedir(), '.agent-teams-ai', 'gmail-oauth.json');
const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/gmail.send',
];
type OAuthTokens = {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  email: string;
};
let callbackServer: Server | null = null;
let pendingState: string | null = null;

function oauthConfig() {
  const clientId = process.env[CLIENT_ID_ENV]?.trim();
  const clientSecret = process.env[CLIENT_SECRET_ENV]?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(`Set ${CLIENT_ID_ENV} and ${CLIENT_SECRET_ENV} in the MCP server environment first.`);
  }
  return { clientId, clientSecret };
}

async function loadTokens(): Promise<OAuthTokens | null> {
  try {
    return JSON.parse(await readFile(TOKEN_PATH, 'utf8')) as OAuthTokens;
  } catch {
    return null;
  }
}

async function saveTokens(tokens: OAuthTokens) {
  await mkdir(join(homedir(), '.agent-teams-ai'), { recursive: true, mode: 0o700 });
  await writeFile(TOKEN_PATH, JSON.stringify(tokens), { mode: 0o600 });
}

async function tokenRequest(params: Record<string, string>) {
  const { clientId, clientSecret } = oauthConfig();
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      ...params,
    }),
  });
  const payload = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(payload.error_description ?? payload.error ?? 'Google OAuth failed'));
  return payload;
}

async function getTokens(): Promise<OAuthTokens> {
  const tokens = await loadTokens();
  if (!tokens) throw new Error('Gmail is not connected. Run gmail_connect first.');
  if (tokens.expires_at > Date.now() + 60_000) return tokens;
  if (!tokens.refresh_token) throw new Error('Gmail session expired. Run gmail_connect again.');
  const refreshed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  const updated: OAuthTokens = {
    ...tokens,
    access_token: String(refreshed.access_token),
    expires_at: Date.now() + Number(refreshed.expires_in ?? 3600) * 1000,
  };
  await saveTokens(updated);
  return updated;
}

async function gmailRequest(path: string, init: RequestInit = {}) {
  const tokens = await getTokens();
  const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${tokens.access_token}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const message = (payload as { error?: { message?: string } } | null)?.error?.message;
    throw new Error(message ?? `Gmail API error: HTTP ${response.status}`);
  }
  return payload as Record<string, unknown> | null;
}

function encodeMessage(to: string, subject: string, body: string) {
  const raw = [
    `To: ${to}`,
    `Subject: ${subject.replace(/[\\r\\n]/g, ' ')}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    body,
  ].join('\\r\\n');
  return Buffer.from(raw, 'utf8').toString('base64url');
}

export function registerGmailTools(server: Pick<FastMCP, 'addTool'>) {
  server.addTool({
    name: 'gmail_connect',
    description: 'Connect exactly one Google account to this local Agent Teams MCP server using Google OAuth. Open the returned URL and approve the requested Gmail permissions. Never ask for a Google password or verification code.',
    parameters: z.object({}),
    execute: async () => {
      const { clientId } = oauthConfig();
      if (callbackServer) throw new Error('A Gmail OAuth sign-in is already waiting for completion.');
      pendingState = randomBytes(24).toString('hex');
      const state = pendingState;
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        access_type: 'offline',
        prompt: 'consent',
        scope: SCOPES.join(' '),
        state,
      }).toString();
      callbackServer = createServer(async (request, response) => {
        const url = new URL(request.url ?? '/', REDIRECT_URI);
        if (url.pathname !== '/oauth2callback') {
          response.writeHead(404).end('Not found');
          return;
        }
        if (url.searchParams.get('state') !== pendingState || !pendingState) {
          response.writeHead(400).end('Invalid OAuth state. You can close this tab.');
          return;
        }
        const code = url.searchParams.get('code');
        if (!code) {
          response.writeHead(400).end('Google authorization was not completed. You can close this tab.');
          callbackServer?.close();
          callbackServer = null;
          pendingState = null;
          return;
        }
        try {
          const result = await tokenRequest({
            code,
            grant_type: 'authorization_code',
            redirect_uri: REDIRECT_URI,
          });
          const accessToken = String(result.access_token);
          const userResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
            headers: { authorization: `Bearer ${accessToken}` },
          });
          const user = (await userResponse.json()) as { email?: string };
          if (!user.email) throw new Error('Google did not return the account email.');
          const previousTokens = await loadTokens();
          const refreshToken = result.refresh_token ?? previousTokens?.refresh_token;
          await saveTokens({
            access_token: accessToken,
            ...(refreshToken ? { refresh_token: String(refreshToken) } : {}),
            expires_at: Date.now() + Number(result.expires_in ?? 3600) * 1000,
            email: user.email,
          });
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          response.end('<h2>Gmail connected</h2><p>You can close this tab and return to Agent Teams AI.</p>');
        } catch (error) {
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          response.end(error instanceof Error ? error.message : 'OAuth failed');
        } finally {
          callbackServer?.close();
          callbackServer = null;
          pendingState = null;
        }
      });
      await new Promise<void>((resolve, reject) => {
        callbackServer?.once('error', reject);
        callbackServer?.listen(53682, '127.0.0.1', resolve);
      });
      return jsonTextContent({
        authorizationUrl: authUrl.toString(),
        redirectUri: REDIRECT_URI,
        instructions: 'Open authorizationUrl, choose the one Google account you want to connect, approve access, then call gmail_status.',
      });
    },
  });

  server.addTool({
    name: 'gmail_status',
    description: 'Show whether the one locally connected Google account is authorized.',
    parameters: z.object({}),
    execute: async () => {
      const tokens = await loadTokens();
      return jsonTextContent(tokens ? { connected: true, account: tokens.email } : { connected: false });
    },
  });

  server.addTool({
    name: 'gmail_search',
    description: 'Search messages in the connected Gmail account. Returns message IDs, subjects, senders, dates, and snippets.',
    parameters: z.object({
      query: z.string().min(1).max(500),
      maxResults: z.number().int().min(1).max(25).default(10),
    }),
    execute: async ({ query, maxResults }) => {
      const result = await gmailRequest(`messages?q=${encodeURIComponent(query)}&maxResults=${maxResults}`);
      const messages = (result?.messages ?? []) as Array<{ id: string; threadId: string }>;
      const details = await Promise.all(messages.map(async ({ id }) => {
        const item = await gmailRequest(`messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`);
        return {
          id,
          threadId: item?.threadId,
          snippet: item?.snippet,
          headers: (item?.payload as { headers?: unknown[] } | undefined)?.headers ?? [],
        };
      }));
      return jsonTextContent(details);
    },
  });

  server.addTool({
    name: 'gmail_read',
    description: 'Read one message from the connected Gmail account, including its text body and attachment metadata.',
    parameters: z.object({ messageId: z.string().min(1) }),
    execute: async ({ messageId }) => {
      const item = await gmailRequest(`messages/${encodeURIComponent(messageId)}?format=full`);
      return jsonTextContent(item);
    },
  });

  server.addTool({
    name: 'gmail_create_draft',
    description: 'Create a draft in the connected Gmail account. This does not send it.',
    parameters: z.object({
      to: z.string().email(),
      subject: z.string().max(500),
      body: z.string().max(100000),
    }),
    execute: async ({ to, subject, body }) => {
      const result = await gmailRequest('drafts', {
        method: 'POST',
        body: JSON.stringify({ message: { raw: encodeMessage(to, subject, body) } }),
      });
      return jsonTextContent({ created: true, draft: result });
    },
  });

  server.addTool({
    name: 'gmail_send',
    description: 'Send an email from the connected account. Requires confirmSend=true for every send.',
    parameters: z.object({
      to: z.string().email(),
      subject: z.string().max(500),
      body: z.string().max(100000),
      confirmSend: z.literal(true),
    }),
    execute: async ({ to, subject, body }) => {
      const result = await gmailRequest('messages/send', {
        method: 'POST',
        body: JSON.stringify({ raw: encodeMessage(to, subject, body) }),
      });
      return jsonTextContent({ sent: true, message: result });
    },
  });

  server.addTool({
    name: 'gmail_archive',
    description: 'Archive a message by removing its INBOX label from the connected account.',
    parameters: z.object({ messageId: z.string().min(1) }),
    execute: async ({ messageId }) => {
      const result = await gmailRequest(`messages/${encodeURIComponent(messageId)}/modify`, {
        method: 'POST',
        body: JSON.stringify({ removeLabelIds: ['INBOX'] }),
      });
      return jsonTextContent({ archived: true, message: result });
    },
  });

  server.addTool({
    name: 'gmail_trash',
    description: 'Move a message to Gmail Trash. Requires confirmTrash=true. Permanent deletion is intentionally not exposed.',
    parameters: z.object({
      messageId: z.string().min(1),
      confirmTrash: z.literal(true),
    }),
    execute: async ({ messageId }) => {
      const result = await gmailRequest(`messages/${encodeURIComponent(messageId)}/trash`, { method: 'POST' });
      return jsonTextContent({ trashed: true, message: result });
    },
  });
}

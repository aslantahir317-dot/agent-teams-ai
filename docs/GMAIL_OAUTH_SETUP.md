# Gmail OAuth for Agent Teams AI

This optional integration adds Gmail tools to the full Agent Teams MCP server. It connects one Google account through OAuth; it never asks for or stores a Google password.

## Setup

1. Create a Google Cloud project and enable the Gmail API.
2. Configure the OAuth consent screen. If the app is in Testing, add the Google account you intend to connect as a test user.
3. Create an OAuth 2.0 **Desktop app** client.
4. Set these environment variables for the MCP server process:
   - `GOOGLE_OAUTH_CLIENT_ID`
   - `GOOGLE_OAUTH_CLIENT_SECRET`
5. Restart the MCP server and call `gmail_connect`. Open the returned authorization URL, sign in to the one account you want to use, and approve the scopes.
6. Call `gmail_status` to confirm the connected account.

The local callback listens only on `127.0.0.1:53682`. OAuth tokens are stored at `~/.agent-teams-ai/gmail-oauth.json` with owner-only file permissions. Do not commit this file or put OAuth secrets in source control.

## Tools

- `gmail_status`: connected account status.
- `gmail_search`, `gmail_read`: search and read messages.
- `gmail_create_draft`: create drafts without sending.
- `gmail_send`: sends only when the caller supplies `confirmSend: true`.
- `gmail_archive`: remove INBOX label.
- `gmail_trash`: moves a message to Trash only when `confirmTrash: true`.

Scopes are limited to email identity plus Gmail read, modify, compose, and send. Permanent deletion is not provided. This feature is registered in the full MCP profile, not the restricted management profile.

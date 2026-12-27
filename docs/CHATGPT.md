# ChatGPT Connection

Connect ChatGPT to a deployed Homebox MCP server as a custom MCP connector. Homebox MCP is an unofficial third-party server and is not affiliated with Homebox.

## Before You Start

ChatGPT:

- Use ChatGPT on the web. Custom MCP servers cannot be added in the mobile app.
- Your plan and workspace must allow custom MCP servers. OpenAI lists Business and Enterprise/Edu; in a Business workspace only admins and owners can add a server. If **Add custom MCP server** is missing, check the current rules in [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

Server:

- It is reachable over public HTTPS.
- `HOMEBOX_MCP_OAUTH_ENABLED=true` is set.
- `HOMEBOX_MCP_PUBLIC_URL` is the exact public MCP endpoint, for example `https://mcp.example.com/mcp`.
- `HOMEBOX_MCP_DATA_DIR` points to a persistent directory, so the connection survives a restart.

See [Deployment](DEPLOYMENT.md) and [OAuth Details](DEPLOYMENT.md#oauth-details).

## Step 1: Open custom MCP server dialog

In ChatGPT, open **Plugins** in the sidebar. Click **Add**, then choose **Add custom MCP server**.

![ChatGPT Plugins menu with Add and Add custom MCP server highlighted](../assets/docs/chatgpt/01-add-custom-mcp-server.png)

## Step 2: Fill the custom MCP server form

Fill the **Add custom MCP server** form:

![ChatGPT Add custom MCP server form](../assets/docs/chatgpt/02-add-custom-mcp-server-form.png)

| Field | Suggested value |
|---|---|
| **Icon** | [chatgpt-connector-icon.png](../assets/branding/chatgpt-connector-icon.png) — download the 256 x 256 PNG (4.4 KB, the limit is 10 KB) from the repository |
| **Name** | `Homebox` |
| **Description** | `Homebox items, locations, tags, maintenance and photos.` Keep it short; the form can reject a longer text |
| **Connection** | **Server URL** |
| **Server URL** | `https://mcp.example.com/mcp` — use the exact `HOMEBOX_MCP_PUBLIC_URL` of your deployment |
| **Authentication** | `OAuth` |
| **Advanced OAuth settings** | Leave closed; OAuth metadata is discovered from `/.well-known/oauth-protected-resource` |

Check **I understand and want to continue**, then click **Create as a plugin**.

## Step 3: Connect the Homebox app

After creation, ChatGPT shows the Homebox app card. Click **Connect Homebox**. The description on your card is the one you entered in step 2, so it can differ from the screenshot.

![ChatGPT Homebox app card with Connect Homebox button](../assets/docs/chatgpt/03-connect-homebox.png)

## Step 4: Authorize access to Homebox

ChatGPT opens the consent screen of your Homebox MCP server. It names the requesting application (`ChatGPT`, marked as reported by the application and not verified), the host that will receive the authorization code, the requested Homebox access, the MCP server URL and the client ID.

Only the destination host is verified. Continue only when you started the connection from that ChatGPT app.

![Homebox OAuth consent screen with login form](../assets/docs/chatgpt/04-oauth-authorize.png)

Enter your Homebox **Username or email** and **Password**. Keep **Stay logged in** checked: it asks Homebox for a token that is valid longer, so you have to reconnect less often. Click **Authorize**, or choose **Cancel** to deny access.

The password is sent once to the configured Homebox instance and is not stored by the MCP server. ChatGPT stores the OAuth token pair, so later tool calls work without `sessionKey`.

## Step 5: Use Homebox in a chat

After authorization, ChatGPT returns to the plugin. Install the plugin if ChatGPT offers it, start a new conversation, type `@` and select **Homebox**. Try a request that only reads data first, for example `List my Homebox locations`.

ChatGPT can ask for confirmation before it changes data.

# Agent Lab

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/shiraziai-1405/agent-lab)

Agent Lab is a small, configurable AI-agent workbench. The UI is a single HTML file; a Cloudflare Worker provides the API and D1 persists providers, agent definitions, runs, schedules, and public feedback.

## What is included

- Add OpenAI-compatible providers by URL, discover models, and save API keys encrypted at rest.
- Connect allowlisted MCP servers and select individual tools for each agent.
- Configure response caching and review reported token totals and cache hits.
- Load UI translations from external locale JSON files under `public/locales`.
- Create/import/export agent definitions as JSON, YAML (the supported YAML subset is documented in the starter), or Markdown with front matter.
- Run prompt-based agents and sequential prompt workflows; inspect status, output, errors, and logs.
- Publish agents to a small public directory, where visitors can leave a comment and an optional promotional link.
- Schedule runs at a configurable interval using a once-per-minute Worker Cron Trigger.
- View and stop schedules from the workspace.
- Trigger the GitHub Actions deployment workflow from the app's Deploy button.
- Connect one Telegram bot to an agent with a webhook protected by Telegram's secret-token header.
- Download generated HTML output. Previews run in a sandboxed iframe.

This is an initial deployable foundation, not a hosted multi-tenant SaaS: the admin bearer token is shared by operators, and public comments do not yet have accounts, moderation, or rate limiting. Do not expose the admin token. Add an authentication/abuse-control layer before opening a public production deployment.

## Deploy to Cloudflare from a phone

1. Select **Deploy to Cloudflare** above and sign in. The public repository opens in Cloudflare's browser-based deployment flow. Deploy the Worker and note its URL. The first deployment serves the app; the API stays in setup mode until D1 is configured.
2. In the Cloudflare dashboard, create a D1 database named `agent-lab-db` and copy its database ID. Do not bind it manually.
3. In GitHub **Settings → Secrets and variables → Actions**, add the repository secrets `D1_DATABASE_ID`, `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID`. Create a Cloudflare API token with Workers Scripts Edit and D1 Edit access. The workflow adds the D1 binding, applies all migrations, and deploys the Worker. Do not apply migration SQL manually.
4. In **Workers & Pages → agent-lab → Settings → Variables and Secrets**, add `ADMIN_TOKEN` and `PROVIDER_ENCRYPTION_KEY` as secrets. Set `PROVIDER_HOST_ALLOWLIST` and `MCP_HOST_ALLOWLIST` to comma-separated trusted hostnames.
5. In GitHub **Actions → Deploy Agent Lab → Run workflow**, run the deployment. Open the Worker URL and use the visual panel to connect providers, choose models, add existing MCP servers, and create agents.

This flow uses only Cloudflare and GitHub websites; no terminal or computer is required. The in-app Deploy button is optional and needs its own GitHub Actions token configuration.

The UI locale selector loads `public/locales/<language>.json`; add a locale file and translations there to extend the language list.

To enable the in-app Deploy button, add the Worker variables `GITHUB_OWNER`, `GITHUB_REPO`, and `GITHUB_WORKFLOW_FILE`, plus a `GITHUB_DEPLOY_TOKEN` secret with Actions write access to this repository. This is optional; the Cloudflare README button is the first-deployment entry point.

Persian setup instructions are in [`README.fa.md`](README.fa.md). The deployed UI also includes a short end-user guide at `/guide.html`.

The D1 database ID and secrets are intentionally not committed. Configure the listed Worker variables in Cloudflare dashboard settings for your deployment. Provider URLs must use HTTPS and match the exact host allowlist.

## Configure a provider and agent

Open the deployed Worker URL. Enter the `ADMIN_TOKEN` in the UI's admin-token field. Add a provider using an HTTPS base URL (usually ending in `/v1`), load its available models, select one, and enter its API key. The key is encrypted at rest using `PROVIDER_ENCRYPTION_KEY`.

Import a definition, or use this JSON shape. `cacheTtlSeconds` is optional (0-86400). Tool references are selected in the UI after connecting MCP servers:

```json
{
  "name": "HTML assistant",
  "providerId": "replace-with-provider-id",
  "prompt": "Answer the request and return a complete HTML document. Request: {{input}}",
  "outputFormat": "html",
  "cacheTtlSeconds": 300,
  "tools": [{ "serverId": "replace-with-mcp-server-id", "name": "tool_name" }]
}
```

For a sequential workflow, use a `steps` array. Each step is a prompt sent to the configured provider; `{{input}}` is the original request and `{{previous}}` is the preceding step's result:

```json
{
  "name": "Research and summarize",
  "providerId": "replace-with-provider-id",
  "steps": [
    { "name": "Draft", "prompt": "Draft an answer for: {{input}}" },
    { "name": "Format", "prompt": "Turn this into a complete HTML document: {{previous}}" }
  ],
  "outputFormat": "html"
}
```

YAML imports support ordinary scalar fields, indented `steps` items, and `|`/`>` multiline prompt blocks. Markdown imports use YAML front matter followed by the prompt body. JSON is accepted in `.json`, `.yaml`, and `.yml` files.

## Telegram

Set `TELEGRAM_AGENT_ID` as a Worker variable to the agent ID to run for incoming messages. Register the webhook URL:

`https://<worker-host>/api/telegram/webhook`

Use Telegram's `secret_token` value equal to the `TELEGRAM_WEBHOOK_SECRET` Worker secret. Telegram sends it in the `X-Telegram-Bot-Api-Secret-Token` header. The bot replies with the agent's text output; HTML output is sent as plain text.

## Local checks

Run the Worker locally after configuring a local D1 database and secrets with `npx wrangler dev`. Apply the schema locally first with `npx wrangler d1 migrations apply agent-lab-db --local`.

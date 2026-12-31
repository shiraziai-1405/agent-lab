# Agent Lab

Agent Lab is a small, configurable AI-agent workbench. The UI is a single HTML file; a Cloudflare Worker provides the API and D1 persists providers, agent definitions, runs, schedules, and public feedback.

## What is included

- Add OpenAI-compatible providers by URL, model, and a Cloudflare secret binding name. API keys are never entered into or returned by the UI.
- Create/import/export agent definitions as JSON, YAML (the supported YAML subset is documented in the starter), or Markdown with front matter.
- Run prompt-based agents and sequential prompt workflows; inspect status, output, errors, and logs.
- Publish agents to a small public directory, where visitors can leave a comment and an optional promotional link.
- Schedule runs at a configurable interval using a once-per-minute Worker Cron Trigger.
- View and stop schedules from the workspace.
- Trigger the GitHub Actions deployment workflow from the app's Deploy button.
- Connect one Telegram bot to an agent with a webhook protected by Telegram's secret-token header.
- Download generated HTML output. Previews run in a sandboxed iframe.

This is an initial deployable foundation, not a hosted multi-tenant SaaS: the admin bearer token is shared by operators, and public comments do not yet have accounts, moderation, or rate limiting. Do not expose the admin token. Add an authentication/abuse-control layer before opening a public production deployment.

## Deploy to Cloudflare

Requirements: Node.js/npm and a Cloudflare account with Workers, D1, and Wrangler access.

1. Install Wrangler locally: `npm install --save-dev wrangler`.
2. Create the D1 database: `npx wrangler d1 create agent-lab-db`. Copy its database ID into `wrangler.toml` at `database_id`.
3. Apply the schema: `npx wrangler d1 migrations apply agent-lab-db --remote`.
4. Configure provider hosts as an exact comma-separated hostname allowlist, e.g. `api.example.ai`. This is a security boundary: only allow hosts you control or trust.
5. Add secrets:
   - `npx wrangler secret put ADMIN_TOKEN`
   - For each provider, create a secret binding name of your choice, such as `OPENAI_API_KEY`: `npx wrangler secret put OPENAI_API_KEY`
   - Optional Telegram: `npx wrangler secret put TELEGRAM_BOT_TOKEN` and `npx wrangler secret put TELEGRAM_WEBHOOK_SECRET`
6. Deploy: `npx wrangler deploy`.

To deploy on each push to `main`, add GitHub repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The included GitHub Actions workflow applies D1 migrations and deploys the Worker. Set `PROVIDER_HOST_ALLOWLIST` in `wrangler.toml` or the Cloudflare Worker settings before adding providers.

For the in-app Deploy button, configure `GITHUB_OWNER`, `GITHUB_REPO`, and `GITHUB_WORKFLOW_FILE` as Worker variables and add the `GITHUB_DEPLOY_TOKEN` Worker secret with repository Actions write permission. The button dispatches the configured workflow on `main`; check the GitHub Actions page for the final deployment result.

Persian setup instructions are in [`README.fa.md`](README.fa.md). The deployed UI also includes a short end-user guide at `/guide.html`.

The D1 database ID and secrets are intentionally not committed. Configure the listed Worker variables in Wrangler for your deployment. Provider URLs must use HTTPS and match the exact host allowlist.

## Configure a provider and agent

Open the deployed Worker URL. Enter the `ADMIN_TOKEN` in the UI's admin-token field. Add a provider using an HTTPS base URL (usually ending in `/v1`), model, and the secret binding name you created with Wrangler.

Import a definition, or use this JSON shape:

```json
{
  "name": "HTML assistant",
  "providerId": "replace-with-provider-id",
  "prompt": "Answer the request and return a complete HTML document. Request: {{input}}",
  "outputFormat": "html"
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

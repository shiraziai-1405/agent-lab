const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const now = () => new Date().toISOString();
const id = () => crypto.randomUUID();

function isAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  return Boolean(expected && supplied && supplied === expected);
}

function adminRequired(request, env) {
  if (!env.ADMIN_TOKEN) return json({ error: "ADMIN_TOKEN is not configured on the Worker." }, 503);
  if (!isAdmin(request, env)) return json({ error: "Admin authorization required." }, 401);
  return null;
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function safeText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function validHttpUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
}

function allowedProviderUrl(value, env) {
  try {
    const url = new URL(value);
    const hosts = (env.PROVIDER_HOST_ALLOWLIST || "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && hosts.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function allowedMcpUrl(value, env) {
  try {
    const url = new URL(value);
    const hosts = (env.MCP_HOST_ALLOWLIST || "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && !url.search && !url.hash && hosts.includes(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function encodeBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value) {
  return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
}

async function providerKey(key, secret, mode) {
  if (!secret) throw new Error("PROVIDER_ENCRYPTION_KEY is not configured on the Worker.");
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const cryptoKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [mode]);
  if (mode === "encrypt") {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, cryptoKey, new TextEncoder().encode(key));
    return `v1:${encodeBase64(iv)}:${encodeBase64(new Uint8Array(ciphertext))}`;
  }
  const [version, iv, ciphertext] = key.split(":");
  if (version !== "v1" || !iv || !ciphertext) throw new Error("Stored provider key has an unsupported format.");
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decodeBase64(iv) },
    cryptoKey,
    decodeBase64(ciphertext),
  );
  return new TextDecoder().decode(plaintext);
}

function normalizeDefinition(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = safeText(value.name, 120);
  const providerId = safeText(value.providerId, 120);
  const prompt = safeText(value.prompt, 12000);
  const steps = Array.isArray(value.steps) ? value.steps.slice(0, 8).map((step) => ({
    name: safeText(step?.name, 120) || "Step",
    prompt: safeText(step?.prompt, 12000),
  })) : [];
  const cacheTtlSeconds = Number.isInteger(value.cacheTtlSeconds)
    ? Math.max(0, Math.min(86400, value.cacheTtlSeconds))
    : 0;
  const tools = Array.isArray(value.tools) ? value.tools.slice(0, 25).map((tool) => ({
    serverId: safeText(tool?.serverId, 120),
    name: safeText(tool?.name, 128),
  })).filter((tool) => tool.serverId && tool.name) : [];
  if (!name || !providerId || (!prompt && (!steps.length || steps.some((step) => !step.prompt)))) return null;
  return {
    name,
    providerId,
    prompt,
    steps,
    outputFormat: safeText(value.outputFormat, 40) || "text",
    cacheTtlSeconds,
    tools,
  };
}

async function digestHex(value) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function mcpRequest(server, env, method, params, sessionId = "") {
  if (!allowedMcpUrl(server.url, env)) throw new Error("MCP server host is not allowlisted.");
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-protocol-version": "2025-03-26",
  };
  if (server.api_key_ciphertext) {
    headers.authorization = `Bearer ${await providerKey(server.api_key_ciphertext, env.PROVIDER_ENCRYPTION_KEY, "decrypt")}`;
  }
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(server.url, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify(method.startsWith("notifications/")
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: id(), method, params }),
    signal: AbortSignal.timeout(15000),
  });
  const nextSessionId = response.headers.get("mcp-session-id") || sessionId;
  if (!response.ok) throw new Error(`MCP server returned HTTP ${response.status}.`);
  if (response.status === 202) return { payload: null, sessionId: nextSessionId };
  const contentType = response.headers.get("content-type") || "";
  const text = await response.text();
  let payload;
  if (contentType.includes("text/event-stream")) {
    const data = text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).at(-1);
    if (!data) throw new Error("MCP server returned an empty event stream.");
    payload = JSON.parse(data);
  } else {
    payload = JSON.parse(text);
  }
  if (payload?.error) throw new Error(safeText(payload.error.message, 500) || "MCP request failed.");
  return { payload, sessionId: nextSessionId };
}

async function initializeMcp(server, env) {
  const initialized = await mcpRequest(server, env, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "Agent Lab", version: "1.0.0" },
  });
  const sessionId = initialized.sessionId;
  await mcpRequest(server, env, "notifications/initialized", {}, sessionId);
  return sessionId;
}

async function listMcpTools(server, env) {
  const sessionId = await initializeMcp(server, env);
  const response = await mcpRequest(server, env, "tools/list", {}, sessionId);
  return Array.isArray(response.payload?.result?.tools) ? response.payload.result.tools.slice(0, 100) : [];
}

async function callMcpTool(server, env, name, args) {
  const sessionId = await initializeMcp(server, env);
  return mcpRequest(server, env, "tools/call", { name, arguments: args }, sessionId);
}

async function callProvider(provider, definition, input, env) {
  if (!allowedProviderUrl(provider.base_url, env)) {
    throw new Error("Provider host is not allowed. Configure its exact hostname in PROVIDER_HOST_ALLOWLIST.");
  }
  if (!provider.api_key_ciphertext && !/^[A-Z][A-Z0-9_]{1,63}$/.test(provider.secret_binding)) {
    throw new Error("Provider secret binding name is invalid.");
  }
  const apiKey = provider.api_key_ciphertext
    ? await providerKey(provider.api_key_ciphertext, env.PROVIDER_ENCRYPTION_KEY, "decrypt")
    : env[provider.secret_binding];
  if (!apiKey) throw new Error(provider.api_key_ciphertext
    ? "Provider API key could not be decrypted."
    : `Cloudflare secret ${provider.secret_binding} is not configured.`);

  const selectedTools = [];
  if (definition.tools.length) {
    const serverIds = [...new Set(definition.tools.map((tool) => tool.serverId))];
    const placeholders = serverIds.map(() => "?").join(",");
    const result = await env.DB.prepare(`SELECT * FROM mcp_servers WHERE id IN (${placeholders})`).bind(...serverIds).all();
    const servers = new Map(result.results.map((server) => [server.id, server]));
    const availableByServer = new Map();
    for (const server of servers.values()) availableByServer.set(server.id, await listMcpTools(server, env));
    for (let index = 0; index < definition.tools.length; index++) {
      const selected = definition.tools[index];
      const server = servers.get(selected.serverId);
      const tool = availableByServer.get(selected.serverId)?.find((item) => item.name === selected.name);
      if (!server || !tool) throw new Error(`Selected MCP tool "${selected.name}" is no longer available.`);
      selectedTools.push({
        alias: `mcp_tool_${index}`,
        server,
        name: selected.name,
        definition: {
          type: "function",
          function: {
            name: `mcp_tool_${index}`,
            description: safeText(tool.description, 1000),
            parameters: tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
              ? tool.inputSchema
              : { type: "object", properties: {} },
          },
        },
      });
    }
  }
  const toolMap = new Map(selectedTools.map((tool) => [tool.alias, tool]));
  const steps = definition.steps.length ? definition.steps : [{ name: "Run", prompt: definition.prompt }];
  let previous = "";
  let inputTokens = 0;
  let outputTokens = 0;
  const logs = [];
  for (const step of steps) {
    const prompt = step.prompt
      .replaceAll("{{input}}", input)
      .replaceAll("{{previous}}", previous);
    const endpoint = `${provider.base_url.replace(/\/+$/, "")}/chat/completions`;
    const messages = [{ role: "user", content: prompt }];
    let completed = false;
    for (let round = 0; round < 5; round++) {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: provider.model,
          messages,
          ...(selectedTools.length ? {
            tools: selectedTools.map((tool) => tool.definition),
            tool_choice: "auto",
          } : {}),
        }),
        signal: AbortSignal.timeout(60000),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = safeText(payload?.error?.message, 500) || `Provider returned HTTP ${response.status}.`;
        throw new Error(detail);
      }
      inputTokens += Number(payload?.usage?.prompt_tokens) || 0;
      outputTokens += Number(payload?.usage?.completion_tokens) || 0;
      const message = payload?.choices?.[0]?.message;
      const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      if (!toolCalls.length) {
        if (typeof message?.content !== "string") throw new Error("Provider response did not contain message content.");
        previous = message.content;
        completed = true;
        break;
      }
      if (round === 4) throw new Error("Agent exceeded the maximum MCP tool-call rounds.");
      if (toolCalls.length > 8) throw new Error("Provider returned too many MCP tool calls in one response.");
      messages.push({
        role: "assistant",
        content: typeof message.content === "string" ? message.content : null,
        tool_calls: toolCalls,
      });
      for (const call of toolCalls.slice(0, 8)) {
        const selected = toolMap.get(call?.function?.name);
        if (!selected) throw new Error("Provider requested an MCP tool that was not selected for this agent.");
        if (!safeText(call.id, 200)) throw new Error("Provider returned an MCP tool call without an id.");
        let args;
        try {
          args = JSON.parse(call.function.arguments || "{}");
        } catch {
          throw new Error(`Provider returned invalid arguments for MCP tool "${selected.name}".`);
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) {
          throw new Error(`Provider returned invalid arguments for MCP tool "${selected.name}".`);
        }
        const result = await callMcpTool(selected.server, env, selected.name, args);
        const content = result.payload?.result?.content;
        const toolOutput = Array.isArray(content)
          ? content.map((item) => item.type === "text" ? item.text : `[${safeText(item.type, 30) || "content"}]`).join("\n").slice(0, 20000)
          : JSON.stringify(result.payload?.result || {});
        if (result.payload?.result?.isError) throw new Error(`MCP tool "${selected.name}" returned an error.`);
        messages.push({ role: "tool", tool_call_id: call.id, content: toolOutput });
        logs.push({ event: "mcp_tool_called", server: selected.server.name, tool: selected.name, at: now() });
      }
    }
    if (!completed) throw new Error("Provider did not finish the agent response.");
    logs.push({ step: step.name, status: "completed", at: now() });
  }
  return { output: previous, logs, inputTokens, outputTokens };
}

async function executeAgent(agentId, input, env, source = "manual") {
  const agent = await env.DB.prepare("SELECT * FROM agents WHERE id = ?").bind(agentId).first();
  if (!agent) throw new Error("Agent not found.");
  const definition = normalizeDefinition(JSON.parse(agent.definition_json));
  if (!definition) throw new Error("Stored agent definition is invalid.");
  const provider = await env.DB.prepare("SELECT * FROM providers WHERE id = ?").bind(definition.providerId).first();
  if (!provider) throw new Error("The agent's provider is not configured.");

  const runId = id();
  const started = now();
  const logs = [{ event: "run_started", source, at: started }];
  const cacheKey = definition.cacheTtlSeconds
    ? await digestHex(JSON.stringify({
      agentId,
      definition: agent.definition_json,
      updatedAt: agent.updated_at,
      providerId: provider.id,
      baseUrl: provider.base_url,
      model: provider.model,
      credentialVersion: provider.api_key_ciphertext
        ? `${provider.api_key_ciphertext}:${await digestHex(env.PROVIDER_ENCRYPTION_KEY || "")}`
        : await digestHex(env[provider.secret_binding] || ""),
      input,
    }))
    : "";
  const cached = cacheKey
    ? await env.DB.prepare("SELECT output, input_tokens, output_tokens FROM response_cache WHERE cache_key = ? AND expires_at > ?")
      .bind(cacheKey, started).first()
    : null;
  await env.DB.prepare(
    "INSERT INTO runs (id, agent_id, status, input, created_at, logs_json) VALUES (?, ?, 'running', ?, ?, ?)",
  ).bind(runId, agentId, input, started, JSON.stringify(logs)).run();

  try {
    if (cached) {
      logs.push({ event: "cache_hit", at: now() }, { event: "run_completed", at: now() });
      await env.DB.prepare(
        "UPDATE runs SET status = 'completed', output = ?, logs_json = ?, finished_at = ?, input_tokens = 0, output_tokens = 0, cache_hit = 1 WHERE id = ?",
      ).bind(cached.output, JSON.stringify(logs), now(), runId).run();
      return {
        id: runId,
        status: "completed",
        output: cached.output,
        logs,
        inputTokens: 0,
        outputTokens: 0,
        cacheHit: true,
      };
    }
    const result = await callProvider(provider, definition, input, env);
    logs.push(...result.logs, { event: "run_completed", at: now() });
    await env.DB.prepare(
      "UPDATE runs SET status = 'completed', output = ?, logs_json = ?, finished_at = ?, input_tokens = ?, output_tokens = ? WHERE id = ?",
    ).bind(result.output, JSON.stringify(logs), now(), result.inputTokens, result.outputTokens, runId).run();
    if (cacheKey) {
      const expiresAt = new Date(Date.now() + definition.cacheTtlSeconds * 1000).toISOString();
      await env.DB.prepare(
        `INSERT INTO response_cache (cache_key, output, input_tokens, output_tokens, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET output = excluded.output, input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens, expires_at = excluded.expires_at, created_at = excluded.created_at`,
      ).bind(cacheKey, result.output, result.inputTokens, result.outputTokens, expiresAt, now()).run();
    }
    return {
      id: runId,
      status: "completed",
      output: result.output,
      logs,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cacheHit: false,
    };
  } catch (error) {
    const message = safeText(error?.message, 1000) || "Agent run failed.";
    logs.push({ event: "run_failed", message, at: now() });
    await env.DB.prepare(
      "UPDATE runs SET status = 'failed', error = ?, logs_json = ?, finished_at = ? WHERE id = ?",
    ).bind(message, JSON.stringify(logs), now(), runId).run();
    throw Object.assign(new Error(message), { runId, logs });
  }
}

async function handleTelegram(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET || !env.TELEGRAM_AGENT_ID) {
    return json({ error: "Telegram bot secrets or TELEGRAM_AGENT_ID are not configured." }, 503);
  }
  if (request.headers.get("x-telegram-bot-api-secret-token") !== env.TELEGRAM_WEBHOOK_SECRET) {
    return json({ error: "Invalid webhook secret." }, 401);
  }
  const update = await readJson(request);
  const message = update?.message;
  const chatId = message?.chat?.id;
  const text = safeText(message?.text, 4000);
  if (!chatId || !text) return json({ ok: true, ignored: true });

  let reply;
  try {
    const result = await executeAgent(env.TELEGRAM_AGENT_ID, text, env, "telegram");
    reply = result.output.slice(0, 4000);
  } catch (error) {
    reply = `Agent run failed: ${safeText(error.message, 300)}`;
  }
  const telegramResponse = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: reply }),
  });
  if (!telegramResponse.ok) return json({ error: "Telegram rejected the reply." }, 502);
  return json({ ok: true });
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/health" && method === "GET") return json({ ok: true, service: "agent-lab" });
  if (path.startsWith("/api/") && !env.DB) {
    return json({ error: "Database setup is not complete. Follow the mobile setup steps in README.fa.md." }, 503);
  }
  if (path === "/api/telegram/webhook" && method === "POST") return handleTelegram(request, env);

  if (path === "/api/deploy" && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const owner = safeText(env.GITHUB_OWNER, 39);
    const repo = safeText(env.GITHUB_REPO, 100);
    const workflow = safeText(env.GITHUB_WORKFLOW_FILE || "deploy.yml", 100);
    if (!env.GITHUB_DEPLOY_TOKEN) return json({ error: "GITHUB_DEPLOY_TOKEN is not configured on the Worker." }, 503);
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || !/^[A-Za-z0-9_.-]+$/.test(workflow)) {
      return json({ error: "Configure valid GITHUB_OWNER, GITHUB_REPO, and GITHUB_WORKFLOW_FILE Worker variables." }, 503);
    }
    const response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${env.GITHUB_DEPLOY_TOKEN}`,
          "content-type": "application/json",
          "user-agent": "Agent-Lab",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({ ref: "main" }),
      },
    );
    if (!response.ok) {
      const details = await response.json().catch(() => null);
      return json({ error: safeText(details?.message, 400) || `GitHub returned HTTP ${response.status}.` }, 502);
    }
    return json({ accepted: true, workflow, ref: "main" }, 202);
  }

  if (path === "/api/agents" && method === "GET") {
    const admin = isAdmin(request, env);
    const query = admin
      ? "SELECT id, name, kind, visibility, definition_json, source_format, source_text, created_at, updated_at FROM agents ORDER BY updated_at DESC"
      : "SELECT id, name, kind, visibility, definition_json, source_format, source_text, created_at, updated_at FROM agents WHERE visibility = 'public' ORDER BY updated_at DESC";
    const result = await env.DB.prepare(query).all();
    return json({ agents: result.results.map((agent) => ({ ...agent, definition: JSON.parse(agent.definition_json), definition_json: undefined })) });
  }

  if (path === "/api/providers" && method === "GET") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const result = await env.DB.prepare(
      "SELECT id, name, base_url, model, secret_binding, api_key_ciphertext, created_at FROM providers ORDER BY created_at DESC",
    ).all();
    return json({
      providers: result.results.map(({ api_key_ciphertext, ...provider }) => ({
        ...provider,
        has_api_key: Boolean(api_key_ciphertext || provider.secret_binding),
      })),
    });
  }

  if (path === "/api/providers/models" && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const baseUrl = safeText(body?.baseUrl, 500).replace(/\/+$/, "");
    const apiKey = safeText(body?.apiKey, 4096);
    const binding = safeText(body?.secretBinding, 64);
    if (!allowedProviderUrl(baseUrl, env)) {
      return json({ error: "Provider URL must use HTTPS and an allowlisted hostname." }, 400);
    }
    if (!apiKey && !/^[A-Z][A-Z0-9_]{1,63}$/.test(binding)) {
      return json({ error: "Enter the provider API key to load models." }, 400);
    }
    const secret = apiKey || env[binding];
    if (!secret) return json({ error: "Enter the provider API key to load models." }, 400);
    const response = await fetch(`${baseUrl}/models`, {
      method: "GET",
      redirect: "error",
      headers: { authorization: `Bearer ${secret}`, accept: "application/json" },
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      return json({ error: safeText(payload?.error?.message, 400) || `Provider returned HTTP ${response.status}.` }, 502);
    }
    const models = Array.isArray(payload?.data)
      ? payload.data.map((model) => safeText(model?.id, 200)).filter(Boolean).slice(0, 500)
      : [];
    return json({ models });
  }

  if (path === "/api/providers" && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const name = safeText(body?.name, 120);
    const baseUrl = safeText(body?.baseUrl, 500).replace(/\/+$/, "");
    const model = safeText(body?.model, 200);
    const rawKey = safeText(body?.apiKey, 4096);
    const secretBinding = safeText(body?.secretBinding, 64);
    if (!name || !model || !allowedProviderUrl(baseUrl, env)) {
      return json({ error: "Enter a name, model, and HTTPS URL whose hostname is allowlisted." }, 400);
    }
    if (!rawKey && !/^[A-Z][A-Z0-9_]{1,63}$/.test(secretBinding)) {
      return json({ error: "Enter a provider API key or a valid existing secret binding." }, 400);
    }
    if (rawKey && !env.PROVIDER_ENCRYPTION_KEY) {
      return json({ error: "Set PROVIDER_ENCRYPTION_KEY in the Cloudflare dashboard before adding provider keys." }, 503);
    }
    const encryptedKey = rawKey ? await providerKey(rawKey, env.PROVIDER_ENCRYPTION_KEY, "encrypt") : "";
    const providerId = id();
    await env.DB.prepare(
      "INSERT INTO providers (id, name, base_url, model, secret_binding, api_key_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(providerId, name, baseUrl, model, rawKey ? "" : secretBinding, encryptedKey, now()).run();
    return json({ id: providerId });
  }

  if (path === "/api/mcp/servers" && method === "GET") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const result = await env.DB.prepare(
      "SELECT id, name, url, created_at FROM mcp_servers ORDER BY created_at DESC",
    ).all();
    return json({ servers: result.results });
  }

  if (path === "/api/mcp/servers" && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const name = safeText(body?.name, 120);
    const serverUrl = safeText(body?.url, 500);
    const rawKey = safeText(body?.apiKey, 4096);
    if (!name || !allowedMcpUrl(serverUrl, env)) {
      return json({ error: "Enter a name and an HTTPS URL whose hostname is in MCP_HOST_ALLOWLIST." }, 400);
    }
    if (rawKey && !env.PROVIDER_ENCRYPTION_KEY) {
      return json({ error: "Set PROVIDER_ENCRYPTION_KEY in the Cloudflare dashboard before adding MCP credentials." }, 503);
    }
    const encryptedKey = rawKey ? await providerKey(rawKey, env.PROVIDER_ENCRYPTION_KEY, "encrypt") : "";
    const server = { id: id(), name, url: serverUrl.replace(/\/+$/, ""), api_key_ciphertext: encryptedKey };
    const tools = await listMcpTools(server, env);
    await env.DB.prepare(
      "INSERT INTO mcp_servers (id, name, url, api_key_ciphertext, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(server.id, server.name, server.url, encryptedKey, now()).run();
    return json({ id: server.id, tools: tools.map((tool) => ({ name: safeText(tool.name, 128), description: safeText(tool.description, 1000) })) }, 201);
  }

  const mcpToolsMatch = path.match(/^\/api\/mcp\/servers\/([A-Za-z0-9_-]+)\/tools$/);
  if (mcpToolsMatch && method === "GET") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const server = await env.DB.prepare("SELECT * FROM mcp_servers WHERE id = ?").bind(mcpToolsMatch[1]).first();
    if (!server) return json({ error: "MCP server not found." }, 404);
    const tools = await listMcpTools(server, env);
    return json({
      tools: tools.map((tool) => ({
        name: safeText(tool.name, 128),
        description: safeText(tool.description, 1000),
      })),
    });
  }

  if (path === "/api/agents" && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const definition = normalizeDefinition(body?.definition);
    const name = safeText(body?.name || definition?.name, 120);
    const kind = body?.kind === "workflow" ? "workflow" : "agent";
    const visibility = body?.visibility === "public" ? "public" : "private";
    const format = ["json", "yaml", "md"].includes(body?.sourceFormat) ? body.sourceFormat : "json";
    const sourceText = safeText(body?.sourceText, 50000);
    if (!definition || !name) return json({ error: "A valid definition with name, providerId, and prompt or steps is required." }, 400);
    const agentId = safeText(body?.id, 120) || id();
    const timestamp = now();
    await env.DB.prepare(
      `INSERT INTO agents (id, name, kind, visibility, definition_json, source_format, source_text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, kind = excluded.kind,
       visibility = excluded.visibility, definition_json = excluded.definition_json,
       source_format = excluded.source_format, source_text = excluded.source_text, updated_at = excluded.updated_at`,
    ).bind(agentId, name, kind, visibility, JSON.stringify(definition), format, sourceText, timestamp, timestamp).run();
    return json({ id: agentId, name, visibility });
  }

  if (path === "/api/run" && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const agentId = safeText(body?.agentId, 120);
    const input = safeText(body?.input, 12000);
    if (!agentId || !input) return json({ error: "agentId and input are required." }, 400);
    try {
      return json(await executeAgent(agentId, input, env));
    } catch (error) {
      return json({ error: safeText(error.message, 1000), runId: error.runId || null, logs: error.logs || [] }, 502);
    }
  }

  if (path === "/api/runs" && method === "GET") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const result = await env.DB.prepare(
      "SELECT id, agent_id, status, input, output, error, published, logs_json, input_tokens, output_tokens, cache_hit, created_at, finished_at FROM runs ORDER BY created_at DESC LIMIT 50",
    ).all();
    return json({ runs: result.results.map((run) => ({ ...run, logs: JSON.parse(run.logs_json), logs_json: undefined })) });
  }

  if (path === "/api/usage" && method === "GET") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const usage = await env.DB.prepare(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS input_tokens,
       COALESCE(SUM(output_tokens), 0) AS output_tokens,
       COALESCE(SUM(cache_hit), 0) AS cache_hits FROM runs`,
    ).first();
    return json({ usage });
  }

  if (path === "/api/schedules" && method === "GET") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const result = await env.DB.prepare(
      `SELECT s.id, s.agent_id, a.name AS agent_name, s.input, s.interval_minutes,
       s.enabled, s.next_run_at, s.created_at FROM schedules s
       JOIN agents a ON a.id = s.agent_id ORDER BY s.created_at DESC LIMIT 100`,
    ).all();
    return json({ schedules: result.results });
  }

  const scheduleIdMatch = path.match(/^\/api\/schedules\/([A-Za-z0-9_-]+)$/);
  if (scheduleIdMatch && method === "DELETE") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const schedule = await env.DB.prepare("SELECT id FROM schedules WHERE id = ?").bind(scheduleIdMatch[1]).first();
    if (!schedule) return json({ error: "Schedule not found." }, 404);
    await env.DB.prepare("UPDATE schedules SET enabled = 0 WHERE id = ?").bind(schedule.id).run();
    return json({ id: schedule.id, enabled: false });
  }

  if (path === "/api/samples" && method === "GET") {
    const result = await env.DB.prepare(
      `SELECT r.id, r.agent_id, a.name AS agent_name, r.output, r.created_at
       FROM runs r JOIN agents a ON a.id = r.agent_id
       WHERE r.status = 'completed' AND r.published = 1 AND a.visibility = 'public'
       ORDER BY r.created_at DESC LIMIT 50`,
    ).all();
    return json({ samples: result.results });
  }

  const publishMatch = path.match(/^\/api\/runs\/([A-Za-z0-9_-]+)\/publish$/);
  if (publishMatch && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const published = body?.published === true ? 1 : 0;
    const run = await env.DB.prepare(
      "SELECT r.id, r.agent_id, r.status, a.visibility FROM runs r JOIN agents a ON a.id = r.agent_id WHERE r.id = ?",
    ).bind(publishMatch[1]).first();
    if (!run || run.status !== "completed") return json({ error: "Completed run not found." }, 404);
    if (published && run.visibility !== "public") {
      return json({ error: "Publish the agent first to make its sample public." }, 400);
    }
    await env.DB.prepare("UPDATE runs SET published = ? WHERE id = ?").bind(published, run.id).run();
    return json({ id: run.id, published: Boolean(published) });
  }

  const scheduleMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_-]+)\/schedule$/);
  if (scheduleMatch && method === "POST") {
    const denied = adminRequired(request, env);
    if (denied) return denied;
    const body = await readJson(request);
    const interval = Number(body?.intervalMinutes);
    const input = safeText(body?.input, 12000);
    if (!Number.isInteger(interval) || interval < 1 || interval > 10080) {
      return json({ error: "intervalMinutes must be between 1 and 10080." }, 400);
    }
    const agent = await env.DB.prepare("SELECT id FROM agents WHERE id = ?").bind(scheduleMatch[1]).first();
    if (!agent) return json({ error: "Agent not found." }, 404);
    const scheduleId = id();
    const nextRunAt = new Date(Date.now() + interval * 60000).toISOString();
    await env.DB.prepare(
      "INSERT INTO schedules (id, agent_id, input, interval_minutes, enabled, next_run_at, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
    ).bind(scheduleId, agent.id, input, interval, nextRunAt, now()).run();
    return json({ id: scheduleId, nextRunAt });
  }

  const commentsMatch = path.match(/^\/api\/agents\/([A-Za-z0-9_-]+)\/comments$/);
  if (commentsMatch && method === "GET") {
    const result = await env.DB.prepare(
      `SELECT c.id, c.author, c.body, c.link, c.created_at FROM comments c
       JOIN agents a ON a.id = c.agent_id WHERE c.agent_id = ? AND a.visibility = 'public'
       ORDER BY c.created_at DESC LIMIT 100`,
    ).bind(commentsMatch[1]).all();
    return json({ comments: result.results });
  }
  if (commentsMatch && method === "POST") {
    const agent = await env.DB.prepare("SELECT id FROM agents WHERE id = ? AND visibility = 'public'").bind(commentsMatch[1]).first();
    if (!agent) return json({ error: "Published agent not found." }, 404);
    const body = await readJson(request);
    const author = safeText(body?.author, 80);
    const comment = safeText(body?.body, 1000);
    const link = safeText(body?.link, 500);
    if (!author || !comment || (link && !validHttpUrl(link))) {
      return json({ error: "Name and comment are required; promotional links must be valid HTTP(S) URLs." }, 400);
    }
    const commentId = id();
    await env.DB.prepare(
      "INSERT INTO comments (id, agent_id, author, body, link, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(commentId, agent.id, author, comment, link, now()).run();
    return json({ id: commentId }, 201);
  }

  return null;
}

async function scheduled(controller, env, ctx) {
  if (!env.DB) return;
  await env.DB.prepare("DELETE FROM response_cache WHERE expires_at <= ?").bind(now()).run();
  const due = await env.DB.prepare(
    "SELECT id, agent_id, input, interval_minutes FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at LIMIT 20",
  ).bind(now()).all();
  for (const schedule of due.results) {
    const nextRunAt = new Date(Date.now() + schedule.interval_minutes * 60000).toISOString();
    await env.DB.prepare("UPDATE schedules SET next_run_at = ? WHERE id = ?").bind(nextRunAt, schedule.id).run();
    ctx.waitUntil(executeAgent(schedule.agent_id, schedule.input || "Scheduled run", env, "schedule").catch(() => {}));
  }
}

export default {
  async fetch(request, env, ctx) {
    try {
      const response = await route(request, env);
      if (response) return response;
      if (new URL(request.url).pathname.startsWith("/api/")) return json({ error: "Not found." }, 404);
      return env.ASSETS.fetch(request);
    } catch (error) {
      return json({ error: safeText(error?.message, 500) || "Internal server error." }, 500);
    }
  },
  scheduled,
};

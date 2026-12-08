#!/usr/bin/env node
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { configFromEnv, ObscurifyClient, VERSION } from "./api.js";
import { createServer } from "./server.js";
import { installTorFetch } from "./tor.js";

const HELP = `obscurify-mcp ${VERSION}: MCP server for Obscurify.ai

Usage:
  obscurify-mcp                 stdio transport (what MCP clients launch)
  obscurify-mcp --http          Streamable HTTP on http://127.0.0.1:3000/mcp

Options:
  --http                 serve Streamable HTTP instead of stdio
  --port <n>             HTTP port (default $PORT or 3000)
  --host <addr>          HTTP bind address (default $HOST or 127.0.0.1)
  --tor                  route all non-loopback requests through Tor SOCKS5 (.onion)

Environment:
  OBSCURIFY_API_KEY                 API key (sk-obs1_...). In HTTP mode a client may
                                    send its own key as "Authorization: Bearer <key>".
  OBSCURIFY_DEFAULT_MODEL           default model for ask/chat (deepseek/deepseek-v4-flash)
  OBSCURIFY_SECOND_OPINION_MODELS   comma-separated default models for second_opinion
  OBSCURIFY_BASE_URL                API base URL (https://obscurify.ai/v1)
  OBSCURIFY_TIMEOUT_MS              per-request timeout (180000)
  OBSCURIFY_PRIVATE=1               private sessions via local unlinkable-inference proxy
  OBSCURIFY_PRIVATE_URL             proxy address (http://127.0.0.1:8899)
  UNLINKABLE_BIN                    proxy binary (unlinkable-inference on PATH)
  OBSCURIFY_PRIVACY_SCREEN          1/0 to toggle path, identity and secret redaction
                                    (default on in stdio, off in --http; tokens-only when on in HTTP)
  OBSCURIFY_TOR=1                   route traffic via Tor SOCKS5 and obscurify.ai's .onion
  OBSCURIFY_TOR_PROXY               Tor SOCKS5 proxy URL (socks5://127.0.0.1:9050)
  OBSCURIFY_TOR_PROXY_PORT          Tor unlinkable proxy port (18898)
  OBSCURIFY_TEE_BASE_RPC            override Base RPC URL for TEE release verification
  OBSCURIFY_TEE_ALLOW_UNCHECKED_RELEASE=1  allow TEE attestation if release RPC is unreachable
  OBSCURIFY_SEALED_TOOLS_URL        sealed confidential-VM URL (default pinned on obscurify.ai; "" disables)
  OBSCURIFY_SEALED_TOOLS_COMPOSE    override pinned sealed-VM compose hash
  OBSCURIFY_SEALED_TOOLS_BOOT       override pinned sealed-VM guest OS boot digest
  OBSCURIFY_SEALED_SESSION          session token (sk-unl...) or Ed25519 lease (tkt2_...) for sealed tools
  OBSCURIFY_WALLET                  override blind-voucher wallet JSON path
  OBSCURIFY_ALLOW_HTTP_FUND=1       allow the \`fund\` tool in --http mode
`;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 4 * 1024 * 1024) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function serveHttp(torFlag?: boolean): Promise<void> {
  const port = Number(arg("--port") ?? process.env.PORT ?? 3000);
  const host = arg("--host") ?? process.env.HOST ?? "127.0.0.1";
  const base = configFromEnv(process.env, { transport: "http", tor: torFlag });
  if (base.tor) installTorFetch(base.tor.proxy);
  const clients = new Map<string, ObscurifyClient>();

  const http = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/health") return sendJson(res, 200, { ok: true, version: VERSION });
    if (url.pathname !== "/mcp") return sendJson(res, 404, { error: "Not found. The MCP endpoint is /mcp." });
    if (req.method !== "POST") {
      return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
    }
    const auth = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const config = { ...base, apiKey: auth || base.apiKey };
    const clientKey = `${config.baseUrl}\n${config.apiKey ?? ""}\n${config.private?.url ?? ""}\n${config.tor?.proxy ?? ""}\n${config.privacyScreen}`;
    let client = clients.get(clientKey);
    if (!client) {
      if (clients.size >= 64) {
        const oldest = clients.keys().next().value;
        if (oldest !== undefined) clients.delete(oldest);
      }
      client = new ObscurifyClient(config);
      clients.set(clientKey, client);
    }
    try {
      const body = await readJson(req);
      const server = createServer(config, client);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      if (!res.headersSent) {
        sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: (e as Error).message }, id: null });
      }
    }
  });
  http.listen(port, host, () => {
    console.error(`obscurify-mcp ${VERSION} listening on http://${host}:${port}/mcp`);
  });
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const torFlag = process.argv.includes("--tor") ? true : undefined;
  if (process.argv.includes("--http") || process.env.MCP_TRANSPORT === "http") return serveHttp(torFlag);
  const config = configFromEnv(process.env, { transport: "stdio", tor: torFlag });
  if (config.tor) installTorFetch(config.tor.proxy);
  const server = createServer(config);
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

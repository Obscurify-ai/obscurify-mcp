# Obscurify.ai MCP server

[![npm](https://img.shields.io/npm/v/@obscurify/mcp)](https://www.npmjs.com/package/@obscurify/mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.Obscurify--ai%2Fobscurify--mcp-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Obscurify-ai/obscurify-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Obscurify-ai/obscurify-mcp MCP server](https://glama.ai/mcp/servers/Obscurify-ai/obscurify-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Obscurify-ai/obscurify-mcp)

Give your AI agent private access to 200+ other models. This [Model Context Protocol](https://modelcontextprotocol.io) server lets Claude Desktop, Claude Code, Cursor, VS Code, Codex, opencode and any other MCP client ask Claude, GPT, Gemini, Llama, DeepSeek, Qwen and more through [Obscurify.ai](https://obscurify.ai/?utm_source=mcp).

Obscurify.ai is a privacy-focused, OpenAI-compatible AI platform. Models with the ZDR tag use zero-data-retention routes (published policies), prompts and responses aren't stored on its servers in a form we can read, and accounts are a random 20-character account code with no email, phone or password.

## Tools

| Tool | What it does |
|---|---|
| `ask` | One prompt to any model, with an optional system prompt, `reasoning_effort`, `max_tokens` and `temperature`. Returns the reply plus model, tokens and cost. |
| `chat` | Multi-turn: pass the whole `messages` history and get the next reply. |
| `second_opinion` | The same prompt to 2-5 models in parallel, every answer side by side. Good for checking a claim, reviewing code or a plan, or breaking a tie. |
| `list_models` | Model IDs with context window, price per million input/output tokens, tool support and the plan each needs. Filter by name, plan, price or tool support. Works without a key. |
| `balance` | Balance, plan, usage this billing period, and whether the account can use frontier and uncensored models. |

Defaults are cheap and fast: `ask` and `chat` use `deepseek/deepseek-v4-flash`, and `second_opinion` asks `deepseek/deepseek-v4-flash`, `meta-llama/llama-3.3-70b-instruct` and `qwen/qwen3.8-27b`. Pass `model` / `models` to use anything else, e.g. `anthropic/claude-sonnet-5.5` or `openai/gpt-5.5`.

## Get an API key

1. Create an account at [obscurify.ai](https://obscurify.ai/?utm_source=mcp). You get a random 20-character account code: no email, no password.
2. Add a balance (Monero, Bitcoin, Lightning, ETH, USDC, USDT or card). The API works on every plan with a positive balance; see [pricing](https://obscurify.ai/pricing?utm_source=mcp) for which models each plan or deposit unlocks.
3. On [obscurify.ai/account](https://obscurify.ai/account?utm_source=mcp), click **Show API Key** and copy the `sk-obs1_...` key.

Calls cost money from your balance at each model's listed price ([model list](https://obscurify.ai/models?utm_source=mcp)). Every reply shows what it cost.

## Setup

The server runs with `npx -y @obscurify/mcp` (Node.js 20 or newer) and reads the key from `OBSCURIFY_API_KEY`.

### Claude Code

```sh
claude mcp add obscurify -e OBSCURIFY_API_KEY=sk-obs1_... -- npx -y @obscurify/mcp
```

Add `-s user` to make it available in every project.

### Claude Desktop

Settings → Developer → Edit Config, then add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "obscurify": {
      "command": "npx",
      "args": ["-y", "@obscurify/mcp"],
      "env": { "OBSCURIFY_API_KEY": "sk-obs1_..." }
    }
  }
}
```

Restart Claude Desktop.

### Cursor

Add the same `mcpServers` block to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{
  "mcpServers": {
    "obscurify": {
      "command": "npx",
      "args": ["-y", "@obscurify/mcp"],
      "env": { "OBSCURIFY_API_KEY": "sk-obs1_..." }
    }
  }
}
```

### VS Code (GitHub Copilot agent mode)

Create `.vscode/mcp.json`. VS Code asks for the key once and stores it securely:

```json
{
  "inputs": [
    { "type": "promptString", "id": "obscurify-key", "description": "Obscurify.ai API key", "password": true }
  ],
  "servers": {
    "obscurify": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@obscurify/mcp"],
      "env": { "OBSCURIFY_API_KEY": "${input:obscurify-key}" }
    }
  }
}
```

### Codex CLI

```sh
codex mcp add obscurify --env OBSCURIFY_API_KEY=sk-obs1_... -- npx -y @obscurify/mcp
```

or in `~/.codex/config.toml`:

```toml
[mcp_servers.obscurify]
command = "npx"
args = ["-y", "@obscurify/mcp"]
env = { OBSCURIFY_API_KEY = "sk-obs1_..." }
# Optional: don't ask before each paid call (ask, chat, second_opinion)
default_tools_approval_mode = "approve"
```

The tools that spend from your balance are marked as not read-only, so Codex asks before running them unless you set `default_tools_approval_mode`.

### opencode

```sh
opencode mcp add obscurify --env OBSCURIFY_API_KEY=sk-obs1_... -- npx -y @obscurify/mcp
```

That writes this to `opencode.json` (add `--global` for your global config):

```json
{
  "mcp": {
    "servers": {
      "obscurify": {
        "type": "local",
        "command": ["npx", "-y", "@obscurify/mcp"],
        "environment": { "OBSCURIFY_API_KEY": "sk-obs1_..." }
      }
    }
  }
}
```

### Windsurf, Cline, Zed and other clients

Use the command `npx -y @obscurify/mcp` with the environment variable `OBSCURIFY_API_KEY` in the client's MCP settings. In Cline (`cline_mcp_settings.json`), add the same `mcpServers` block shown under Claude Desktop / Cursor above.

### Docker

```sh
docker build -t obscurify-mcp https://github.com/Obscurify-ai/obscurify-mcp.git
docker run -i --rm -e OBSCURIFY_API_KEY=sk-obs1_... obscurify-mcp
```

### Streamable HTTP

For clients that connect over HTTP, run the server yourself:

```sh
OBSCURIFY_API_KEY=sk-obs1_... npx -y @obscurify/mcp --http --port 3000
# MCP endpoint: http://127.0.0.1:3000/mcp   health: /health
```

It binds to `127.0.0.1` unless you pass `--host`. Each request may carry its own key as `Authorization: Bearer sk-obs1_...`, which takes precedence over `OBSCURIFY_API_KEY`, so one server can serve several accounts. The HTTP mode is stateless.

## Configuration

| Variable | Default | |
|---|---|---|
| `OBSCURIFY_API_KEY` | (none) | Your `sk-obs1_...` key. Without it only `list_models` works. |
| `OBSCURIFY_DEFAULT_MODEL` | `deepseek/deepseek-v4-flash` | Model for `ask` and `chat` when none is given. |
| `OBSCURIFY_SECOND_OPINION_MODELS` | `deepseek/deepseek-v4-flash,meta-llama/llama-3.3-70b-instruct,qwen/qwen3.8-27b` | Comma-separated models for `second_opinion`. |
| `OBSCURIFY_BASE_URL` | `https://obscurify.ai/v1` | API base URL. |
| `OBSCURIFY_TIMEOUT_MS` | `180000` | Per-request timeout. `second_opinion` caps each model at 55 s so the answers that do arrive come back. |
| `OBSCURIFY_PRIVATE` | off | `1`: private sessions (below). |
| `OBSCURIFY_PRIVATE_URL` | `http://127.0.0.1:8899` | Where the private-session proxy listens. |
| `UNLINKABLE_BIN` | `unlinkable-inference` | The proxy binary, if it isn't on `PATH`. |

## Private sessions

Set `OBSCURIFY_PRIVATE=1` and `ask`, `chat` and `second_opinion` go through private sessions ([unlinkable inference](https://obscurify.ai/blog/unlinkable_inference?utm_source=mcp)): each conversation is paid from a wallet of blind-signed vouchers on your machine, through a session with its own random secret, so Obscurify.ai can't tell which account a question came from or which questions belong together. Your API key only tops the wallet up; it never goes with a question.

It needs the open-source proxy, version 0.2 or newer: `cargo install unlinkable-inference-cli` (add `--force` to update an older one). On a plan, the models it includes work here too: the proxy shows the server an anonymous pass when a model needs one ("this session may use frontier models"), never your account or plan. The MCP server starts it when it isn't running (and leaves it running, so sessions close on their own when idle). `list_models` and `balance` stay as they are: the model list is public and the balance belongs to the account.

```json
"env": { "OBSCURIFY_API_KEY": "sk-obs1_...", "OBSCURIFY_PRIVATE": "1" }
```

Guide for every client (Claude Code, Codex, pi, SDKs): [obscurify.ai/tutorials/private_sessions](https://obscurify.ai/tutorials/private_sessions?utm_source=mcp).

## Example prompts

- "Ask Gemini and GPT what they think of this migration plan, then summarise where they disagree." (`second_opinion`)
- "Find the cheapest model with tool calling and a 1M context." (`list_models`)
- "Have Llama 3.3 70B rewrite this paragraph for a general audience." (`ask`)
- "How much have I spent on Obscurify this month?" (`balance`)

## Privacy

The server is a thin client: it sends your prompts to `https://obscurify.ai` with your key and nothing else. No telemetry, no logging to disk, no file access. What Obscurify.ai keeps is described in its [privacy policy](https://obscurify.ai/privacy?utm_source=mcp): prompts and responses are not stored in a form we can read, and identities are scrambled before requests reach model providers. Providers still see the prompt text, so don't send secrets you wouldn't send to the model itself.

## Tested

On 2026-10-28 with a Pay As You Go key, every tool was called from MCP Inspector 2.12 (CLI), Claude Code 2.1, Codex CLI 0.165 (both from the local build and from `npx -y @obscurify/mcp`), and the SDK client in `scripts/e2e.mjs` over stdio and Streamable HTTP. opencode 2.1 connects and lists the tools.

On 2026-11-15, 0.3.0's private mode passed `scripts/e2e.mjs` over stdio against obscurify.ai (every tool, questions through the proxy's sessions) and against a local server that had to start the proxy itself.

## Development

```sh
npm install
npm run build
OBSCURIFY_API_KEY=sk-obs1_... node scripts/e2e.mjs stdio   # live end-to-end test, costs well under a cent
OBSCURIFY_API_KEY=sk-obs1_... node scripts/e2e.mjs http
npx @modelcontextprotocol/inspector node dist/index.js
```

Releases: bump the version in `package.json` and `server.json`, then push a `vX.Y.Z` tag. The workflow publishes to npm with provenance and to the [MCP Registry](https://registry.modelcontextprotocol.io).

## Links

- Website: [obscurify.ai](https://obscurify.ai/?utm_source=mcp)
- API docs: [obscurify.ai/api-docs](https://obscurify.ai/api-docs?utm_source=mcp)
- Agent setups: [obscurify.ai/agents](https://obscurify.ai/agents?utm_source=mcp)
- Unlinkable coding agents: [obscurify.ai/tutorials/unlinkable_coding_agents](https://obscurify.ai/tutorials/unlinkable_coding_agents?utm_source=mcp)
- Encrypted Mode (Intel TDX TEE): [obscurify.ai/tutorials/tee](https://obscurify.ai/tutorials/tee?utm_source=mcp) and [technical notes](https://obscurify.ai/blog/encrypted-mode-e2ee-ai-chat?utm_source=mcp)
- Reverse engineering setups: [Ghidra MCP](https://obscurify.ai/tutorials/ghidra-mcp?utm_source=mcp), [IDA Pro MCP](https://obscurify.ai/tutorials/ida-pro-mcp?utm_source=mcp)
- Obscurify.ai MCP launch notes: [obscurify.ai/blog/obscurify-mcp-server](https://obscurify.ai/blog/obscurify-mcp-server?utm_source=mcp)
- Guides hub: [obscurify.ai/guides](https://obscurify.ai/guides?utm_source=mcp)
- Contact: contact@obscurify.ai

## License

MIT

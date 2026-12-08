# Obscurify.ai MCP server

[![npm](https://img.shields.io/npm/v/@obscurify/mcp)](https://www.npmjs.com/package/@obscurify/mcp)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-io.github.Obscurify--ai%2Fobscurify--mcp-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Obscurify-ai/obscurify-mcp)
[![License: GPL-3.0-or-later](https://img.shields.io/badge/license-GPL--3.0--or--later-green)](LICENSE)
[![Obscurify-ai/obscurify-mcp MCP server](https://glama.ai/mcp/servers/Obscurify-ai/obscurify-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Obscurify-ai/obscurify-mcp)

Give your AI agent private access to 200+ models with end-to-end encrypted Intel TDX inference, sealed confidential-VM web and marketplace tools, fail-closed secret/path redaction, Tor `.onion` routing, unlinkable sessions, and blind-voucher funding. This [Model Context Protocol](https://modelcontextprotocol.io) server works in Claude Desktop, Claude Code, Cursor, VS Code, Codex, opencode, Cline, and any other MCP client via [Obscurify.ai](https://obscurify.ai/?utm_source=mcp).

Obscurify.ai accounts are a random 20-character account code with no email, phone, or password. Prompts and responses are not stored on its servers in a form Obscurify.ai can read, and models carrying the `zdr` tag use zero-data-retention routes (published policies).

## Encrypted mode (Intel TDX TEE)

For every call to a TEE model (`tee/*`, `<id>:encrypted`, or `encrypted: true`), `obscurify-mcp` runs full client-side verification using the vendored open-source [`tee-verify`](https://github.com/Obscurify-ai/tee-verify) WASM verifier:

1. **Fresh nonce-bound attestation**: fetches `GET /v1/tee/attestation` with a random 64-hex nonce and verifies Intel DCAP quote signature, TCB status, measured gateway code, and on-chain approved release on Base before sending any prompt. Fails closed on any mismatch or downgrade attempt.
2. **Client-side E2EE**: encrypts every message to the enclave's attested secp256k1 key (ECDH, HKDF-SHA256, AES-256-GCM) and asserts that the outgoing JSON body contains only `role` and hex ciphertext with no JSON escapes (`assertSealed`).
3. **Signed receipt verification**: decrypts the reply locally and verifies the gateway's Ed25519 receipt over the exact request and reply bytes (`request_bytes` + `reply_bytes`). Any failed receipt halts encrypted mode for the rest of the session.

## Sealed tools (attested confidential VM)

`web_search`, `fetch_url`, `market_search`, `market_inspect`, and `market_call` run inside Obscurify.ai's attested Intel TDX confidential VM rather than on your machine or Obscurify.ai's main API server:

- Verifies the runner VM's Intel TDX quote against a fresh nonce plus pinned `compose_hash` and guest OS `boot_digest` (`MRTD + RTMR0..2`) before sending anything.
- Screens arguments fail-closed (refuses before attesting if a known local secret appears in arguments), pads payloads to fixed byte buckets (`4 KB`–`256 KB`), and encrypts them client-side with `E2eeSession` (zero `Authorization` header sent to the tool VM).
- Authorizes calls via stateless Ed25519 enclave leases (`POST /web/tools/ticket`) obtained from your `unlinkable-inference` proxy session (or `OBSCURIFY_SEALED_SESSION`).

## Tools

| Tool | What it does |
|---|---|
| `ask` | One prompt to any model, with optional `system`, `encrypted`, `reasoning_effort`, `max_tokens`, and `temperature`. Automatically runs Intel TDX E2EE for `tee/*` and `*:encrypted` models. |
| `chat` | Multi-turn conversation: pass the full `messages` array (`system`, `user`, `assistant`). Supports E2EE TEE models too. |
| `second_opinion` | Send the same prompt to 2–5 models in parallel and compare answers side by side with total cost. |
| `list_models` | List model IDs with context size, $/M input/output, `tools`, `e2ee`, `zdr`, and required plan. Filter by `search`, `plan`, `max_output_price`, `tools_only`, `e2ee_only`, `zdr_only`. Works without a key. |
| `balance` | Account balance (USD), plan, included credit used, token usage, and frontier/uncensored model eligibility. |
| `privacy_status` | Inspect active privacy controls: direct vs unlinkable route, privacy screen mode and hidden item counts, Tor `.onion` state (plus optional live `check_tor`), TEE attestation/receipt stats, and sealed-VM stats. Keyless. |
| `web_search` | Private web search inside Obscurify.ai's attested Intel TDX confidential VM (free; requires unlinkable proxy or `OBSCURIFY_SEALED_SESSION`). |
| `fetch_url` | Fetch a public URL inside the attested Intel TDX confidential VM (free). |
| `market_search` | Search paid third-party APIs inside the attested confidential VM (free). |
| `market_inspect` | Inspect a marketplace tool's input schema and price inside the attested confidential VM (free). |
| `market_call` | Run a paid marketplace tool inside the attested confidential VM, settled from an Ed25519 enclave credit lease. |
| `fund` | Blind-signed RSA crypto voucher funding (`buy`, `status`, `collect`, `redeem` for `xmr`, `btc`, `lightning`, `usdc`, `usdt`, `eth`). No custody; shares the local `@obscurify/cli` wallet file. |

Defaults are fast and cheap: `ask` and `chat` use `deepseek/deepseek-v4-flash`, and `second_opinion` asks `deepseek/deepseek-v4-flash`, `meta-llama/llama-3.3-70b-instruct`, and `qwen/qwen3.8-27b`.

## Privacy screen

On by default in `stdio` mode (`OBSCURIFY_PRIVACY_SCREEN=1`), off by default in `--http` mode (pass `OBSCURIFY_PRIVACY_SCREEN=1` for `tokens-only` mode over HTTP):

- Replaces your working directory with `/obscured/project`, home directory with `/obscured/home`, git identity and non-generic username/hostname with `obscured-*` stand-ins, and `.env` / environment secrets, git remotes, and common API tokens/JWTs/private keys with per-session `OBSC_SECRET_<id>` HMAC placeholders.
- Restores your real project/home paths and local identity in model replies while keeping `OBSC_SECRET_*` placeholders masked.
- Refuses sealed web/marketplace tool calls fail-closed if arguments contain a known local secret.

## Tor & `.onion`

Pass `--tor` or set `OBSCURIFY_TOR=1`:

- Verifies your local Tor SOCKS5 proxy is listening (default `socks5://127.0.0.1:9050`) and fails closed instead of falling back to clearnet.
- Routes all non-loopback `fetch` traffic through `Socks5ProxyAgent`, including `tee-verify` collateral/release calls and sealed-VM calls, and rewrites `obscurify.ai` requests to `http://obscurizgk4wr5bg5fatq5tedqszcjrbgkot6qw7tnip74bakp6oztid.onion`.
- Runs a separate Tor `unlinkable-inference` proxy instance on `OBSCURIFY_TOR_PROXY_PORT` (default `18898`) with its own `tor-wallet.json` when using private sessions.

## Private sessions & blind-voucher funding

- **Unlinkable sessions (`OBSCURIFY_PRIVATE=1`)**: model calls route through the local [`unlinkable-inference`](https://obscurify.ai/blog/unlinkable_inference?utm_source=mcp) proxy (`cargo install unlinkable-inference-cli`), paying each conversation from blind-signed vouchers with a per-session secret so Obscurify.ai cannot link requests to your account or to each other.
- **Blind-voucher funding (`fund`)**: calls `@obscurify/cli`'s blind RSA voucher wallet (`~/.local/share/obscurify/<host>/vouchers.json`) with a PID lock so `obscurify-mcp`, `obscurify-code`, and `obscurify` CLI share orders and vouchers safely. Collected vouchers wait a random 5–60 minutes before redemption (or pass `now: true` to redeem immediately).

## Get an API key

1. Create an account at [obscurify.ai](https://obscurify.ai/?utm_source=mcp) (a random 20-character account code, no email or password).
2. Add a balance (Monero, Bitcoin, Lightning, ETH, USDC, USDT, or card) or deposit with the `fund` tool / `npx -y @obscurify/cli vouchers buy`. See [pricing](https://obscurify.ai/pricing?utm_source=mcp) for plan model tiers.
3. On [obscurify.ai/account](https://obscurify.ai/account?utm_source=mcp), click **Show API Key** and copy the `sk-obs1_...` key.

## Setup

Requires Node.js `>= 20.18.1`.

### Claude Code

```sh
claude mcp add obscurify -e OBSCURIFY_API_KEY=sk-obs1_... -- npx -y @obscurify/mcp
```

Add `--tor` after `@obscurify/mcp` or `-e OBSCURIFY_PRIVATE=1` as needed.

### Claude Desktop / Cursor / Cline

Add to `claude_desktop_config.json`, `~/.cursor/mcp.json`, or `cline_mcp_settings.json`:

```json
{
  "mcpServers": {
    "obscurify": {
      "command": "npx",
      "args": ["-y", "@obscurify/mcp"],
      "env": {
        "OBSCURIFY_API_KEY": "sk-obs1_..."
      }
    }
  }
}
```

### VS Code (GitHub Copilot agent mode)

Create `.vscode/mcp.json`:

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

Paid tools (`ask`, `chat`, `second_opinion`, `market_call`, `fund`) are marked `readOnlyHint: false`, so Codex prompts before calling them unless `default_tools_approval_mode = "approve"` is set in `~/.codex/config.toml`.

### opencode

```sh
opencode mcp add obscurify --env OBSCURIFY_API_KEY=sk-obs1_... -- npx -y @obscurify/mcp
```

### Docker

```sh
docker build -t obscurify-mcp https://github.com/Obscurify-ai/obscurify-mcp.git
docker run -i --rm -e OBSCURIFY_API_KEY=sk-obs1_... obscurify-mcp
```

### Streamable HTTP

```sh
OBSCURIFY_API_KEY=sk-obs1_... npx -y @obscurify/mcp --http --port 3000
# MCP endpoint: http://127.0.0.1:3000/mcp   health: /health
```

HTTP mode binds to `127.0.0.1` by default, accepts per-request `Authorization: Bearer sk-obs1_...` (or `sk-unl...`), defaults `OBSCURIFY_PRIVACY_SCREEN` to off (set `OBSCURIFY_PRIVACY_SCREEN=1` for token/secret scrubbing without reading the server's filesystem), and blocks `fund` unless `OBSCURIFY_ALLOW_HTTP_FUND=1`.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `OBSCURIFY_API_KEY` | (none) | Your `sk-obs1_...` key. Without it, `list_models` and `privacy_status` still work. |
| `OBSCURIFY_DEFAULT_MODEL` | `deepseek/deepseek-v4-flash` | Default model for `ask` and `chat`. |
| `OBSCURIFY_SECOND_OPINION_MODELS` | `deepseek/deepseek-v4-flash,meta-llama/llama-3.3-70b-instruct,qwen/qwen3.8-27b` | Comma-separated defaults for `second_opinion`. |
| `OBSCURIFY_BASE_URL` | `https://obscurify.ai/v1` | API base URL. |
| `OBSCURIFY_TIMEOUT_MS` | `180000` | Per-request timeout (`second_opinion` caps each model at 55 s). |
| `OBSCURIFY_PRIVATE` | off | `1` to route model calls through the local `unlinkable-inference` proxy. |
| `OBSCURIFY_PRIVATE_URL` | `http://127.0.0.1:8899` | Unlinkable proxy listen URL. |
| `UNLINKABLE_BIN` | `unlinkable-inference` | Path to the `unlinkable-inference` binary. |
| `OBSCURIFY_PRIVACY_SCREEN` | `1` (stdio) / `0` (HTTP) | Fail-closed path, identity, and secret redaction. |
| `OBSCURIFY_TOR` | off | `1` (or `--tor`) for fail-closed SOCKS5 + `.onion` routing. |
| `OBSCURIFY_TOR_PROXY` | `socks5://127.0.0.1:9050` | Tor SOCKS5 proxy address. |
| `OBSCURIFY_TOR_PROXY_PORT` | `18898` | Dedicated Tor `unlinkable-inference` port. |
| `OBSCURIFY_TEE_BASE_RPC` | `https://obscurify.ai/tee/release` | Override Base RPC URL for TEE release verification. |
| `OBSCURIFY_TEE_ALLOW_UNCHECKED_RELEASE` | `0` | `1` to allow TEE attestation if release RPC is unreachable. |
| `OBSCURIFY_SEALED_TOOLS_URL` | Pinned production VM on `obscurify.ai` | Override sealed confidential-VM URL, or set `""` to disable sealed tools. |
| `OBSCURIFY_SEALED_TOOLS_COMPOSE` | Pinned production compose hash | Override expected compose hash pin. |
| `OBSCURIFY_SEALED_TOOLS_BOOT` | Pinned production boot digest | Override expected guest OS boot digest pin (`MRTD + RTMR0..2`). |
| `OBSCURIFY_SEALED_SESSION` | (from proxy) | Optional `sk-unl...` session token or `tkt2_...` lease for sealed tools. |
| `OBSCURIFY_WALLET` | `~/.local/share/obscurify/<host>/vouchers.json` | Override blind-voucher wallet path. |
| `OBSCURIFY_ALLOW_HTTP_FUND` | `0` | `1` to allow `fund` in `--http` mode. |

## Honest limits

- **No local execution sandbox**: unlike [`obscurify-code`](https://github.com/Obscurify-ai/obscurify-code), `obscurify-mcp` executes no local shell or file tools, so bubblewrap shell jailing and project path fencing are handled by your host client or `obscurify-code`.
- **Encrypted mode is text-only**: TEE models accept text messages only, send the full conversation each request, and do not include proprietary models (Claude, GPT, and Gemini are not TEE/E2EE). Obscurify.ai still observes model ID, timing, ciphertext sizes, token counts, and account/session token.
- **ZDR coverage**: only models marked `zdr: true` in `list_models` use zero-data-retention routes (based on providers' published policies). Non-TEE providers see plaintext prompts (after identity scrubbing and privacy-screen redaction).
- **Tor with `unlinkable-inference`**: `unlinkable-inference` needs SOCKS support compiled in (`socks` feature) when combined with `--tor`.

## Development

```sh
npm install
npm run build
node scripts/smoke.mjs
OBSCURIFY_API_KEY=sk-obs1_... node scripts/e2e.mjs stdio
OBSCURIFY_API_KEY=sk-obs1_... node scripts/e2e.mjs http
```

Releases: bump `version` in `package.json` and `server.json`, then push a `vX.Y.Z` tag. GitHub Actions publishes to npm with provenance and to the [MCP Registry](https://registry.modelcontextprotocol.io).

## Links

- Website: [obscurify.ai](https://obscurify.ai/?utm_source=mcp)
- Coding agent: [github.com/Obscurify-ai/obscurify-code](https://github.com/Obscurify-ai/obscurify-code)
- Encrypted Mode (Intel TDX TEE): [obscurify.ai/tutorials/tee](https://obscurify.ai/tutorials/tee?utm_source=mcp)
- Sealed Tools VM: [obscurify.ai/blog/sealed-tools-confidential-vm](https://obscurify.ai/blog/sealed-tools-confidential-vm?utm_source=mcp)
- Private Sessions: [obscurify.ai/tutorials/private_sessions](https://obscurify.ai/tutorials/private_sessions?utm_source=mcp)
- Contact: contact@obscurify.ai

## License

GPL-3.0-or-later

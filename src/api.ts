// Thin client for the Obscurify.ai API (https://obscurify.ai/api-docs).
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { explainStatus, ObscurifyError, SITE_URL } from "./errors.js";
import { fundBuy, fundCollect, fundRedeem, fundStatus, getWalletPath, type FundMethod } from "./fund.js";
import { createPrivacyScreen, type PrivacyScreen } from "./privacy-screen.js";
import {
  DEFAULT_SEALED_TOOLS_BOOT,
  DEFAULT_SEALED_TOOLS_COMPOSE,
  DEFAULT_SEALED_TOOLS_URL,
  SealedToolsClient,
  type SealedToolsConfig,
  type SealedToolsStats,
} from "./sealed-tools.js";
import { isEncryptedModelName, normalizeEncryptedModel, TeeClient, type TeeStats } from "./tee.js";
import { DEFAULT_TOR_PROXY, ONION_ORIGIN, TOR_PROXY_PORT, torCheck, torListening } from "./tor.js";

export { ObscurifyError, SITE_URL } from "./errors.js";
export const VERSION: string = createRequire(import.meta.url)("../package.json").version;

export interface Config {
  transport: "stdio" | "http";
  apiKey?: string;
  /** OpenAI-compatible base URL, e.g. https://obscurify.ai/v1 */
  baseUrl: string;
  defaultModel: string;
  secondOpinionModels: string[];
  timeoutMs: number;
  /** Private sessions: model calls go through the local unlinkable-inference proxy. */
  private?: { url: string; bin: string };
  privacyScreen: boolean;
  tor?: { proxy: string; proxyPort: number };
  sealedTools?: SealedToolsConfig;
  allowHttpFund: boolean;
}

const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v?.trim() ?? "");
const falsy = (v: string | undefined) => /^(0|false|no|off)$/i.test(v?.trim() ?? "");

export function configFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { transport?: "stdio" | "http"; tor?: boolean } = {},
): Config {
  const transport = opts.transport ?? (env.MCP_TRANSPORT === "http" ? "http" : "stdio");
  const list = (s: string | undefined) =>
    (s ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const baseUrl = (env.OBSCURIFY_BASE_URL?.trim() || "https://obscurify.ai/v1").replace(/\/+$/, "");
  const origin = new URL(baseUrl).origin;

  const screenEnv = env.OBSCURIFY_PRIVACY_SCREEN;
  const privacyScreen = screenEnv !== undefined ? !falsy(screenEnv) && truthy(screenEnv) : transport === "stdio";

  const torEnabled = opts.tor ?? truthy(env.OBSCURIFY_TOR);
  const torProxy = env.OBSCURIFY_TOR_PROXY?.trim() || DEFAULT_TOR_PROXY;
  const torPort = Number(env.OBSCURIFY_TOR_PROXY_PORT || TOR_PROXY_PORT);

  const sealedUrlEnv = env.OBSCURIFY_SEALED_TOOLS_URL;
  const useDefaultSealed = sealedUrlEnv === undefined && origin === "https://obscurify.ai";
  const sealedUrl = (useDefaultSealed ? DEFAULT_SEALED_TOOLS_URL : sealedUrlEnv)?.trim().replace(/\/+$/, "");
  const sealedTools: SealedToolsConfig | undefined = sealedUrl
    ? {
        url: sealedUrl,
        compose: env.OBSCURIFY_SEALED_TOOLS_COMPOSE?.trim() ?? (useDefaultSealed ? DEFAULT_SEALED_TOOLS_COMPOSE : undefined),
        boot: env.OBSCURIFY_SEALED_TOOLS_BOOT?.trim() ?? (useDefaultSealed ? DEFAULT_SEALED_TOOLS_BOOT : undefined),
        session: env.OBSCURIFY_SEALED_SESSION?.trim() || undefined,
      }
    : undefined;

  return {
    transport,
    apiKey: env.OBSCURIFY_API_KEY?.trim() || undefined,
    baseUrl,
    defaultModel: env.OBSCURIFY_DEFAULT_MODEL?.trim() || "deepseek/deepseek-v4-flash",
    secondOpinionModels: list(env.OBSCURIFY_SECOND_OPINION_MODELS).length
      ? list(env.OBSCURIFY_SECOND_OPINION_MODELS)
      : ["deepseek/deepseek-v4-flash", "meta-llama/llama-3.3-70b-instruct", "qwen/qwen3.8-27b"],
    timeoutMs: Number(env.OBSCURIFY_TIMEOUT_MS) > 0 ? Number(env.OBSCURIFY_TIMEOUT_MS) : 180_000,
    private: truthy(env.OBSCURIFY_PRIVATE)
      ? {
          url: (env.OBSCURIFY_PRIVATE_URL?.trim() || "http://127.0.0.1:8899").replace(/\/+$/, ""),
          bin: env.UNLINKABLE_BIN?.trim() || "unlinkable-inference",
        }
      : undefined,
    privacyScreen,
    tor: torEnabled ? { proxy: torProxy, proxyPort: torPort } : undefined,
    sealedTools,
    allowHttpFund: truthy(env.OBSCURIFY_ALLOW_HTTP_FUND),
  };
}

export type Role = "system" | "user" | "assistant";
export interface Message {
  role: Role;
  content: string;
}

export interface Completion {
  model: string;
  content: string;
  reasoning?: string;
  finishReason?: string;
  promptTokens?: number;
  completionTokens?: number;
  cost?: number;
  tee?: {
    verified: boolean;
    receiptVerified: boolean;
    receiptId: string;
    tcb?: string;
  };
}

export interface ModelInfo {
  id: string;
  name: string;
  providers: string[];
  context_length: number;
  input_per_million: number;
  output_per_million: number;
  tools: boolean;
  e2ee: boolean;
  zdr: boolean;
  plan: "any" | "casual" | "pro";
}

export interface AccountInfo {
  balance_usd: number;
  spendable_balance_usd?: number;
  low_balance?: boolean;
  low_balance_threshold_usd?: number;
  plan: string;
  included_credit_usd: number;
  included_credit_used_usd: number;
  input_tokens_this_period: number;
  output_tokens_this_period: number;
  can_use_frontier_models: boolean;
  can_use_uncensored_models: boolean;
  next_charge_date: string | null;
}

export interface PrivacyStatusInfo {
  route: "direct" | "unlinkable";
  proxy_url?: string;
  privacy_screen: {
    enabled: boolean;
    mode: "full" | "tokens-only" | "off";
    hidden: { secrets: number; paths: number; identity: number; remotes: number };
  };
  tor: {
    enabled: boolean;
    proxy?: string;
    listening?: boolean;
    check?: { isTor: boolean; ip?: string; error?: string };
  };
  tee: TeeStats;
  sealed_tools: SealedToolsStats | { enabled: false };
  proxy_wallet?: unknown;
}

/** `**opus-5**` style patterns from /frontier_models and /uncensored_models. */
function globToRegex(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

const CACHE_MS = 10 * 60 * 1000;

export class ObscurifyClient {
  readonly privacyScreen?: PrivacyScreen;
  readonly tee = new TeeClient();
  readonly sealedTools?: SealedToolsClient;

  private modelsCache?: { at: number; models: ModelInfo[] };
  private lowBalanceUsd: number | null = null;
  private proxyBoot?: Promise<string>;

  constructor(readonly config: Config) {
    if (config.privacyScreen) {
      this.privacyScreen = createPrivacyScreen(config.transport === "http" ? "tokens-only" : "full");
    }
    if (config.sealedTools) {
      this.sealedTools = new SealedToolsClient(
        config.sealedTools,
        () => this.root,
        () => this.resolveSealedSession(),
        this.privacyScreen,
      );
    }
  }

  lowBalanceNotice(): string | null {
    if (this.lowBalanceUsd === null) return null;
    return `Low balance ($${this.lowBalanceUsd.toFixed(2)} left). Add funds at ${SITE_URL} or with the \`fund\` tool.`;
  }

  /** Site root, for the non-/v1 account endpoints. */
  get root(): string {
    return this.config.baseUrl.replace(/\/v1$/, "");
  }

  private requireKey(): string {
    if (!this.config.apiKey) {
      throw new ObscurifyError(
        "No API key. Set OBSCURIFY_API_KEY to an Obscurify.ai API key (sk-obs1_...). " +
          `Create an account at ${SITE_URL} (a random account code, no email), add a balance, then click Show API Key on https://obscurify.ai/account.`,
      );
    }
    return this.config.apiKey;
  }

  private async ensureTorReady(): Promise<void> {
    if (!this.config.tor) return;
    if (!(await torListening(this.config.tor.proxy))) {
      throw new ObscurifyError(
        `Tor mode is enabled (--tor / OBSCURIFY_TOR=1) but no Tor SOCKS proxy is listening on ${this.config.tor.proxy}; refusing to send over clearnet.`,
      );
    }
  }

  private async request<T>(url: string, init: RequestInit & { auth?: boolean; timeoutMs?: number } = {}): Promise<T> {
    await this.ensureTorReady();
    const timeoutMs = init.timeoutMs ?? this.config.timeoutMs;
    const headers: Record<string, string> = {
      "User-Agent": `obscurify-mcp/${VERSION}`,
      Accept: "application/json",
    };
    if (init.body) headers["Content-Type"] = "application/json";
    if (init.auth) headers.Authorization = `Bearer ${this.requireKey()}`;
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = e as Error;
      if (err.name === "TimeoutError") {
        throw new ObscurifyError(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
      }
      throw new ObscurifyError(`Could not reach Obscurify.ai: ${err.message}`);
    }
    const lowHdr = res.headers.get("x-obscurify-balance-low");
    if (lowHdr !== null) {
      const n = Number(lowHdr);
      if (Number.isFinite(n)) this.lowBalanceUsd = n;
    } else if (init.auth && res.ok) {
      this.lowBalanceUsd = null;
    }
    const text = await res.text();
    if (!res.ok) throw new ObscurifyError(explainStatus(res.status, text), res.status);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ObscurifyError(`Unexpected response from Obscurify.ai (HTTP ${res.status}).`, res.status);
    }
  }

  private proxyAddress(): { url: string; bin: string; wantServer: string; tor: boolean } {
    const bin = this.config.private?.bin || process.env.UNLINKABLE_BIN?.trim() || "unlinkable-inference";
    if (this.config.tor) {
      return {
        url: `http://127.0.0.1:${this.config.tor.proxyPort}`,
        bin,
        wantServer: ONION_ORIGIN,
        tor: true,
      };
    }
    return {
      url: (this.config.private?.url || process.env.OBSCURIFY_PRIVATE_URL?.trim() || "http://127.0.0.1:8899").replace(/\/+$/, ""),
      bin,
      wantServer: this.root,
      tor: false,
    };
  }

  /**
   * Private mode / sealed tools: make sure the unlinkable-inference proxy runs (start it if
   * not; it keeps running after this process so open sessions close when idle).
   */
  async ensureProxy(): Promise<string> {
    if (this.proxyBoot) return this.proxyBoot;
    const boot = (async () => {
      await this.ensureTorReady();
      const target = this.proxyAddress();
      const statusOf = (url: string) =>
        fetch(`${url}/_unlinkable/status`, { signal: AbortSignal.timeout(2000) }).then(
          async (r) => (r.ok ? ((await r.json()) as { server?: string; keyset?: string }) : undefined),
          () => undefined,
        );

      const running = await statusOf(target.url);
      if (running) {
        if (running.server?.replace(/\/+$/, "") !== target.wantServer) {
          throw new ObscurifyError(
            `Proxy on ${target.url} points at ${running.server ?? "unknown"} instead of ${target.wantServer}; refusing to route.`,
          );
        }
        return target.url;
      }

      const listen = new URL(target.url).host;
      const args = ["serve", "--listen", listen, "--server", target.wantServer];
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        UNLINKABLE_SERVER: target.wantServer,
        ...(this.config.apiKey ? { OBSCURIFY_API_KEY: this.config.apiKey } : {}),
      };

      if (target.tor && this.config.tor) {
        const socks = this.config.tor.proxy.replace(/^socks5:/i, "socks5h:");
        Object.assign(env, { ALL_PROXY: socks, HTTPS_PROXY: socks, HTTP_PROXY: socks, NO_PROXY: "" });
        const baseWallet = process.env.UNLINKABLE_WALLET?.trim() || getWalletPath(this.root);
        args.push("--wallet", join(dirname(baseWallet), "tor-wallet.json"));
        const directUrl = (this.config.private?.url || process.env.OBSCURIFY_PRIVATE_URL?.trim() || "http://127.0.0.1:8899").replace(/\/+$/, "");
        const known = await statusOf(directUrl);
        if (known?.keyset && /^ks1-[0-9a-f]+$/.test(known.keyset)) {
          args.push("--pin", known.keyset);
        }
      } else if (process.env.UNLINKABLE_WALLET?.trim()) {
        args.push("--wallet", process.env.UNLINKABLE_WALLET.trim());
      }

      const started = await new Promise<string | null>((resolve) => {
        const child = spawn(target.bin, args, { detached: true, stdio: "ignore", env });
        child.once("error", (e) => resolve(e.message));
        child.once("spawn", () => {
          child.unref();
          resolve(null);
        });
      });
      if (started) {
        throw new ObscurifyError(
          `Private sessions and sealed tools need the unlinkable-inference proxy (${started}). Install it with ` +
            "`cargo install unlinkable-inference-cli`, set UNLINKABLE_BIN, or set OBSCURIFY_SEALED_SESSION. " +
            "Guide: https://obscurify.ai/tutorials/private_sessions",
        );
      }
      const delays = [15, 25, 50, 100, 200];
      for (let i = 0; i < 42; i++) {
        await new Promise((r) => setTimeout(r, delays[i] ?? 250));
        const st = await statusOf(target.url);
        if (st) {
          if (st.server?.replace(/\/+$/, "") !== target.wantServer) {
            throw new ObscurifyError(`Proxy on ${target.url} points at ${st.server ?? "unknown"} instead of ${target.wantServer}.`);
          }
          return target.url;
        }
      }
      throw new ObscurifyError(
        target.tor
          ? `The Tor unlinkable-inference proxy did not start on ${target.url} (note: unlinkable-inference needs SOCKS support for Tor).`
          : `The unlinkable-inference proxy did not start on ${target.url}.`,
      );
    })();
    this.proxyBoot = boot.finally(() => {
      if (this.proxyBoot === boot) this.proxyBoot = undefined;
    });
    return this.proxyBoot;
  }

  private async getProxySessionKey(): Promise<string> {
    const proxyUrl = await this.ensureProxy();
    const r = await fetch(`${proxyUrl}/_unlinkable/key`, { signal: AbortSignal.timeout(60_000) }).catch((e) => {
      throw new ObscurifyError(`Could not read private session key from ${proxyUrl}/_unlinkable/key: ${(e as Error).message}`);
    });
    const text = (await r.text()).trim();
    if (!r.ok || !text.startsWith("sk-unl")) {
      throw new ObscurifyError(
        `Private session key unavailable from ${proxyUrl}/_unlinkable/key (HTTP ${r.status}): ${text.slice(0, 200)}`,
        r.status,
      );
    }
    return text;
  }

  private async resolveSealedSession(): Promise<string> {
    if (this.config.sealedTools?.session) return this.config.sealedTools.session;
    if (this.config.apiKey?.startsWith("sk-unl") || this.config.apiKey?.startsWith("tkt2_")) {
      return this.config.apiKey;
    }
    return this.getProxySessionKey();
  }

  private redactMessages(messages: Message[]): Message[] {
    if (!this.privacyScreen) return messages;
    try {
      return messages.map((m) => ({ role: m.role, content: this.privacyScreen!.redact(m.content) }));
    } catch (e) {
      throw new ObscurifyError(`Privacy screen failed; refusing to send request (${(e as Error).message}).`);
    }
  }

  private revealCompletion(c: Completion): Completion {
    if (!this.privacyScreen) return c;
    return {
      ...c,
      content: this.privacyScreen.reveal(c.content),
      reasoning: c.reasoning ? this.privacyScreen.reveal(c.reasoning) : undefined,
    };
  }

  async complete(opts: {
    model?: string;
    messages: Message[];
    encrypted?: boolean;
    reasoningEffort?: string;
    maxTokens?: number;
    temperature?: number;
    timeoutMs?: number;
  }): Promise<Completion> {
    await this.ensureTorReady();
    const messages = this.redactMessages(opts.messages);
    const rawModel = (opts.model || this.config.defaultModel).trim();
    const normalizedTeeModel = normalizeEncryptedModel(rawModel);
    const explicitEncrypted = Boolean(opts.encrypted) || rawModel.endsWith(":encrypted");

    let catalogModel: ModelInfo | undefined;
    if (explicitEncrypted || isEncryptedModelName(rawModel)) {
      const list = await this.models().catch(() => undefined);
      if (list) {
        catalogModel = list.find((m) => m.id === rawModel || m.id === normalizedTeeModel);
        if (explicitEncrypted && (!catalogModel || !catalogModel.e2ee)) {
          throw new ObscurifyError(
            `Model "${rawModel}" does not support encrypted TEE mode (use list_models with e2ee_only=true to pick a TEE model).`,
          );
        }
      }
    }

    const useEncrypted = explicitEncrypted || isEncryptedModelName(rawModel) || Boolean(catalogModel?.e2ee);
    if (useEncrypted) {
      const token = this.config.private ? await this.getProxySessionKey() : this.requireKey();
      const res = await this.tee.complete({
        origin: this.root,
        token,
        model: normalizedTeeModel,
        messages,
        maxTokens: opts.maxTokens ?? 4096,
        reasoningEffort: opts.reasoningEffort,
        temperature: opts.temperature,
        timeoutMs: opts.timeoutMs ?? this.config.timeoutMs,
        userAgent: `obscurify-mcp/${VERSION}`,
      });
      return this.revealCompletion(res);
    }

    const body: Record<string, unknown> = {
      model: rawModel,
      messages,
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.reasoningEffort) body.reasoning_effort = opts.reasoningEffort;
    type Resp = {
      model?: string;
      choices?: { finish_reason?: string; message?: { content?: string | null; reasoning?: string | null; reasoning_content?: string | null } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };
    const base = this.config.private ? `${await this.ensureProxy()}/v1` : this.config.baseUrl;
    const data = await this.request<Resp>(`${base}/chat/completions`, {
      method: "POST",
      auth: true,
      body: JSON.stringify(body),
      timeoutMs: opts.timeoutMs,
    });
    const choice = data.choices?.[0];
    return this.revealCompletion({
      model: data.model || String(body.model),
      content: choice?.message?.content ?? "",
      reasoning: choice?.message?.reasoning || choice?.message?.reasoning_content || undefined,
      finishReason: choice?.finish_reason,
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      cost: data.usage?.cost,
    });
  }

  async models(): Promise<ModelInfo[]> {
    if (this.modelsCache && Date.now() - this.modelsCache.at < CACHE_MS) return this.modelsCache.models;
    type Raw = {
      id: string;
      name?: string;
      providers?: string[];
      context_length?: number;
      decisions?: boolean;
      tools?: boolean;
      e2ee?: boolean;
      categories?: string[];
      pricing?: { prompt?: number | string; completion?: number | string };
    };
    const [list, frontier, uncensored] = await Promise.all([
      this.request<{ data: Raw[] }>(`${this.config.baseUrl}/models`),
      this.request<{ frontier_models?: string[] }>(`${this.root}/frontier_models`).catch(() => ({ frontier_models: [] })),
      this.request<{ uncensored_models?: string[] }>(`${this.root}/uncensored_models`).catch(() => ({ uncensored_models: [] })),
    ]);
    const frontierRe = (frontier.frontier_models ?? []).map(globToRegex);
    const uncensoredRe = (uncensored.uncensored_models ?? []).map(globToRegex);
    const perM = (v: number | string | undefined) => Math.round(Number(v ?? 0) * 1e6 * 1000) / 1000;
    const cleanName = (raw: string | undefined, providers: string[]) => {
      let rest = (raw ?? "").includes(": ") ? (raw ?? "").split(": ").slice(1).join(": ") : (raw ?? "");
      rest = rest.trim();
      for (const h of providers) {
        const suffix = ` (${h})`;
        if (rest.toLowerCase().endsWith(suffix.toLowerCase())) {
          rest = rest.slice(0, rest.length - suffix.length).trimEnd();
        }
      }
      return rest;
    };
    const models = list.data
      .filter((m) => !m.decisions)
      .map((m): ModelInfo => {
        const providers = Array.isArray(m.providers)
          ? m.providers.map((p) => String(p ?? "").trim()).filter(Boolean)
          : [];
        return {
          id: m.id,
          name: cleanName(m.name, providers) || m.id,
          providers,
          context_length: m.context_length ?? 0,
          input_per_million: perM(m.pricing?.prompt),
          output_per_million: perM(m.pricing?.completion),
          tools: Boolean(m.tools),
          e2ee: Boolean(m.e2ee),
          zdr: (m.categories ?? []).includes("Zero retention"),
          plan: uncensoredRe.some((r) => r.test(m.id)) ? "pro" : frontierRe.some((r) => r.test(m.id)) ? "casual" : "any",
        };
      });
    this.modelsCache = { at: Date.now(), models };
    return models;
  }

  async account(): Promise<AccountInfo> {
    type Tier = {
      tier: string;
      included_credit: number;
      credit_used: number;
      input_tokens_used: number;
      output_tokens_used: number;
      can_access_frontier: boolean;
      can_access_uncensored: boolean;
      next_charge_date: string | null;
    };
    const [bal, tier] = await Promise.all([
      this.request<{
        balance: number;
        spendable_balance?: number;
        low_balance?: boolean;
        low_balance_threshold?: number;
      }>(`${this.root}/get_user_balance`, { auth: true }),
      this.request<Tier>(`${this.root}/account_tier`, { auth: true }),
    ]);
    if (bal.low_balance) {
      this.lowBalanceUsd = bal.spendable_balance ?? bal.balance;
    }
    const planNames: Record<string, string> = { pay_as_you_go: "Pay As You Go", casual: "Basic", pro: "Pro" };
    return {
      balance_usd: bal.balance,
      spendable_balance_usd: bal.spendable_balance,
      low_balance: bal.low_balance,
      low_balance_threshold_usd: bal.low_balance_threshold,
      plan: planNames[tier.tier] ?? tier.tier,
      included_credit_usd: tier.included_credit,
      included_credit_used_usd: tier.credit_used,
      input_tokens_this_period: tier.input_tokens_used,
      output_tokens_this_period: tier.output_tokens_used,
      can_use_frontier_models: tier.can_access_frontier,
      can_use_uncensored_models: tier.can_access_uncensored,
      next_charge_date: tier.next_charge_date,
    };
  }

  async fund(opts: {
    action: "buy" | "status" | "collect" | "redeem";
    amount?: number;
    method?: FundMethod;
    orderId?: string;
    now?: boolean;
  }): Promise<{ text: string; data: unknown }> {
    if (this.config.transport === "http" && !this.config.allowHttpFund) {
      throw new ObscurifyError(
        "The `fund` tool touches the host's local voucher wallet and is disabled in HTTP mode by default (set OBSCURIFY_ALLOW_HTTP_FUND=1 to allow).",
      );
    }
    await this.ensureTorReady();
    switch (opts.action) {
      case "buy": {
        if (!opts.method) {
          throw new ObscurifyError("`fund` action `buy` requires `method` (xmr, btc, lightning, usdc, usdt, eth).");
        }
        const res = await fundBuy({ origin: this.root, amount: opts.amount, method: opts.method });
        return { text: res.text, data: { order: res.order, wallet: res.wallet } };
      }
      case "status": {
        const res = fundStatus(this.root);
        return { text: res.text, data: res.summary };
      }
      case "collect": {
        const res = await fundCollect({ origin: this.root, orderId: opts.orderId });
        return { text: res.text, data: { result: res.result, summary: res.summary } };
      }
      case "redeem": {
        const apiKey = this.requireKey();
        const res = await fundRedeem({ origin: this.root, apiKey, now: opts.now });
        return { text: res.text, data: res.result };
      }
    }
  }

  async privacyStatus(checkTor = false): Promise<PrivacyStatusInfo> {
    const proxyTarget = this.proxyAddress();
    const proxyRunning = await fetch(`${proxyTarget.url}/_unlinkable/status`, { signal: AbortSignal.timeout(1500) }).then(
      async (r) => (r.ok ? ((await r.json()) as { wallet?: unknown }) : undefined),
      () => undefined,
    );
    const listening = this.config.tor ? await torListening(this.config.tor.proxy) : undefined;
    const check = this.config.tor && checkTor && listening ? await torCheck() : undefined;

    return {
      route: this.config.private ? "unlinkable" : "direct",
      proxy_url: this.config.private || proxyRunning ? proxyTarget.url : undefined,
      privacy_screen: {
        enabled: Boolean(this.privacyScreen),
        mode: this.privacyScreen ? this.privacyScreen.mode : "off",
        hidden: this.privacyScreen ? this.privacyScreen.summary() : { secrets: 0, paths: 0, identity: 0, remotes: 0 },
      },
      tor: {
        enabled: Boolean(this.config.tor),
        proxy: this.config.tor?.proxy,
        listening,
        check,
      },
      tee: { ...this.tee.stats },
      sealed_tools: this.sealedTools ? { ...this.sealedTools.stats } : { enabled: false },
      ...(proxyRunning?.wallet ? { proxy_wallet: proxyRunning.wallet } : {}),
    };
  }
}

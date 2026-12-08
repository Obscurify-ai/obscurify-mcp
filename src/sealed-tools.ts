import { ObscurifyError } from "./errors.js";
import type { PrivacyScreen } from "./privacy-screen.js";
import { loadTeeWasm, type E2eeSessionInstance } from "./tee-wasm.js";

export const DEFAULT_SEALED_TOOLS_URL = "https://2f8529d5f8deaa823b88262719630eddad540043-8095.dstack-pha1-prod9.phala.network";
export const DEFAULT_SEALED_TOOLS_COMPOSE = "633b4353cf739f0744ae3618308c9cbe1c517d9da0bde1f1c2140c1446906a01";
export const DEFAULT_SEALED_TOOLS_BOOT = "5116a21bf8d014d61cfbbfa57ed567336731447d45139cde3102515ec9d38905";

const SERVICE = "obscurify-sealed-tools";
const REATTEST_MS = 10 * 60_000;
const PAD_BUCKETS = [4096, 16384, 65536, 262144];

function padJson(obj: Record<string, unknown>): string {
  const raw = JSON.stringify(obj);
  const len = Buffer.byteLength(raw, "utf8");
  const bucket = PAD_BUCKETS.find((b) => b >= len + 16);
  if (!bucket) return raw;
  return JSON.stringify({ ...obj, _p: "0".repeat(Math.max(0, bucket - len - 10)) });
}

export interface SealedToolsConfig {
  url: string;
  compose?: string;
  boot?: string;
  session?: string;
}

export interface SealedToolsStats {
  enabled: boolean;
  attested: number;
  calls: number;
  ok: number;
  failed: number;
  compose?: string;
  boot?: string;
  tcb?: string;
}

export class SealedToolsClient {
  readonly stats: SealedToolsStats;
  private att?: { key: string; at: number };
  private cachedLease?: { secret: string; ticket: string; credit: number; until: number };

  constructor(
    private readonly cfg: SealedToolsConfig,
    private readonly getOrigin: () => string,
    private readonly resolveSession: () => Promise<string>,
    private readonly privacyScreen?: PrivacyScreen,
  ) {
    this.stats = {
      enabled: true,
      attested: 0,
      calls: 0,
      ok: 0,
      failed: 0,
      compose: cfg.compose,
      boot: cfg.boot,
    };
  }

  private screenValue(v: unknown): unknown {
    if (!this.privacyScreen) return v;
    if (typeof v === "string") return this.privacyScreen.redact(v);
    if (Array.isArray(v)) return v.map((x) => this.screenValue(x));
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.screenValue(x)]));
    }
    return v;
  }

  private async getLease(
    secret: string,
    opts: { force?: boolean; leaseUsd?: number; strict?: boolean } = {},
  ): Promise<string> {
    if (secret.startsWith("tkt2_")) return secret;
    const leaseUsd = opts.leaseUsd ?? 0.25;
    if (
      !opts.force &&
      this.cachedLease &&
      this.cachedLease.secret === secret &&
      this.cachedLease.until > Date.now() &&
      (!opts.strict || this.cachedLease.credit >= leaseUsd)
    ) {
      return this.cachedLease.ticket;
    }
    const apiBase = this.getOrigin().replace(/\/+$/, "");
    const payload: Record<string, unknown> = leaseUsd > 0 ? { lease_usd: leaseUsd } : {};
    if (opts.strict) payload.strict = true;

    const r = await fetch(`${apiBase}/web/tools/ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });
    const data = (await r.json().catch(() => ({}))) as {
      ticket?: string;
      credit_usd?: string | number;
      expires_in?: number;
      error?: string | { message?: string };
    };
    if (!r.ok || !data.ticket) {
      const msg = typeof data.error === "string" ? data.error : data.error?.message;
      throw new ObscurifyError(msg ?? `Could not obtain a sealed-tool lease (HTTP ${r.status}).`, r.status);
    }
    this.cachedLease = {
      secret,
      ticket: data.ticket,
      credit: Number(data.credit_usd || 0),
      until: Date.now() + Math.max(60, (data.expires_in ?? 3600) - 300) * 1000,
    };
    return data.ticket;
  }

  private async attest(): Promise<{ key: string }> {
    if (this.att && Date.now() - this.att.at < REATTEST_MS) return this.att;
    const wasm = await loadTeeWasm();
    const nonce = wasm.newNonce();
    const url = this.cfg.url.replace(/\/+$/, "");
    const r = await fetch(`${url}/aci/attestation?nonce=${nonce}`, { signal: AbortSignal.timeout(90_000) });
    const text = await r.text();
    if (!r.ok) {
      throw new ObscurifyError(`Sealed tools VM attestation returned HTTP ${r.status}.`, r.status);
    }
    const pccs = `${this.getOrigin().replace(/\/+$/, "")}/tee/pccs`;
    const report = await wasm.verifyAttestation(text, nonce, pccs, "", this.cfg.boot || undefined);
    const failed = report.checks.filter((c) => c.status !== "pass" && c.id !== "approved_release");

    type Keyset = { service?: string; e2ee_public_keys?: { algo?: string; public_key?: string }[] };
    const parsed = JSON.parse(text) as { attestation?: { workload_keyset?: Keyset } };
    const keyset = parsed.attestation?.workload_keyset;
    const key = keyset?.e2ee_public_keys?.find((k) => k.algo === "secp256k1-aes-256-gcm-hkdf-sha256")?.public_key?.toLowerCase();

    if (failed.length || !key) {
      throw new ObscurifyError(
        `Sealed tools VM failed attestation: ${failed.map((c) => `${c.label ?? c.id}: ${c.detail ?? c.status}`).join("; ") || "missing e2ee key"}`,
      );
    }
    if (!this.cfg.compose || report.compose_hash !== this.cfg.compose.toLowerCase()) {
      throw new ObscurifyError(
        `Sealed tools VM runs compose ${report.compose_hash ?? "unknown"}, not the pinned ${this.cfg.compose ?? "(none)"}; nothing sent.`,
      );
    }
    if (this.cfg.boot && report.boot_digest !== this.cfg.boot.toLowerCase()) {
      throw new ObscurifyError(
        `Sealed tools VM runs guest OS ${report.boot_digest ?? "unknown"}, not the pinned ${this.cfg.boot}; nothing sent.`,
      );
    }
    if (keyset?.service !== SERVICE) {
      throw new ObscurifyError("Attested key does not belong to the Obscurify.ai sealed tools runner; nothing sent.");
    }
    this.stats.attested++;
    this.stats.compose = report.compose_hash;
    this.stats.boot = report.boot_digest;
    this.stats.tcb = report.tcb_status;
    this.att = { key, at: Date.now() };
    return this.att;
  }

  async call(name: string, rawArgs: Record<string, unknown>): Promise<{ output: unknown; cost: string; compose?: string }> {
    const flat = JSON.stringify(rawArgs);
    if (this.privacyScreen) {
      if (this.privacyScreen.known.some((s) => s && flat.includes(s))) {
        throw new ObscurifyError(
          `${name} was not run: arguments contain a local secret, and a web tool would send it outside.`,
        );
      }
    }
    let args: Record<string, unknown>;
    try {
      args = this.screenValue(rawArgs) as Record<string, unknown>;
    } catch (e) {
      throw new ObscurifyError(`${name} was not run: privacy screen failed (${(e as Error).message}).`);
    }

    const secret = this.cfg.session || (await this.resolveSession());
    const url = this.cfg.url.replace(/\/+$/, "");
    let leaseOpts: { force?: boolean; leaseUsd?: number; strict?: boolean } = {};

    for (let attempt = 0; attempt < 3; attempt++) {
      const { key } = await this.attest();
      const lease = await this.getLease(secret, leaseOpts);
      leaseOpts = {};

      let keys: E2eeSessionInstance | undefined;
      try {
        const wasm = await loadTeeWasm();
        keys = new wasm.E2eeSession();
        const { body } = keys.encryptRequest(
          key,
          JSON.stringify({ messages: [{ role: "user", content: padJson({ lease, name, arguments: args }) }] }),
        );
        const r = await fetch(`${url}/v1/tools/call`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-client-pub-key": keys.publicKey(),
            "x-model-pub-key": key,
            "x-signing-algo": "ecdsa",
          },
          body,
          signal: AbortSignal.timeout(120_000),
        });
        if (r.status === 409 && attempt < 2) {
          this.att = undefined;
          continue;
        }
        if (r.status === 401 && attempt < 2) {
          this.cachedLease = undefined;
          leaseOpts = { force: true };
          continue;
        }
        const reply = (await r.json().catch(() => ({}))) as {
          code?: string;
          error?: string;
          choices?: { message?: { content?: string } }[];
        };
        if (r.status === 402 && reply.code === "lease_needed" && name === "market_call" && attempt < 2) {
          leaseOpts = {
            force: true,
            strict: true,
            leaseUsd: Math.max(0.25, Number(args?.max_cost_usd) || 0.5),
          };
          continue;
        }
        this.stats.calls++;
        if (!r.ok) {
          this.stats.failed++;
          throw new ObscurifyError(`${name}: ${reply.error ?? `HTTP ${r.status}`}`, r.status);
        }
        const sealed = reply.choices?.[0]?.message?.content;
        if (typeof sealed !== "string" || !/^[0-9a-f]{186,}$/.test(sealed)) {
          this.stats.failed++;
          throw new ObscurifyError(`${name}: sealed tools VM returned an unencrypted reply; ignored.`);
        }
        const decrypted = JSON.parse(keys.decryptCompletion(JSON.stringify(reply))) as {
          choices: { message: { content: string } }[];
        };
        const result = JSON.parse(decrypted.choices[0].message.content) as {
          ok?: boolean;
          error?: string;
          output?: unknown;
          cost_usd?: string | number;
        };
        const costUsd = String(result.cost_usd ?? "0");
        if (!result.ok) {
          this.stats.failed++;
          throw new ObscurifyError(`${name}: ${result.error ?? "tool call failed"}`);
        }
        this.stats.ok++;
        return { output: result.output, cost: costUsd, compose: this.stats.compose };
      } finally {
        keys?.free();
      }
    }
    throw new ObscurifyError(`${name}: exhausted retries.`);
  }
}

import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import * as vouchers from "@obscurify/cli/lib/vouchers.mjs";
import { walletPath } from "@obscurify/cli/lib/wallet.mjs";
import { ObscurifyError } from "./errors.js";

export const METHODS = ["xmr", "btc", "lightning", "usdc", "usdt", "eth"] as const;
export type FundMethod = (typeof METHODS)[number];

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function paymentUri(coin: string, address: string, amount?: string | number): string {
  const c = coin.toUpperCase();
  if (c === "XMR") return `monero:${address}${amount ? `?tx_amount=${amount}` : ""}`;
  if (c === "BTC") return `bitcoin:${address}${amount ? `?amount=${amount}` : ""}`;
  if (c === "LIGHTNING" || /^ln(bc|tb)/i.test(address)) return `lightning:${address}`;
  return address;
}

export function acquireWalletLock(path: string): (() => void) | undefined {
  const file = `${path}.lock`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const mine = `${process.pid}:${randomBytes(8).toString("hex")}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      try {
        writeSync(fd, mine);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          if (readFileSync(file, "utf8").trim() === mine) rmSync(file, { force: true });
        } catch {
          /* ignore */
        }
      };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") throw e;
      let raw = "";
      for (let r = 0; r < 3; r++) {
        try {
          raw = readFileSync(file, "utf8").trim();
        } catch {
          raw = "";
        }
        if (raw) break;
        sleepSync(25);
      }
      const pid = Number(raw.split(":")[0]);
      let alive = false;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (kerr) {
          alive = (kerr as NodeJS.ErrnoException).code !== "ESRCH";
        }
      }
      if (alive) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

function withWalletLock<T>(origin: string, fn: (ctx: vouchers.VoucherContext) => Promise<T> | T): Promise<T> {
  const ctx = vouchers.context(origin);
  const release = acquireWalletLock(ctx.path);
  if (!release) {
    throw new ObscurifyError(
      "Another process is currently updating the voucher wallet (" + ctx.path + "); try again in a moment.",
    );
  }
  return Promise.resolve()
    .then(() => fn(ctx))
    .finally(() => release());
}

export async function fundBuy(opts: { origin: string; amount?: number; method: FundMethod }): Promise<{
  text: string;
  order: vouchers.BuyResult;
  wallet: string;
}> {
  return withWalletLock(opts.origin, async (ctx) => {
    const order = await vouchers.buy(ctx, { method: opts.method, amount: opts.amount });
    const lines = [
      `Order ${order.order_id}: pay ${opts.amount ? `$${opts.amount}` : "any amount"} with ${opts.method.toUpperCase()}. No account is attached to it.`,
    ];
    for (const [coin, address] of Object.entries(order.addresses ?? {})) {
      const howMuch = order.amounts?.[coin];
      const uri = paymentUri(coin, address, howMuch);
      lines.push("", `${coin}: ${howMuch ? `${howMuch} to ` : ""}${address}`, `URI: ${uri}`);
    }
    lines.push("", `Wallet: ${ctx.path}`, "After paying, run `fund` with action `collect` to mint blind vouchers, then `redeem` after the 5-60 min privacy delay.");
    return { text: lines.join("\n"), order, wallet: ctx.path };
  });
}

export function fundStatus(origin: string): {
  text: string;
  summary: vouchers.VoucherSummary;
} {
  const ctx = vouchers.context(origin);
  const s = vouchers.summary(ctx);
  const lines = [`Vouchers held: ${dollars(s.held_cents)} (${dollars(s.ready_cents)} ready to deposit)`];
  if (s.next_ready_at) lines.push(`Next deposit ready at: ${new Date(s.next_ready_at).toISOString()}`);
  for (const o of s.open_orders) {
    lines.push(
      `Order ${o.order_id}: ${o.method}, ${o.status ?? "waiting for payment"}${o.funded_cents ? `, ${dollars(o.funded_cents)} received` : ""}`,
    );
  }
  if (s.waiting_batches) lines.push(`${s.waiting_batches} paid batch(es) waiting to be signed`);
  lines.push(`Wallet: ${s.path}`);
  return { text: lines.join("\n"), summary: s };
}

export async function fundCollect(opts: { origin: string; orderId?: string }): Promise<{
  text: string;
  result: vouchers.CollectResult;
  summary: vouchers.VoucherSummary;
}> {
  return withWalletLock(opts.origin, async (ctx) => {
    const result = await vouchers.collect(ctx, opts.orderId ? { only: opts.orderId } : {});
    const s = vouchers.summary(ctx);
    const lines: string[] = [];
    if (result.total > 0) {
      lines.push(
        `Collected ${dollars(result.total)} in blind vouchers. Ready after a random 5-60 minute privacy wait (or call \`fund\` \`redeem\` with \`now: true\`).`,
      );
    } else {
      lines.push("No newly confirmed payments ready to collect.");
    }
    for (const st of result.states) {
      lines.push(`Order ${st.order.order_id}: ${st.status?.status ?? st.order.status ?? "waiting"}`);
    }
    lines.push(`Wallet held: ${dollars(s.held_cents)} (${dollars(s.ready_cents)} ready) · ${s.path}`);
    return { text: lines.join("\n"), result, summary: s };
  });
}

export async function fundRedeem(opts: { origin: string; apiKey: string; now?: boolean }): Promise<{
  text: string;
  result: vouchers.RedeemResult;
}> {
  return withWalletLock(opts.origin, async (ctx) => {
    const result = await vouchers.redeem(ctx, opts.apiKey, { now: Boolean(opts.now) });
    const lines = [
      `Redeemed ${result.redeemed} voucher(s): credited $${result.credited_usd.toFixed(2)}.`,
    ];
    if (result.balance !== null && result.balance !== undefined) {
      lines.push(`Account balance: $${Number(result.balance).toFixed(2)}`);
    }
    if (result.already_redeemed) lines.push(`Already redeemed: ${result.already_redeemed}`);
    if (result.invalid) lines.push(`Invalid: ${result.invalid}`);
    if (opts.now && result.redeemed > 0) {
      lines.push("Note: redeeming immediately skips the 5-60 minute random delay.");
    }
    return { text: lines.join("\n"), result };
  });
}

export function getWalletPath(origin: string): string {
  return walletPath(origin);
}

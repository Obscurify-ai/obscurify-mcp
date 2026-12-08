declare module "@obscurify/cli/lib/wallet.mjs" {
  export function walletPath(api: string): string;
}

declare module "@obscurify/cli/lib/vouchers.mjs" {
  export interface VoucherContext {
    api: string;
    path: string;
  }
  export interface OpenOrder {
    order_id: string;
    method: string;
    amount_cents?: number | null;
    funded_cents?: number;
    status?: string;
  }
  export interface VoucherSummary {
    path: string;
    held_cents: number;
    ready_cents: number;
    next_ready_at: number | null;
    open_orders: OpenOrder[];
    waiting_batches: number;
  }
  export interface BuyResult {
    order_id: string;
    payment_method: string;
    amount_cents?: number;
    addresses?: Record<string, string>;
    amounts?: Record<string, string | number>;
    network?: string;
    expires_at?: string;
  }
  export interface CollectResult {
    total: number;
    states: { order: OpenOrder; status?: { status?: string; funded_cents?: number } }[];
  }
  export interface RedeemResult {
    redeemed: number;
    credited_usd: number;
    already_redeemed: number;
    invalid: number;
    balance: number | null;
    pro_access_until: string | null;
  }

  export function context(api: string, out?: unknown): VoucherContext;
  export function buy(ctx: VoucherContext, opts: { method: string; amount?: number; network?: string }): Promise<BuyResult>;
  export function collect(ctx: VoucherContext, opts?: { only?: string }): Promise<CollectResult>;
  export function summary(ctx: VoucherContext): VoucherSummary;
  export function redeem(ctx: VoucherContext, apiKey: string, opts?: { now?: boolean }): Promise<RedeemResult>;
}

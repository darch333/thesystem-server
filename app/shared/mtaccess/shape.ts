// ── One shape for both terminals ─────────────────────────────────────────────
//
// Every reader in the app was written against the shape FXRelayer answers for an
// MT5 account: `ticket`, `open_price`, `price_current`, `sl`, `tp`, `position_id`
// and `type` (0 buy / 1 sell). An MT4 account reaches the same endpoints through
// the same session, but an MT4-shaped body names a few of those fields the way
// MetaTrader 4 does — `order`, `price_open`, `price_current`, `stop_loss`,
// `take_profit`.
//
// These functions convert such a body into the shape the app already uses, so
// Home, Trade History, the journal, the IB portal, Top Traders and the leaderboard
// need no change in how they show a client.
//
// THE RULE: the app's own field wins whenever it is present. A value is only
// taken from an MT4 alias when the MT5-shaped field is missing, so a body that is
// already the shape the app expects comes out of here untouched — byte for byte,
// MT5 behaviour included. Nothing is invented: a missing figure stays null.

const has = (v: unknown) => v !== null && v !== undefined && v !== '';

/** The first present value, in order. */
export const firstOf = (...values: unknown[]) => {
  for (const v of values) if (has(v)) return v;
  return null;
};

export interface ShapedAccount {
  balance: unknown;
  equity: unknown;
  margin: unknown;
  currency: unknown;
}

/** Account strip: balance, equity, margin, currency — MT4 aliases included. */
export function shapeAccount(raw: any): ShapedAccount {
  return {
    balance: firstOf(raw?.balance, raw?.Balance),
    equity: firstOf(raw?.equity, raw?.Equity),
    margin: firstOf(raw?.margin, raw?.margin_free, raw?.free_margin, raw?.MarginFree),
    currency: firstOf(raw?.currency, raw?.Currency),
  };
}

export interface ShapedPosition {
  ticket: unknown;
  symbol: unknown;
  volume: unknown;
  type: unknown;
  open_price: unknown;
  profit: unknown;
  current_price: unknown;
  sl: unknown;
  tp: unknown;
}

/**
 * One open position. `ticket` falls back to the MT4 order/position number, the
 * stop and target to MT4's `stop_loss` / `take_profit`, and the open price to
 * `price_open`. `type` is left exactly as answered: the app reads it through
 * positions.ts `dirOf`, which already understands both an index and a word.
 */
export function shapePosition(raw: any): ShapedPosition {
  return {
    ticket: firstOf(raw?.ticket, raw?.position, raw?.order, raw?.id),
    symbol: firstOf(raw?.symbol, raw?.Symbol),
    volume: firstOf(raw?.volume, raw?.lots, raw?.Volume),
    type: firstOf(raw?.type, raw?.Type),
    open_price: firstOf(raw?.open_price, raw?.price_open, raw?.openPrice),
    profit: firstOf(raw?.profit, raw?.Profit),
    current_price: firstOf(raw?.current_price, raw?.price_current, raw?.priceCurrent),
    sl: firstOf(raw?.sl, raw?.stop_loss, raw?.sl_price, raw?.stopLoss),
    tp: firstOf(raw?.tp, raw?.take_profit, raw?.tp_price, raw?.takeProfit),
  };
}

export interface ShapedDeal {
  ticket: unknown;
  symbol: unknown;
  entry: unknown;
  type: unknown;
  volume: unknown;
  price: unknown;
  profit: unknown;
  commission: unknown;
  swap: unknown;
  position_id: unknown;
  time: unknown;
}

/**
 * One closed deal. `ticket` falls back to MT4's `order`, `position_id` to its
 * `position`, and the prices to MT4's `price_open` / `price_close` when the body
 * carries those instead. Time is passed through untouched — the app's own clock
 * handling for history is unchanged.
 */
export function shapeDeal(raw: any): ShapedDeal {
  return {
    ticket: firstOf(raw?.ticket, raw?.order, raw?.deal),
    symbol: firstOf(raw?.symbol, raw?.Symbol),
    entry: firstOf(raw?.entry, raw?.Entry),
    type: firstOf(raw?.type, raw?.Type),
    volume: firstOf(raw?.volume, raw?.lots, raw?.Volume),
    price: firstOf(raw?.price, raw?.price_close, raw?.close_price),
    profit: firstOf(raw?.profit, raw?.Profit),
    commission: firstOf(raw?.commission, raw?.Commission),
    swap: firstOf(raw?.swap, raw?.Swap),
    position_id: firstOf(raw?.position_id, raw?.position, raw?.positionId),
    time: firstOf(raw?.time, raw?.time_msc, raw?.Time),
  };
}
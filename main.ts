import { runBars } from './vendor/makefun-bars.ts';

// b222 sniper: equal-weight core sleeve + single dip sniper + tiny SPYX pacer.
// Cash reserve stays untouched; every lot is tracked by client_id so exits sell only their own qty.
const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const MIC = 1000000n;
const SLEEVE_TOTAL = 698n * MIC;
const SNIPER_SIZE = 182n * MIC;
const PACER_SIZE = 6n * MIC;
const RESERVE = 42n * MIC;
const SLEEVE_BAR = 40;
const SLEEVE_EXIT_BAR = 1338;
const DIP_BPS = 55n;
const HIGH_LOOKBACK = 120;
const TP_BPS = 109n;
const SL_BPS = 85n;
const SNIPER_MAX_HOLD = 198;
const SNIPER_COOLDOWN = 30;
const PACER_START = 120;
const PACER_FLIP_EVERY = 45;
const PACER_TARGET_TRADES = 26;
const BUY_SLIP = 60;
const SELL_SLIP = 120;

type Kind = 'sleeve' | 'sniper' | 'pacer';
type Pending = { kind: Kind; symbol: string; side: 'buy' | 'sell' };

const closes = new Map<string, bigint[]>();
const lotQty = new Map<string, bigint>();
const pending = new Map<string, Pending>();
let filledTrades = 0;
let counter = 0;
let sleeveDone = false;
let sleeveExited = false;
let sniperSymbol: string | null = null;
let sniperEntryBar = -1;
let sniperEntryClose = 0n;
let sniperCooldownUntil = 0;
let sniperPending = false;
let pacerHolding = false;
let pacerPending = false;
let pacerNextBar = PACER_START;

function lotKey(kind: Kind, symbol: string): string {
  return kind + ':' + symbol;
}
function getLot(kind: Kind, symbol: string): bigint {
  return lotQty.get(lotKey(kind, symbol)) ?? 0n;
}
function addLot(kind: Kind, symbol: string, delta: bigint): void {
  const next = getLot(kind, symbol) + delta;
  lotQty.set(lotKey(kind, symbol), next > 0n ? next : 0n);
}
function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        const p = pending.get(f.client_id);
        if (p?.kind === 'sniper') sniperPending = false;
        if (p?.kind === 'pacer') pacerPending = false;
        pending.delete(f.client_id);
        continue;
      }
      filledTrades += 1;
      const p = pending.get(f.client_id);
      if (p) {
        const qty = BigInt(f.qty);
        if (p.side === 'buy') addLot(p.kind, p.symbol, qty);
        else addLot(p.kind, p.symbol, -qty);
        if (p.kind === 'sniper') {
          sniperPending = false;
          if (p.side === 'sell') {
            sniperSymbol = null;
            sniperEntryBar = -1;
            sniperEntryClose = 0n;
            sniperCooldownUntil = bar + SNIPER_COOLDOWN;
          }
        }
        if (p.kind === 'pacer') {
          pacerPending = false;
          pacerHolding = p.side === 'buy' && getLot('pacer', 'SPYX') > 0n;
        }
        pending.delete(f.client_id);
      }
    }
    for (const b of batch.bars) {
      if (!SYMS.includes(b.symbol)) continue;
      const arr = closes.get(b.symbol) ?? [];
      arr.push(BigInt(b.c));
      if (arr.length > HIGH_LOOKBACK + 5) arr.splice(0, arr.length - (HIGH_LOOKBACK + 5));
      closes.set(b.symbol, arr);
    }
    if (bar < 0) return [];

    const orders: any[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = Math.min(16, state.hello.caps.max_orders_per_bar);
    let cashLeft = state.cash - RESERVE;

    const pushBuy = (kind: Kind, symbol: string, want: bigint): boolean => {
      if (orders.length >= maxOrders || orders.length >= 16) return false;
      let notional = minBig(want, state.weightRoom(symbol));
      notional = minBig(notional, cashLeft);
      if (notional < minNotional || notional < 1n * MIC) return false;
      counter += 1;
      const clientId = 'b222-' + bar + '-' + counter + '-' + symbol;
      pending.set(clientId, { kind, symbol, side: 'buy' });
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIP, client_id: clientId });
      cashLeft -= notional;
      return true;
    };
    const pushSellLot = (kind: Kind, symbol: string): boolean => {
      if (orders.length >= maxOrders) return false;
      const qty = getLot(kind, symbol);
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const sellQty = minBig(qty, held);
      if (sellQty <= 0n) return false;
      counter += 1;
      const clientId = 'b222-' + bar + '-' + counter + '-' + symbol;
      pending.set(clientId, { kind, symbol, side: 'sell' });
      orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SELL_SLIP, client_id: clientId });
      return true;
    };

    // Core sleeve: $698 split equally across the four symbols at bar 40, held to bar 1338.
    if (!sleeveDone && bar >= SLEEVE_BAR && bar < SLEEVE_EXIT_BAR) {
      const each = SLEEVE_TOTAL / 4n;
      let sent = 0;
      for (const s of SYMS) if (pushBuy('sleeve', s, each)) sent += 1;
      if (sent > 0) sleeveDone = true;
    }
    if (!sleeveExited && bar >= SLEEVE_EXIT_BAR) {
      let sent = 0;
      for (const s of SYMS) if (pushSellLot('sleeve', s)) sent += 1;
      if (sniperSymbol && !sniperPending && pushSellLot('sniper', sniperSymbol)) sniperPending = true;
      if (pacerHolding && !pacerPending && pushSellLot('pacer', 'SPYX')) pacerPending = true;
      if (sent > 0 || bar > SLEEVE_EXIT_BAR + 5) sleeveExited = true;
      return orders;
    }

    // Sniper exit: take-profit, stop-loss, or maximum hold.
    if (sniperSymbol && !sniperPending && getLot('sniper', sniperSymbol) > 0n) {
      const close = state.close(sniperSymbol);
      if (close !== null && sniperEntryClose > 0n) {
        const moveBps = ((close - sniperEntryClose) * 10000n) / sniperEntryClose;
        const aged = bar - sniperEntryBar >= SNIPER_MAX_HOLD;
        if (moveBps >= TP_BPS || moveBps <= -SL_BPS || aged) {
          if (pushSellLot('sniper', sniperSymbol)) sniperPending = true;
        }
      }
    }
    // Sniper entry: deepest dip of at least 55 bps below the 120-bar high, one position only.
    if (!sniperSymbol && !sniperPending && bar >= SLEEVE_BAR && bar >= sniperCooldownUntil && bar + 10 < SLEEVE_EXIT_BAR) {
      let bestSymbol: string | null = null;
      let bestDip = 0n;
      let bestClose = 0n;
      for (const s of SYMS) {
        const arr = closes.get(s) ?? [];
        if (arr.length < 20) continue;
        const window = arr.slice(-HIGH_LOOKBACK);
        let high = 0n;
        for (const c of window) if (c > high) high = c;
        const close = window[window.length - 1];
        if (high <= 0n || close === undefined) continue;
        const dip = ((high - close) * 10000n) / high;
        if (dip >= DIP_BPS && dip > bestDip) {
          bestDip = dip;
          bestSymbol = s;
          bestClose = close;
        }
      }
      if (bestSymbol && pushBuy('sniper', bestSymbol, SNIPER_SIZE)) {
        sniperSymbol = bestSymbol;
        sniperEntryBar = bar;
        sniperEntryClose = bestClose;
        sniperPending = true;
      }
    }

    // Pacer: $6 SPYX flip every 45 bars from bar 120 until 26 filled trades are banked.
    if (!pacerPending && bar >= pacerNextBar && bar + 5 < SLEEVE_EXIT_BAR) {
      if (pacerHolding) {
        if (pushSellLot('pacer', 'SPYX')) {
          pacerPending = true;
          pacerNextBar = bar + PACER_FLIP_EVERY;
        } else {
          pacerHolding = false;
          pacerNextBar = bar + 1;
        }
      } else if (filledTrades < PACER_TARGET_TRADES) {
        if (pushBuy('pacer', 'SPYX', PACER_SIZE)) {
          pacerPending = true;
          pacerNextBar = bar + PACER_FLIP_EVERY;
        } else {
          pacerNextBar = bar + 1;
        }
      }
    }
    return orders.slice(0, 16);
  },
});

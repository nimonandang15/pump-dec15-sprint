// Pump Dec15 Sprint: selective launch-momentum scalper for pump.fun replay (paper only).
// Buys only very young launches that already ran hard with broad buyer participation,
// then exits fast on a small take-profit, a stop, a dev sell, or a short time limit.
import { runBot, BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const MAX_AGE_SLOTS = 10;
const MIN_RUNUP_BPS = 16_000n;
const MIN_RECENT_BUYERS = 5;
const FLOW_WINDOW_SLOTS = 50;
const STAKE_LAMPORTS = 300_000_000n;
const MIN_BUY_LAMPORTS = 5_000_000n;
const MIN_REAL_LAMPORTS = 300_000_000n;
const MAX_REAL_LAMPORTS = 100_000_000_000n;
const MAX_DEV_BUY_LAMPORTS = 2_500_000_000n;
const TAKE_PROFIT_BPS = 500n;
const STOP_LOSS_BPS = 1_000n;
const MAX_HOLD_SLOTS = 10;
const CURVE_FEE_BPS = 125n;

interface CoinWatch {
  createdSlot: number;
  creator: Pubkey;
  startVirtualQuote: bigint;
  startVirtualToken: bigint;
  devBuyLamports: bigint;
  devSold: boolean;
  buyerTicks: { slot: number; user: Pubkey }[];
  bought: boolean;
  finished: boolean;
}

interface HoldingWatch {
  openedSlot: number;
  txPaidLamports: bigint;
  devSoldAtOpen: boolean;
}

const watched = new Map<Pubkey, CoinWatch>();
const holdings = new Map<Pubkey, HoldingWatch>();
const selling = new Set<Pubkey>();

function sellValueLamports(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
  if (tokens <= 0n || virtualToken <= 0n) return 0n;
  const gross = (tokens * virtualQuote) / (virtualToken + tokens);
  const fee = (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

function recentBuyerCount(coin: CoinWatch, slot: number): number {
  const cutoff = slot - FLOW_WINDOW_SLOTS;
  const buyers = new Set<Pubkey>();
  for (const tick of coin.buyerTicks) {
    if (tick.slot > cutoff && tick.user !== coin.creator) buyers.add(tick.user);
  }
  return buyers.size;
}

function hasPending(state: BotState, mint: Pubkey, side: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && pending.order.side === side) return true;
  }
  return false;
}

function readEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      watched.set(event.mint, {
        createdSlot: event.slot,
        creator: event.creator,
        startVirtualQuote: BigInt(event.virtual_quote_reserves),
        startVirtualToken: BigInt(event.virtual_token_reserves),
        devBuyLamports: 0n,
        devSold: false,
        buyerTicks: [],
        bought: false,
        finished: false,
      });
    } else if (event.event === 'TradeEvent') {
      const coin = watched.get(event.mint);
      if (coin === undefined) continue;
      if (event.is_buy) {
        coin.buyerTicks.push({ slot: event.slot, user: event.user });
        if (event.user === coin.creator && event.slot === coin.createdSlot) {
          coin.devBuyLamports += BigInt(event.sol_amount);
        }
      } else if (event.user === coin.creator) {
        coin.devSold = true;
      }
    } else {
      const coin = watched.get(event.mint);
      if (coin !== undefined) coin.finished = true;
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  readEvents(batch);
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  const txFee = state.txFeeLamports();
  const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
  for (const mark of batch.marks) {
    marks.set(mark.mint, {
      vq: BigInt(mark.virtual_quote_reserves),
      vt: BigInt(mark.virtual_token_reserves),
    });
  }
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) {
      holdings.delete(fill.mint);
      selling.delete(fill.mint);
      continue;
    }
    const holding = holdings.get(fill.mint);
    if (holding !== undefined && fill.status !== 'rejected') {
      holding.txPaidLamports += BigInt(fill.tx_fee_lamports);
    }
    if (fill.side === 'buy' && fill.status === 'filled' && holding === undefined) {
      holdings.set(fill.mint, {
        openedSlot: fill.slot,
        txPaidLamports: BigInt(fill.tx_fee_lamports),
        devSoldAtOpen: watched.get(fill.mint)?.devSold ?? false,
      });
    }
  }
  for (const mint of [...selling]) {
    if (!hasPending(state, mint, 'sell')) selling.delete(mint);
  }
  for (const mint of [...holdings.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
      holdings.delete(mint);
    }
  }
  for (const [mint, position] of state.positions) {
    if (orders.length >= orderCap) break;
    if (selling.has(mint)) continue;
    const coin = watched.get(mint);
    let holding = holdings.get(mint);
    if (holding === undefined) {
      holding = {
        openedSlot: state.slot,
        txPaidLamports: txFee,
        devSoldAtOpen: coin?.devSold ?? false,
      };
      holdings.set(mint, holding);
    }
    let mark = marks.get(mint);
    if (mark === undefined) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
    }
    const value = sellValueLamports(position.token_amount, mark.vq, mark.vt) - txFee;
    const basis = position.cost_lamports + holding.txPaidLamports;
    let exit = state.slot - holding.openedSlot >= MAX_HOLD_SLOTS;
    if (basis > 0n && value * BPS >= basis * (BPS + TAKE_PROFIT_BPS)) exit = true;
    if (basis > 0n && value * BPS <= basis * (BPS - STOP_LOSS_BPS)) exit = true;
    if (coin !== undefined && coin.devSold && !holding.devSoldAtOpen) exit = true;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
    selling.add(mint);
    if (coin !== undefined) coin.finished = true;
  }
  let freeCash = state.freeCashLamports() - txFee * BigInt(orders.length);
  let openCount = state.committedPositionCount();
  for (const [mint, coin] of watched) {
    if (orders.length >= orderCap) break;
    if (coin.finished || coin.bought) continue;
    const age = state.slot - coin.createdSlot;
    if (age > MAX_AGE_SLOTS) {
      coin.finished = true;
      continue;
    }
    if (openCount >= state.hello.caps.max_open_positions) continue;
    if (coin.devSold) {
      coin.finished = true;
      continue;
    }
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < MIN_REAL_LAMPORTS) continue;
    if (curve.real_quote_reserves > MAX_REAL_LAMPORTS) continue;
    if (coin.devBuyLamports > MAX_DEV_BUY_LAMPORTS) continue;
    const runupBps =
      (curve.virtual_quote_reserves * coin.startVirtualToken * BPS) /
      (curve.virtual_token_reserves * coin.startVirtualQuote);
    if (runupBps < MIN_RUNUP_BPS) continue;
    if (recentBuyerCount(coin, state.slot) < MIN_RECENT_BUYERS) continue;
    const capAmount = state.maxBuyLamports(mint);
    const amount = STAKE_LAMPORTS < capAmount ? STAKE_LAMPORTS : capAmount;
    if (amount < MIN_BUY_LAMPORTS) continue;
    if (freeCash < amount + txFee * 6n) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
    freeCash -= amount + txFee;
    coin.bought = true;
    openCount += 1;
  }
  return orders;
}

await runBot({ onBatch });

// Second-Wind Ignition — a deterministic pump.fun paper-trading bot.
//
// Protocol: agent-fun/replay/v2. The harness sends one `hello` line, then a
// `batch` line per slot (events, marks, fills, account); the bot answers
// each batch with one reply line holding its `orders` for that slot.
// Everything here is a pure function of that stream: no clock, no
// randomness, no environment, no network, so two runs over the same data
// produce byte-identical action logs.
//
// Idea: pump.fun coins that keep going usually show a *second* wave — an
// early burst, a brief stall that holds most of the gain, then renewed
// broad buying. Chasing the first vertical candle mostly buys the top and
// pays ~1.25% fees each way for the privilege. So this bot waits for the
// re-acceleration: strong net inflow over the last ~30 seconds from many
// distinct buyers, price already up on the window but not parabolic, and
// the coin old enough that the creator's first dump would have shown.
// Stakes start small and only grow (pyramid) while the position is winning
// and the tape still net-buys. Exits are mechanical: stop-loss, trailing
// stop off the best estimated close value, flow-flip, and a time stop.
// A pacing ladder relaxes the entry bar late in the window so the
// 20-distinct-coin round-trip guardrail is met even in a quiet tape, using
// minimum-size probe trades as the last resort.

const SOL = 1_000_000_000; // lamports per SOL (amounts here are plain numbers of lamports)
const MIN_ROUND_TRIP = 0.01 * SOL; // guardrail: buy at least this much per coin
const FEE_RATE = 0.0125; // protocol + creator fee, roughly, per side

// Entry signal window and thresholds (slots are ~0.4s).
const WINDOW = 75; // ~30s of tape
const MIN_NET_INFLOW = 7.0 * SOL;
const MIN_BUYERS = 15;
const MIN_BUY_TRADES = 18;
const MIN_PRICE_RISE = 0.15; // price up at least 15% across the window
const MAX_PRICE_RISE = 0.65; // but not already parabolic
const MIN_AGE = 800; // slots since creation (~5 min)
const MAX_AGE = 20000; // ~2.2h; older coins rarely re-ignite on the curve
const MIN_RESERVE = 6.0 * SOL; // real SOL reserve band
const MAX_RESERVE = 60 * SOL;
const MAX_BUYER_SHARE = 0.55; // one wallet must not dominate the inflow

// Sizing.
const FIRST_STAKE = 0.09 * SOL;
const ADD_STAKE = 0.11 * SOL;
const MAX_PER_COIN = 0.85 * SOL;
const MAX_EXPOSURE = 1.8 * SOL;
const MAX_POSITIONS = 4; // self-imposed, under the harness cap of 5
const PROBE_STAKE = 0.013 * SOL;

// Exits.
const STOP_LOSS = -0.06;
const TRAIL_ARM = 0.1; // trailing stop arms once up 10%
const TRAIL_GIVEBACK = 0.15; // exit 15% below the best close value
const TAKE_PROFIT = 0.7;
const TIME_STOP = 650; // ~4.5 min, waived while up 40%+
const ADD_COOLDOWN = 90; // slots between buys on one coin
const EXIT_COOLDOWN = 400; // slots before re-entering a coin we exited
const MAX_ENTRIES_PER_COIN = 1;

interface TapePrint {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
  price: number; // virtual quote / virtual token, lamports per token unit
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  vQuote: number;
  vToken: number;
  realQuote: number;
  lastTradeSlot: number;
  tape: TapePrint[];
}

interface Held {
  tokens: bigint;
  cost: number; // lamports spent on tokens still held, fees included
  firstSlot: number;
  peakValue: number; // best estimated close value, lamports
  lastBuySlot: number;
  probe: boolean;
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const boughtEnough = new Set<string>(); // filled buys >= MIN_ROUND_TRIP
const roundTripped = new Set<string>(); // boughtEnough and later sold
const entriesPerCoin = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const probeCoins = new Set<string>();
let orderSeq = 0;
let firstSlot: number | null = null;
let capital = 10 * SOL;
let cash = capital;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      creatorSold: false,
      complete: false,
      vQuote: 0,
      vToken: 0,
      realQuote: 0,
      lastTradeSlot: -1,
      tape: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(c: Coin): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

// Estimated SOL received for selling `tokens` into the curve now, net of
// the curve fee (constant-product: out = vQuote * t / (vToken + t)).
function closeValue(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vToken <= 0) return 0;
  return (c.vQuote * t) / (c.vToken + t) * (1 - FEE_RATE);
}

interface Flow {
  buySol: number;
  sellSol: number;
  net: number;
  buyTrades: number;
  buyers: number;
  topBuyerShare: number;
  rise: number; // price change across the window, as a fraction
}

function flowOver(c: Coin, slot: number, window: number): Flow {
  const from = slot - window;
  let buySol = 0;
  let sellSol = 0;
  let buyTrades = 0;
  const byBuyer = new Map<string, number>();
  let firstPrice = 0;
  for (const p of c.tape) {
    if (p.slot < from) continue;
    if (firstPrice === 0) firstPrice = p.price;
    if (p.isBuy) {
      buySol += p.sol;
      buyTrades++;
      byBuyer.set(p.user, (byBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sellSol += p.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  const now = priceOf(c);
  return {
    buySol,
    sellSol,
    net: buySol - sellSol,
    buyTrades,
    buyers: byBuyer.size,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    rise: firstPrice > 0 && now > 0 ? now / firstPrice - 1 : 0,
  };
}

function exposure(): number {
  let total = 0;
  for (const h of held.values()) total += h.cost;
  for (const p of pending.values()) if (p.side === "buy") total += FIRST_STAKE;
  return total;
}

function progressCount(): number {
  const s = new Set<string>(roundTripped);
  for (const mint of held.keys()) if (boughtEnough.has(mint)) s.add(mint);
  for (const p of pending.values()) if (p.side === "buy") s.add(p.mint);
  return s.size;
}

function equity(): number {
  let total = cash;
  for (const [mint, h] of held) {
    const c = coins.get(mint);
    if (c) total += closeValue(c, h.tokens);
  }
  return total;
}

function buyOrder(mint: string, lamports: number): Order {
  return {
    side: "buy",
    client_id: `b${++orderSeq}`,
    mint,
    quote_lamports: String(Math.floor(lamports)),
    max_slippage_bps: 600,
  };
}

function sellOrder(mint: string, tokens: bigint): Order {
  return {
    side: "sell",
    client_id: `s${++orderSeq}`,
    mint,
    token_amount: tokens.toString(),
    max_slippage_bps: 1000,
  };
}

// Clip a stake to the harness cap (1% of real reserve per reply; stay at
// 0.9% so reserve drift over the 2-slot latency cannot reject it) and to
// free cash. Returns 0 when the clipped stake would not clear the
// round-trip minimum.
function clipStake(c: Coin, want: number): number {
  const cap = c.realQuote * 0.009;
  const stake = Math.min(want, cap, cash * 0.5);
  return stake >= MIN_ROUND_TRIP * 1.15 ? stake : 0;
}

function decide(slot: number, tradedThisBatch: Set<string>): Order[] {
  const orders: Order[] = [];
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const progress = progressCount();
  const eq = equity();
  const pendingMints = new Set<string>();
  for (const p of pending.values()) pendingMints.add(p.mint);

  // ---- exits first: freeing a slot matters more than a new entry ----
  for (const [mint, h] of held) {
    if (pendingMints.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.complete) continue;
    const value = closeValue(c, h.tokens);
    if (value > h.peakValue) h.peakValue = value;
    const gain = h.cost > 0 ? value / h.cost - 1 : 0;
    const age = slot - h.firstSlot;
    let exit = false;
    if (h.probe) {
      exit = age >= 150 || gain >= 0.08 || gain <= -0.08;
    } else if (gain <= STOP_LOSS) {
      exit = true;
    } else if (gain >= TAKE_PROFIT) {
      exit = true;
    } else if (h.peakValue >= h.cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL_GIVEBACK)) {
      exit = true;
    } else if (age >= TIME_STOP && gain < 0.4) {
      exit = true;
    } else if (age >= 200 && gain < 0.1) {
      // Flow flip: heavy net selling over the last ~12s while not winning.
      const f = flowOver(c, slot, 30);
      if (f.net < -1.2 * SOL && f.sellSol > 1.5 * SOL) exit = true;
    }
    if (exit) {
      orders.push(sellOrder(mint, h.tokens));
      pending.set(orders[orders.length - 1].client_id, { mint, side: "sell", slot });
      pendingMints.add(mint);
      lastExitSlot.set(mint, slot);
    }
  }

  // ---- pyramid into positions that are working ----
  for (const [mint, h] of held) {
    if (orders.length >= 8 || pendingMints.has(mint) || h.probe) continue;
    if (slot - h.lastBuySlot < ADD_COOLDOWN || h.cost >= MAX_PER_COIN) continue;
    if (exposure() >= MAX_EXPOSURE || eq < capital * 0.92) continue;
    const c = coins.get(mint);
    if (!c || c.complete || !tradedThisBatch.has(mint)) continue;
    const value = closeValue(c, h.tokens);
    const gain = h.cost > 0 ? value / h.cost - 1 : 0;
    if (gain < 0.2) continue;
    const f = flowOver(c, slot, 45);
    if (f.net < 0.8 * SOL || f.buyers < 4) continue;
    const stake = clipStake(c, Math.min(ADD_STAKE, MAX_PER_COIN - h.cost));
    if (stake <= 0) continue;
    orders.push(buyOrder(mint, stake));
    pending.set(orders[orders.length - 1].client_id, { mint, side: "buy", slot });
    pendingMints.add(mint);
    h.lastBuySlot = slot;
  }

  // ---- new entries ----
  const openCount = held.size + [...pending.values()].filter((p) => p.side === "buy" && !held.has(p.mint)).length;
  if (openCount >= MAX_POSITIONS || exposure() >= MAX_EXPOSURE) return orders;

  // Pacing ladder: the later it gets with the 20-coin guardrail unmet,
  // the lower the bar. Probes are the final fallback.
  let minNet = MIN_NET_INFLOW;
  let minBuyers = MIN_BUYERS;
  let minRise = MIN_PRICE_RISE;
  let probeMode = false;
  if (elapsed > 42000 && progress < 20) {
    probeMode = true;
  } else if (elapsed > 32000 && progress < 14) {
    minNet = 0.5 * SOL;
    minBuyers = 3;
    minRise = 0.02;
  } else if (elapsed > 20000 && progress < 8) {
    minNet = 1.2 * SOL;
    minBuyers = 5;
    minRise = 0.04;
  }
  // Capital preservation: deep in a hole, only guardrail probes go on.
  if (eq < capital * 0.88 && progress >= 20) return orders;
  if (eq < capital * 0.88) probeMode = true;

  let best: { c: Coin; score: number; probe: boolean } | null = null;
  for (const mint of tradedThisBatch) {
    if (held.has(mint) || pendingMints.has(mint)) continue;
    if ((entriesPerCoin.get(mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
    if (slot - (lastExitSlot.get(mint) ?? -100000) < EXIT_COOLDOWN) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.creatorSold) continue;
    if (c.realQuote < MIN_RESERVE || c.realQuote > MAX_RESERVE) continue;
    const age = c.createdSlot === null ? MIN_AGE : slot - c.createdSlot;
    if (age < MIN_AGE || age > MAX_AGE) continue;
    const f = flowOver(c, slot, WINDOW);
    if (probeMode && !roundTripped.has(mint)) {
      // Minimum-size round trip on any coin with a live, non-collapsing tape.
      if (f.buyTrades >= 2 && f.net > -0.25 * SOL && f.rise > -0.15) {
        const score = f.net + f.buyers * 0.1 * SOL;
        if (!best || score > best.score) best = { c, score, probe: true };
      }
      continue;
    }
    if (f.net < minNet || f.buyers < minBuyers || f.buyTrades < MIN_BUY_TRADES) continue;
    if (f.rise < minRise || f.rise > MAX_PRICE_RISE) continue;
    if (f.topBuyerShare > MAX_BUYER_SHARE) continue;
    if (f.sellSol > f.buySol * 0.45) continue;
    // Second-wave check: the newer half of the window must still be buying
    // at least half as hard as the older half (not a dying spike).
    const recent = flowOver(c, slot, Math.floor(WINDOW / 2));
    if (recent.net < f.net * 0.25) continue;
    const score = f.net * (1 + Math.min(f.buyers, 20) / 20) * (1 + Math.min(f.rise, 0.6));
    if (!best || score > best.score) best = { c, score, probe: false };
  }

  if (best) {
    const stake = clipStake(best.c, best.probe ? PROBE_STAKE : FIRST_STAKE);
    if (stake > 0) {
      orders.push(buyOrder(best.c.mint, stake));
      pending.set(orders[orders.length - 1].client_id, { mint: best.c.mint, side: "buy", slot });
      entriesPerCoin.set(best.c.mint, (entriesPerCoin.get(best.c.mint) ?? 0) + 1);
      if (best.probe) probeCoins.add(best.c.mint);
    }
  }
  return orders.slice(0, 16);
}

function applyBatch(msg: any): Order[] {
  const slot: number = msg.slot;
  if (firstSlot === null) firstSlot = slot;
  cash = Number(BigInt(msg.account.cash_lamports));

  for (const f of msg.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status !== "filled") continue;
    if (f.side === "buy" && Number(BigInt(f.quote_lamports)) >= MIN_ROUND_TRIP) {
      boughtEnough.add(f.mint);
    }
    if (f.side === "sell" && boughtEnough.has(f.mint)) {
      roundTripped.add(f.mint);
    }
  }

  for (const m of msg.marks ?? []) {
    const c = coinFor(m.mint);
    c.vQuote = Number(BigInt(m.virtual_quote_reserves));
    c.vToken = Number(BigInt(m.virtual_token_reserves));
    c.realQuote = Number(BigInt(m.real_quote_reserves));
  }

  const traded = new Set<string>();
  for (const e of msg.events ?? []) {
    if (e.event === "CreateEvent") {
      const c = coinFor(e.mint);
      c.createdSlot = e.slot;
      c.creator = e.creator;
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.realQuote = 0;
    } else if (e.event === "TradeEvent") {
      const c = coinFor(e.mint);
      c.vQuote = Number(BigInt(e.virtual_quote_reserves));
      c.vToken = Number(BigInt(e.virtual_token_reserves));
      c.realQuote = Number(BigInt(e.real_quote_reserves));
      c.lastTradeSlot = e.slot;
      if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
      c.tape.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount || e.sol_amount)),
        isBuy: e.is_buy,
        user: e.user,
        price: priceOf(c),
      });
      // Keep only the recent tape; older prints cannot affect any window.
      while (c.tape.length > 0 && c.tape[0].slot < slot - 400) c.tape.shift();
      traded.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      coinFor(e.mint).complete = true;
    }
  }

  // Sync held positions from the account snapshot.
  const seen = new Set<string>();
  for (const p of msg.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const cost = Number(BigInt(p.cost_lamports));
    const h = held.get(p.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = cost;
    } else {
      held.set(p.mint, {
        tokens,
        cost,
        firstSlot: slot,
        peakValue: cost,
        lastBuySlot: slot,
        probe: probeCoins.has(p.mint),
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint)) {
      held.delete(mint);
      probeCoins.delete(mint);
    }
  }

  // Occasional housekeeping so the coin map cannot grow without bound.
  if (slot % 5000 === 0) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && slot - c.lastTradeSlot > 20000) coins.delete(mint);
    }
  }

  return decide(slot, traded);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        capital = Number(BigInt(msg.capital.lamports));
        cash = capital;
      } else if (msg.type === "batch") {
        const orders = applyBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

main();

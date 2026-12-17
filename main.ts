// Tidebreaker: deep-curve dip-pyramid bot for the pump.fun 6h paper replay.
//
// Most pump.fun coins bleed and round-trip fees are ~2.5%, so chasing momentum
// is a fee donation. The edge that survives is narrower: deep curves (real
// SOL reserve >= 30, so the 1%-of-reserve order cap still allows real size)
// with heavy two-sided flow that have just dipped a few percent. Those mean-
// revert often enough that a fast +4% harvest, repeated, compounds -- if
// losers are averaged into only while flow stays two-sided (dip-pyramiding
// into proven flow, capped at 30% of equity per coin), cut at -18% mark, and
// never allowed to breach a hard cash floor kept inside the bot. A pace guard
// loosens entry late in the window only if the distinct-mint guardrail
// (20 round trips) is at risk, with smaller probes.
import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const CASH_FLOOR = 0.45 * SOL; // hard floor: no buy may push free cash below this
const PROBE_SOL = 0.85; // probe target at 10 SOL equity, scales with equity
const MAX_TARGET_FRAC = 0.3; // dip-pyramid cap per coin, fraction of equity
const STOP_RATIO = 0.82; // mark-to-cost stop
const HARVEST_RATIO = 1.04; // fast full harvest: bank the reversion, recycle the slot
const FLAT_TIMEOUT_SLOTS = 20000; // exit a long-flat loser
const FLAT_RATIO = 0.9;
const MAX_HOLD_SLOTS = 30000;
const ADD_DIP_RATIO = 0.95; // add only on a dip below cost
const ADD_EVERY_SLOTS = 60;
const COOLDOWN_SLOTS = 3000; // no re-entry churn on the same mint
const MIN_REAL_SOL = 30;
const MIN_VOL_50 = 4;
const MIN_USERS_50 = 8;

interface TradeTick { slot: number; price: number; amt: number; buy: boolean; user: string }
interface MintTrack {
  ticks: TradeTick[];
  realSol: number;
  lastSlot: number;
  cooldownUntil: number;
}
interface PosMeta {
  firstSlot: number;
  lastAddSlot: number;
  adds: number;
}

const tracks = new Map<string, MintTrack>();
const metas = new Map<string, PosMeta>();
const boughtMints = new Set<string>();
let firstSlot = -1;

function trackOf(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (!t) { t = { ticks: [], realSol: 0, lastSlot: -1, cooldownUntil: 0 }; tracks.set(mint, t); }
  return t;
}

function windowStats(t: MintTrack, slot: number, span: number) {
  const ticks = t.ticks;
  let i = ticks.length - 1;
  let buyVol = 0, sellVol = 0, n = 0;
  const users = new Set<string>();
  let firstPrice = 0;
  while (i >= 0 && ticks[i].slot >= slot - span) {
    const x = ticks[i];
    if (x.buy) { buyVol += x.amt; users.add(x.user); } else sellVol += x.amt;
    firstPrice = x.price;
    n++; i--;
  }
  const lastPrice = ticks.length ? ticks[ticks.length - 1].price : 0;
  const vol = buyVol + sellVol;
  return {
    n, users: users.size, vol,
    flow: vol > 0 ? buyVol / vol : 0,
    ret: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
  };
}

// Approximate SOL proceeds of selling the whole position into the curve now.
function markSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const tk = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const out = vq - (vq * vt) / (vt + tk);
  return (out * 0.987) / SOL;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) eq += markSol(state, mint, h.token_amount);
  return eq;
}

function pendingMints(state: BotState, side: string): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) s.add(p.order.mint);
  return s;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const tradedNow = new Set<string>();

    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const vt = Number(e.virtual_token_reserves);
      const vq = Number(e.virtual_quote_reserves);
      if (vt <= 0 || vq <= 0) continue;
      const real = Number(e.real_quote_reserves) / SOL;
      if (real < 2 && !state.positions.has(e.mint)) continue;
      const t = trackOf(e.mint);
      t.realSol = real;
      t.lastSlot = slot;
      t.ticks.push({
        slot, price: vq / vt,
        amt: Number(e.quote_amount) / SOL,
        buy: e.is_buy, user: e.user,
      });
      while (t.ticks.length && t.ticks[0].slot < slot - 1500) t.ticks.shift();
      tradedNow.add(e.mint);
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        boughtMints.add(f.mint);
        if (!metas.has(f.mint)) metas.set(f.mint, { firstSlot: slot, lastAddSlot: slot, adds: 0 });
      }
      if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
        metas.delete(f.mint);
        const t = tracks.get(f.mint);
        if (t) t.cooldownUntil = slot + COOLDOWN_SLOTS;
      }
    }
    if (tracks.size > 4000) {
      for (const [mint, t] of tracks) {
        if (t.lastSlot < slot - 3000 && !state.positions.has(mint)) tracks.delete(mint);
      }
    }

    const eq = equitySol(state);
    const freeCash = Number(state.freeCashLamports());
    const sellPending = pendingMints(state, 'sell');
    const buyPending = pendingMints(state, 'buy');
    let spendable = freeCash - CASH_FLOOR;
    const probeTarget = Math.min(PROBE_SOL * Math.max(eq, 1) / 10, 1.7);

    // ---- exits and dip-pyramids on held positions ----
    for (const [mint, h] of state.positions) {
      const cost = Number(h.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const ratio = markSol(state, mint, h.token_amount) / cost;
      let meta = metas.get(mint);
      if (!meta) { meta = { firstSlot: slot, lastAddSlot: slot, adds: 0 }; metas.set(mint, meta); }
      const age = slot - meta.firstSlot;
      const t = tracks.get(mint);
      const quiet = t ? slot - t.lastSlot : 9999;

      if (!sellPending.has(mint)) {
        const harvestHit = ratio >= HARVEST_RATIO;
        const stopHit = ratio <= STOP_RATIO;
        const flatHit = age >= FLAT_TIMEOUT_SLOTS && ratio < FLAT_RATIO;
        const staleHit = quiet >= 500 && ratio < 1.1;
        const oldHit = age >= MAX_HOLD_SLOTS;
        if (harvestHit || stopHit || flatHit || staleHit || oldHit) {
          orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 2000 });
          continue;
        }
      }

      // Finish building the probe, or pyramid into a dip while flow holds up.
      const buildingProbe = cost < probeTarget && age <= 60 && ratio >= 0.985;
      const dipAdd = ratio <= ADD_DIP_RATIO && cost < eq * MAX_TARGET_FRAC;
      if ((buildingProbe || dipAdd) && !buyPending.has(mint) && !sellPending.has(mint)
          && slot - meta.lastAddSlot >= ADD_EVERY_SLOTS && spendable > 0.05 * SOL) {
        if (dipAdd && !buildingProbe) {
          const stats = t ? windowStats(t, slot, 60) : null;
          if (stats && stats.flow < 0.42) continue;
        }
        const target = dipAdd && !buildingProbe ? eq * MAX_TARGET_FRAC : probeTarget;
        const cap = Number(state.maxBuyLamports(mint));
        const want = Math.min((target - cost) * SOL, cap, spendable);
        if (want >= 0.03 * SOL) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: 900 });
          spendable -= want;
          meta.lastAddSlot = slot;
          meta.adds++;
        }
      }
    }

    // ---- new probes ----
    const committed = state.committedPositionCount();
    const elapsed = slot - firstSlot;
    // Pace guard for the 20-mint round-trip guardrail in a 6h final window.
    const needMints = elapsed > 10000 && boughtMints.size < Math.min(26, elapsed / 3800);
    if (committed < 5 && spendable > 0.1 * SOL && eq > 1.5) {
      interface Cand { mint: string; score: number }
      const cands: Cand[] = [];
      for (const mint of tradedNow) {
        if (state.positions.has(mint) || buyPending.has(mint)) continue;
        const t = tracks.get(mint);
        if (!t || slot < t.cooldownUntil) continue;
        if (t.realSol < (needMints ? 16 : MIN_REAL_SOL)) continue;
        const s = windowStats(t, slot, 50);
        if (s.n < 8 || s.users < (needMints ? 4 : MIN_USERS_50)
            || s.vol < (needMints ? 1.5 : MIN_VOL_50)) continue;
        const dip = s.ret >= -0.15 && s.ret <= -0.02 && s.flow >= 0.42 && s.flow <= 0.74;
        if (!dip) continue;
        const score = Math.min(t.realSol, 70) / 70 + s.users / 25
          + Math.min(s.vol, 8) / 8 - Math.abs(s.flow - 0.58);
        cands.push({ mint, score });
      }
      cands.sort((a, b) => b.score - a.score);
      let opened = 0;
      for (const c of cands) {
        if (opened >= 3 || committed + opened >= 5) break;
        const cap = Number(state.maxBuyLamports(c.mint));
        const want = Math.min(probeTarget * (needMints ? 0.4 : 1) * SOL, cap, spendable);
        if (want < 0.05 * SOL) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(want)), max_slippage_bps: 700 });
        spendable -= want;
        opened++;
      }
    }

    return orders.slice(0, 16);
  },
});

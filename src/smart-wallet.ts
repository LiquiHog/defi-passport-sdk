/**
 * Smart Wallet: chart-box orders on a stable-line v2 passport. NEW IN 0.11.0.
 *
 * A Smart Wallet IS a DeFi Passport: the same contract, registry and keeper. This module turns a box drawn on a price
 * chart into a passport rule and builds the groups a site signs. It mirrors the contracts team's reference,
 * `trading-strategies/deploy/smartwallet.py`, field for field (test/smart-wallet.test.ts checks it against fixtures
 * that reference produced).
 *
 *   createSmartWallet   prompt 1: the v2 creation, two draws in one approval (see `v2.createVariantsV2`)
 *   setupGroups         prompt 2: link, then fund + first box (two groups, one signing request)
 *   placeBoxGroup       every later box: one approval
 *   cancelBoxGroup      close a box's strategy and send what it frees back to the owner
 *   topupGasGroup       refill the wallet's one shared gas reserve (offer it below GAS_LOW)
 *   gridLevels, gridBox a drawn grid (both sides, even % steps, 2–12 cells) as cells; one grid strategy per pair
 *   placeGridGroups     place it: one or more self-funded groups in ONE signing request (setupGridGroups: + link)
 *   readGrid            its cells as the chain holds them now
 *   cancelGridGroup     cancel all, sweeping the free spread; gridProfit / collectGridProfit: show and take it
 *   acceptsGrid         every build but restricted 1.0.0 / 1.0.1
 *   extendLevels, extendGrid, removeGridCells   resize a placed grid by an edge (up to 20 cells); cellLevels: a cell's prices
 *   tidyGroup           once nothing is open: hand back the storage a close cannot free
 *
 * PRICES ARE QUOTE PER ONE BASE, in display units (USDC per FINITE), what the chart's y-axis shows. A green box buys
 * BASE with QUOTE; a red box sells BASE for QUOTE.
 *
 * ROUNDING NEVER LOOSENS THE OWNER'S PRICE. Every "least you receive" is rounded UP and every "most you receive" DOWN,
 * so the encoded order is at least as strict as the box the owner drew.
 *
 * Differences from the Python reference, all deliberate:
 *   - every app call carries the SDK's ARC-2 method label, and deposits carry `deposit` notes (the reference sends none
 *     except the `open_strategy` name note, which is byte-identical here);
 *   - read budget is padded per transaction (`pages.padBoxes`), the way every SDK builder does, not by `ensure_grown`;
 *   - the gas-reserve boxes `add_rule` reads on 2.x (C3) ride on a `strategy.refundReserveRefs` ping, as on the
 *     passport site, and name the elected gas token's box when the passport has one;
 *   - `close_strategy` carries the SDK's fee (2,000 plus its pings), the reference 1,000;
 *   - creation submits two draws per round (`v2.createVariantsV2`), the reference one.
 */
import {
  assignGroupID,
  encodeAddress,
  getApplicationAddress,
  makeAssetTransferTxnWithSuggestedParamsFromObject,
  type Algodv2,
  type Transaction,
} from 'algosdk';
import { PASSPORT } from './abi.js';
import { BOX, RuleType, UNLIMITED_REFUND_BUDGET } from './constants.js';
import { depositAlgo } from './deposit.js';
import { gridTail, limitTail, readU64, schedTail } from './encode.js';
import { linkGroup } from './create.js';
import { PolicyDest, setRouterAuto } from './keeper-policy.js';
import { lock, optIn, optOut, unlock, withdraw } from './manage.js';
import { arc2, parseNote } from './note.js';
import { addRule, closeStrategyGroup, openStrategy, refundReserveRefs, removeRule, setProfit, strategyName } from './strategy.js';
import { createVariantsV2, type CreateV2Args } from './v2.js';
import * as read from './read.js';
import type { Group, Num, PassportCtx } from './types.js';

// ── costs (µALGO) ────────────────────────────────────────────────────────

/** The keeper's gas refund per fill, with a margin: 24,000 measured for a limit fill and 22,000 per DCA buy on
 *  ALGO↔USDC (2026-12-08). Longer routes cost more. */
export const GAS_PER_FILL = 25_000n;
/**
 * ONE SHARED GAS RESERVE per wallet (`p`+0), as passports use it (Manny, 2026-12-10): no per-box gas. Placing a box
 * tops the reserve up to this target only when it is below it; every strategy on the passport draws on it. 10 fills'
 * worth, so an occasional long multi-hop fill is covered too. A site may pass another target. It comes back only when
 * the wallet is idle.
 */
export const GAS_RESERVE = 10n * GAS_PER_FILL;
/** Below this, show "gas reserve low: top up" (`topupGasGroup`). */
export const GAS_LOW = 3n * GAS_PER_FILL;
/** The contract refuses a DCA spacing under 60 s. */
export const MIN_INTERVAL = 60;
export const DCA_DEFAULT_BUYS = 12;
/** Partial fills: `min_fill = amount / 4`. */
export const LIMIT_SLICES = 4;
/** Profit routing: 100% of every fill to the owner. */
const RATE_ALL = 10_000n;
/** The only router the keeper fills on (since 2026-11-14). */
export const ROUTER_V3 = 3687031461n;

const TXT = new TextEncoder();
const KP_HEX = read.hex(TXT.encode('kp'));
const ACCOUNT_MIN = 100_000n;
const OPTIN_MBR = 100_000n;
/** What creating the wallet locks in the creator's account until it is destroyed (1.884 ALGO). */
export const CREATOR_MBR = 100_000n * 8n + 28_500n * 24n + 50_000n * 8n;
/** `e`+owner and `a`+app_id on the registry, refunded by `remove_entry`. */
export const REGISTRY_BOXES = 2n * 18_900n;

export const boxMbr = (nameLen: number, valueLen: number): bigint => 2_500n + 400n * BigInt(nameLen + valueLen);
const MBR_HEADER = boxMbr(9, 64);
const MBR_CM = boxMbr(10, 8);
const MBR_POS = boxMbr(9, 104);
const MBR_PROFIT = boxMbr(10, 40);
/** The sp+sid box exists only where profit routing does (not on 1.0.0–1.1.0): what placing a box or grid adds. */
const mbrProfit = (st: WalletState): bigint => (st.profitRouting === false ? 0n : MBR_PROFIT);
/** What closing `sid` frees for its sp box: only if the box exists. Unknown counts as none (the safe side). */
const mbrProfitOf = (st: WalletState, sid: bigint): bigint => (st.profitSids?.has(sid) ? MBR_PROFIT : 0n);
const mbrRule = (tailLen: number): bigint => boxMbr(18, 32 + tailLen);

// ── exact prices ─────────────────────────────────────────────────────────

/** An exact positive rational, so base-unit maths never meets binary floating point. */
export interface Ratio { num: bigint; den: bigint }

const pow10 = (n: number): bigint => 10n ** BigInt(n);
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** A decimal string or number as digits × 10^exponent. */
function decimal(x: string | number): { digits: bigint; exp: number } {
  const s = String(x).trim();
  const m = /^\+?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m || (!m[1] && !m[2])) throw new RangeError(`not a decimal price: ${s}`);
  const frac = m[2] ?? '';
  return { digits: BigInt((m[1] ?? '') + frac || '0'), exp: Number(m[3] ?? 0) - frac.length };
}

/**
 * Round to `sig` significant figures, half up (the chart's tick). Takes a decimal string or a number (a number is read
 * through its shortest decimal form, as Python's `str` does); returns the exact value.
 */
export function snapPrice(price: string | number, sig = 4): Ratio {
  const { digits, exp } = decimal(price);
  if (digits <= 0n) throw new RangeError('price must be positive');
  const adjusted = digits.toString().length - 1 + exp;
  const q = adjusted - sig + 1;
  let n: bigint, e: number;
  if (exp >= q) { n = digits; e = exp; } else { const k = pow10(q - exp); n = (digits + k / 2n) / k; e = q; }
  return e >= 0 ? { num: n * pow10(e), den: 1n } : { num: n, den: pow10(-e) };
}

/** Round a timestamp to the nearest candle boundary. */
export const snapTime = (ts: number, candleSeconds: number): number =>
  Math.floor((ts + Math.floor(candleSeconds / 2)) / candleSeconds) * candleSeconds;

/** A price as a decimal string (for labels), up to `places` decimals. */
export function ratioText(r: Ratio, places = 12): string {
  const whole = r.num / r.den;
  let rest = r.num % r.den, out = '';
  for (let i = 0; i < places && rest; i++) { rest *= 10n; out += (rest / r.den).toString(); rest %= r.den; }
  return out ? `${whole}.${out.replace(/0+$/, '')}` : whole.toString();
}

// ── names and the Smart Wallet marker ────────────────────────────────────

/** The `open_strategy` note field a chart filters on. Filter on this, never on the name. */
export const SRC_SW = 'sw';
const NAME_PREFIX = 'Smart Wallet';
const NAME_SEP = ' · ';

export type Side = 'buy' | 'sell';
export type Kind = 'limit' | 'dca' | 'grid' | 'rebalancer';

/** A chart pair BASE/QUOTE. `quote` is 0 for ALGO. Symbols are for the strategy name; blank shows the id. */
export interface Pair {
  base: Num;
  baseDecimals: number;
  quote: Num;
  quoteDecimals: number;
  baseSymbol?: string | undefined;
  quoteSymbol?: string | undefined;
}

const sym = (asset: Num, s?: string): string => s || (BigInt(asset) === 0n ? 'ALGO' : `ASA ${asset}`);
/** "USDC/ALGO", the chart's pair. */
export const pairLabel = (p: Pair): string => `${sym(p.base, p.baseSymbol)}/${sym(p.quote, p.quoteSymbol)}`;

/**
 * The display name of a Smart Wallet strategy, from what never changes for its life (no prices, amounts or dates):
 *
 *   limit       Smart Wallet · Limit buy USDC/ALGO     one strategy per box
 *   dca         Smart Wallet · DCA sell USDC/ALGO      one strategy per box
 *   grid        Smart Wallet · Grid USDC/ALGO          one per pair (later)
 *   rebalancer  Smart Wallet · Rebalancer ALGO         one per pricing asset (later)
 */
export function swName(kind: Kind, o: { pair?: Pair; side?: Side; pricing?: string } = {}): string {
  let body: string;
  if (kind === 'limit' || kind === 'dca') {
    if ((o.side !== 'buy' && o.side !== 'sell') || !o.pair) throw new RangeError('limit/DCA names need a side and a pair');
    body = `${kind === 'limit' ? 'Limit' : 'DCA'} ${o.side} ${pairLabel(o.pair)}`;
  } else if (kind === 'grid') {
    if (!o.pair) throw new RangeError('a grid name needs a pair');
    body = `Grid ${pairLabel(o.pair)}`;
  } else if (kind === 'rebalancer') {
    if (!o.pricing) throw new RangeError('a rebalancer name needs its pricing asset');
    body = `Rebalancer ${o.pricing}`;
  } else throw new RangeError(`unknown Smart Wallet kind ${String(kind)}`);
  return strategyName(`${NAME_PREFIX}${NAME_SEP}${body}`);
}

/** The `open_strategy` note: `defi-passport:j{"t":"open_strategy","v":1,"n":…,"src":"sw"}`. */
export const swNote = (name: string): Uint8Array => arc2('open_strategy', { n: strategyName(name), src: SRC_SW });

/**
 * The name of a Smart Wallet strategy from its `open_strategy` note, or undefined. Undefined unless the note is ours,
 * marked `src: "sw"`, AND sent by the owner: anyone can send a transaction to a passport.
 */
export function parseSwNote(note: Uint8Array | null | undefined, sender: string, owner: string): string | undefined {
  if (!note || sender !== owner) return undefined;
  const f = parseNote(note);
  return f && f.t === 'open_strategy' && f.src === SRC_SW && typeof f.n === 'string' ? f.n : undefined;
}

// ── boxes ────────────────────────────────────────────────────────────────

/** Exact output, in base units of the asset received, for `spend` base units of the asset paid at `price`. */
export function outFor(pair: Pair, side: Side, spend: bigint, price: Ratio): Ratio {
  if (side === 'buy') return { num: spend * pow10(pair.baseDecimals) * price.den, den: pow10(pair.quoteDecimals) * price.num };
  if (side === 'sell') return { num: spend * pow10(pair.quoteDecimals) * price.num, den: pow10(pair.baseDecimals) * price.den };
  throw new RangeError("side is 'buy' or 'sell'");
}

/** (assetIn, assetOut): a buy pays quote for base, a sell base for quote. */
export const legs = (pair: Pair, side: Side): [bigint, bigint] =>
  side === 'buy' ? [BigInt(pair.quote), BigInt(pair.base)] : [BigInt(pair.base), BigInt(pair.quote)];

/** One chart box, encoded. `committed` of `assetIn` is what the rule holds. */
export interface BoxOrder {
  stype: RuleType.Limit | RuleType.Schedule;
  side: Side;
  assetIn: bigint;
  assetOut: bigint;
  committed: bigint;
  tail: Uint8Array;
  /** Expected keeper fills (for the W7 tiny-order warning: `boxGas` against the order). */
  fills: number;
  label: string;
  /** The chart's right edge (an estimate for DCA). */
  endsAt: number;
  /** The strategy's display name (`open_strategy` note). */
  name: string;
}

/** Expected gas USE over the box's life (the W7 warning compares it with the order). Not what the box locks: gas is one shared reserve. */
export const boxGas = (o: Pick<BoxOrder, 'fills'>): bigint => BigInt(o.fills) * GAS_PER_FILL;
const g = (r: Ratio): string => ratioText(r, 12);

/**
 * A limit box: buy (green) at the TOP edge or better, sell (red) at the BOTTOM edge or better, until `expiresTs` (the
 * right edge). The far edge is not encoded (Phase 2). `amount` is in base units of the asset paid. `target_out` is
 * the least the whole order may receive, net of the keeper fee, so it is rounded up.
 */
export function limitBox(
  pair: Pair, side: Side, amount: Num, price: string | number, expiresTs: number, now: number,
  o: { partial?: boolean; slices?: number } = {},
): BoxOrder {
  const partial = o.partial ?? true, slices = o.slices ?? LIMIT_SLICES, amt = BigInt(amount);
  if (expiresTs <= now) throw new RangeError('the right edge must be in the future');
  if (amt <= 0n) throw new RangeError('amount must be positive');
  const p = snapPrice(price);
  const out = outFor(pair, side, amt, p), targetOut = ceilDiv(out.num, out.den);
  if (targetOut <= 0n) throw new RangeError('price rounds to zero output; the amount is too small');
  const minFill = partial ? (amt / BigInt(slices) > 1n ? amt / BigInt(slices) : 1n) : 0n;
  const [assetIn, assetOut] = legs(pair, side);
  return {
    stype: RuleType.Limit, side, assetIn, assetOut, committed: amt,
    tail: limitTail({ amountIn: amt, targetOut, partial, minFill, expiresTs }),
    fills: partial ? slices : 1, label: `limit ${side} @ ${g(p)}`, endsAt: expiresTs,
    name: swName('limit', { pair, side }),
  };
}

/**
 * A DCA box: `buys` buys spaced evenly from now to the right edge, each inside the price band. It ends after `buys`
 * buys, not on a date: a buy the band skips moves the end later.
 *
 *   near edge (buy: top / sell: bottom)  `static_floor`, the least output per buy, mandatory, rounded UP
 *   far edge  (buy: bottom / sell: top)  `max_received`, the most output per buy, optional, rounded DOWN
 */
export function dcaBox(
  pair: Pair, side: Side, total: Num, nearPrice: string | number, endTs: number, now: number,
  o: { buys?: number; farPrice?: string | number | undefined } = {},
): BoxOrder {
  const buys = o.buys ?? DCA_DEFAULT_BUYS;
  if (buys < 1) throw new RangeError('at least one buy');
  const span = endTs - now;
  if (Math.floor(span / buys) < MIN_INTERVAL) throw new RangeError(`box too short: ${buys} buys need ${buys * MIN_INTERVAL} s`);
  const interval = Math.max(MIN_INTERVAL, Math.floor(Math.floor(span / buys) / 60) * 60);
  const batch = BigInt(total) / BigInt(buys);
  if (batch <= 0n) throw new RangeError('total too small for that many buys');
  const near = snapPrice(nearPrice);
  const fo = outFor(pair, side, batch, near), floor = ceilDiv(fo.num, fo.den);
  if (floor <= 0n) throw new RangeError('price rounds to zero output per buy');
  let maxReceived = 0n;
  if (o.farPrice !== undefined) {
    const far = snapPrice(o.farPrice);
    const cmp = far.num * near.den - near.num * far.den; // sign of far − near
    if ((side === 'buy' && cmp >= 0n) || (side === 'sell' && cmp <= 0n)) throw new RangeError('the far edge must be beyond the near edge');
    const mo = outFor(pair, side, batch, far);
    maxReceived = mo.num / mo.den;
    if (maxReceived < floor) throw new RangeError('band narrower than one base unit per buy');
  }
  const [assetIn, assetOut] = legs(pair, side);
  return {
    stype: RuleType.Schedule, side, assetIn, assetOut, committed: batch * BigInt(buys),
    tail: schedTail({ batch, staticFloor: floor, interval, maxReceived }),
    fills: buys, label: `DCA ${side} ${buys} x every ${interval / 60} min`, endsAt: now + interval * buys,
    name: swName('dca', { pair, side }),
  };
}

// ── wallet state ─────────────────────────────────────────────────────────

/**
 * Just enough of a wallet to price the next group. Read it with `walletState`, or start from `freshWallet` for the
 * setup flow, where the wallet does not exist yet. Builders UPDATE it as they add transactions, so groups built back
 * to back (setup, then a second box) stay consistent.
 */
export interface WalletState {
  app: bigint;
  /** Wallet ALGO balance. */
  algo: bigint;
  minBalance: bigint;
  /** asset → `cm` amount */
  committed: Map<bigint, bigint>;
  cmBoxes: Set<bigint>;
  opted: Set<bigint>;
  /** asset → wallet balance */
  assets: Map<bigint, bigint>;
  gasLocked: bigint;
  hasGasBox: boolean;
  nextSid: bigint;
  routerAuto: boolean;
  /** Created in this flow (setup), not an existing passport: only then is router auto-update turned on. */
  isNew: boolean;
  /** EVERY open strategy, any kind, any client (`s`+sid boxes). */
  openSids: Set<bigint>;
  /**
   * Keeper policies (`kp`+pid: gas top-up, loan rescue, farm claim/compound), joined farms (`fm`+app) and open loans
   * (`fl`+id: a loan whose holder strategy is gone can still draw gas for a rescue). They draw on the same gas reserve
   * as strategies, so while any exists the passport is never idle: a cancel unlocks only its box's
   * share and `tidyGroup` refuses. Not in the reference (passport site review, 2026-12-08).
   */
  policies?: Set<string> | undefined;
  /**
   * The keeper policies among `policies` that may SPEND FREE BALANCE: gas top-up (`PolicyDest.Gas`) and loan rescue (`PolicyDest.Rule`)
   * draw on their sources. A farm policy (`PolicyDest.Farm`, 2.1.1) never does: farm_keep converts or stakes only what that same
   * call claimed, and its gas comes from the reserve. So a farm policy keeps the gas reserve locked (it is in `policies`)
   * but does not stop `collectGridProfit` or a grid cancel's sweep. `walletStateFrom` always fills it; absent (a
   * hand-built state) counts every `kp` box in `policies` as one that may spend free balance. Since 0.15.0.
   */
  freePolicies?: Set<string> | undefined;
  /** The elected gas token, if any: `add_rule` then also reads its `p` box. */
  gasAsset?: bigint | undefined;
  /**
   * Whether the passport has `set_profit` (1.1.2 on, all of v2). On 1.0.x and 1.1.0 a box is placed without it: fills
   * collect in the passport, and cancel withdraws them. Read from the program (`supports`), never from the version.
   * Absent means true. Walkthrough W1, 2026-12-10.
   */
  profitRouting?: boolean | undefined;
  /**
   * The strategies that HAVE a profit-routing box (`sp`+sid), as `walletStateFrom` reads them; `freshWallet` starts it
   * empty and placements add to it. A strategy opened elsewhere may have none even where the passport has
   * `set_profit`, and a close frees only what exists. Absent (a hand-built state) counts as none: a box not counted only
   * leaves its 22,500 µALGO free for the next sweep, where counting one that isn't there would revert the cancel.
   * Since 0.13.1 (absent = none since 0.13.2).
   */
  profitSids?: Set<bigint> | undefined;
}

export function freshWallet(app: Num): WalletState {
  return {
    app: BigInt(app), algo: 0n, minBalance: ACCOUNT_MIN, committed: new Map(), cmBoxes: new Set(), opted: new Set(),
    assets: new Map(), gasLocked: 0n, hasGasBox: false, nextSid: 1n, routerAuto: false, isNew: true, openSids: new Set(),
    profitRouting: true, profitSids: new Set(),
  };
}

/** Nothing on the passport uses the gas reserve: no strategy, keeper policy, joined farm or open loan. */
export const idle = (st: WalletState): boolean => !st.openSids.size && !st.policies?.size;

/** Free balance: what isn't min-balance (ALGO) or committed. */
export function free(st: WalletState, asset: Num): bigint {
  const a = BigInt(asset);
  const bal = a === 0n ? st.algo - st.minBalance : st.assets.get(a) ?? 0n;
  return bal - (st.committed.get(a) ?? 0n);
}

function commit(st: WalletState, asset: bigint, amount: bigint): void {
  if (!st.cmBoxes.has(asset)) { st.cmBoxes.add(asset); st.minBalance += MBR_CM; }
  st.committed.set(asset, (st.committed.get(asset) ?? 0n) + amount);
}

function release(st: WalletState, asset: bigint, amount: bigint): void {
  const left = (st.committed.get(asset) ?? 0n) - amount;
  st.committed.set(asset, left);
  if (left === 0n && st.cmBoxes.has(asset)) { st.cmBoxes.delete(asset); st.minBalance -= MBR_CM; } // _commit_sub deletes at zero
}

/**
 * A live wallet from what the chain says: its account (ALGO, min-balance, holdings), its boxes (name hex → value, as
 * `read.boxes` returns) and its globals. `nextSid` comes from `order_count`, never a box scan (closes leave gaps).
 */
export function walletStateFrom(a: {
  app: Num;
  amount: Num;
  minBalance: Num;
  holdings: { assetId: Num; amount: Num }[];
  boxes: Map<string, Uint8Array>;
  globals: read.Globals;
  /** The passport's approval program; omit to assume profit routing (see `supports`). */
  program?: Uint8Array | undefined;
}): WalletState {
  const st: WalletState = { ...freshWallet(a.app), algo: BigInt(a.amount), minBalance: BigInt(a.minBalance), isNew: false };
  if (a.program) st.profitRouting = hasMethod(a.program, 'set_profit');
  for (const h of a.holdings) { st.opted.add(BigInt(h.assetId)); st.assets.set(BigInt(h.assetId), BigInt(h.amount)); }
  const cmHex = read.hex(TXT.encode(BOX.committed)), sHex = read.hex(TXT.encode(BOX.strategy)), spHex = read.hex(TXT.encode(BOX.profit));
  const profitSids = new Set<bigint>();
  st.profitSids = profitSids;
  const busy = ['kp', BOX.farm, BOX.loan].map((x) => read.hex(TXT.encode(x)));
  st.freePolicies = new Set();
  for (const [name, raw] of a.boxes) {
    if (name.startsWith(cmHex) && name.length === 20) {
      const asset = BigInt('0x' + name.slice(4));
      st.cmBoxes.add(asset);
      st.committed.set(asset, readU64(raw, 0));
    } else if (name.startsWith(sHex) && name.length === 18) st.openSids.add(BigInt('0x' + name.slice(2)));
    else if (name.startsWith(spHex) && name.length === 20) profitSids.add(BigInt('0x' + name.slice(4)));
    else if (name.length === 20 && busy.some((b) => name.startsWith(b))) {
      (st.policies ??= new Set()).add(name);
      // the kind is the u64 at offset 0; a value too short to read one counts as able to spend free balance
      if (name.startsWith(KP_HEX) && !(raw.length >= 8 && readU64(raw, 0) === BigInt(PolicyDest.Farm))) st.freePolicies.add(name);
    }
  }
  const p0 = a.boxes.get(read.hex(TXT.encode(BOX.position)) + '0000000000000000');
  if (p0) { st.hasGasBox = true; st.gasLocked = readU64(p0, 24); }
  const u = (k: string): bigint => (typeof a.globals[k] === 'bigint' ? (a.globals[k] as bigint) : 0n);
  st.nextSid = u('order_count') + 1n;
  st.routerAuto = u('router_auto') === 1n;
  const ga = a.globals.ga;
  if (ga instanceof Uint8Array && ga.length >= 8) { const asset = readU64(ga, 0); if (asset) st.gasAsset = asset; }
  return st;
}

/** `walletStateFrom`, read from algod. */
export async function walletState(algod: Algodv2, app: Num): Promise<WalletState> {
  const id = BigInt(app);
  const [info, globals, boxes, app_] = await Promise.all([
    algod.accountInformation(getApplicationAddress(id)).do(), read.globals(algod, id), read.boxes(algod, id),
    algod.getApplicationByID(id).do(),
  ]);
  return walletStateFrom({
    app: id, amount: info.amount, minBalance: info.minBalance, holdings: info.assets ?? [], boxes, globals,
    program: app_.params?.approvalProgram,
  });
}

/** Whether a program has an ABI method: its selector appears in the router's bytes. */
export function hasMethod(program: Uint8Array, method: keyof typeof PASSPORT): boolean {
  const sel = PASSPORT[method].getSelector();
  outer: for (let i = 0; i + sel.length <= program.length; i++) {
    for (let j = 0; j < sel.length; j++) if (program[i + j] !== sel[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * Whether a passport has an ABI method, read from its own program, never guessed from the version: a v1 passport may
 * be any of 1.0.0–1.1.3, and they differ (`set_profit` only from 1.1.2).
 */
export async function supports(algod: Algodv2, app: Num, method: keyof typeof PASSPORT): Promise<boolean> {
  const prog = (await algod.getApplicationByID(BigInt(app)).do()).params?.approvalProgram;
  if (!prog) throw new Error(`app ${app}: no approval program`);
  return hasMethod(prog, method);
}

/** Profit routing reaches the owner only if they hold the asset; otherwise proceeds stay in the wallet. */
export async function ownerNeedsOptin(algod: Algodv2, owner: string, asset: Num): Promise<boolean> {
  if (BigInt(asset) === 0n) return false;
  const info = await algod.accountInformation(owner).do();
  return !(info.assets ?? []).some((h) => h.assetId === BigInt(asset));
}

/**
 * Undefined if the keeper will fill boxes on this passport, else why not. Router auto-update is turned on only for a
 * passport the flow CREATES; one still on an older router would hold boxes that never fill. Show this instead.
 */
export async function routerWarning(algod: Algodv2, app: Num): Promise<string | undefined> {
  const gl = await read.globals(algod, app);
  return gl.router_app_id === ROUTER_V3 ? undefined
    : 'This passport is on an older router, so the keeper can’t fill new boxes. Update it on the DeFi Passports site first.';
}

// ── groups ───────────────────────────────────────────────────────────────

const ctxOf = (c: Omit<PassportCtx, 'passport'>, st: WalletState): PassportCtx => ({ ...c, passport: st.app });
const ungrouped = (txns: Transaction[]): Transaction[] => { for (const t of txns) (t as { group?: Uint8Array | undefined }).group = undefined; return txns; };

/**
 * Prompt 1: `[payment, passport create, create_entry, read-budget carrier]`, as two variants signed in one approval
 * (the plain group and one behind a zero-ALGO self-payment, for two draws a round). Pass the EXACT bytes of the
 * version the owner is entitled to (`read.entitled` on the v2 registry, then `programs.buildForVersion`): stable
 * 2.0.0 for anyone not beta-listed. Submit both every round until `v2.landedPassport` names the new app, checking it
 * before every retry: a refused send can still land. Then `setupGroups` straight away.
 */
export function createSmartWallet(a: CreateV2Args): [Group, Group] {
  return createVariantsV2(a);
}

/** The transactions that fund and place one box, updating `st`. The shared gas reserve is topped up to `gasReserve` only if it is below it. */
function boxTxns(
  c: Omit<PassportCtx, 'passport'>, st: WalletState, order: BoxOrder, ownerOptin: boolean, gasReserve: bigint = GAS_RESERVE,
): { txns: Transaction[]; sid: bigint } {
  const ctx = ctxOf(c, st), sid = st.nextSid, txns: Transaction[] = [];

  // 1. what the wallet will need: storage for new boxes and opt-ins, gas, the order
  const optins = [...new Set([order.assetIn, order.assetOut])].filter((a) => a !== 0n && !st.opted.has(a));
  st.minBalance += OPTIN_MBR * BigInt(optins.length);
  for (const a of optins) st.opted.add(a);
  const gas = gasReserve > st.gasLocked ? gasReserve - st.gasLocked : 0n; // top-up only; 0 when the reserve suffices
  if (gas > 0n) {
    if (!st.hasGasBox) { st.minBalance += MBR_POS; st.hasGasBox = true; }
    commit(st, 0n, gas);
    st.gasLocked += gas;
  }
  st.minBalance += MBR_HEADER + mbrRule(order.tail.length) + mbrProfit(st);
  commit(st, order.assetIn, order.committed);
  commit(st, order.assetOut, 0n);

  // ALGO first (it pays the opt-ins' storage), then the wallet's opt-ins, THEN the ASA deposit: an asset transfer to a
  // wallet not yet opted in is refused, so a sell box on a fresh wallet failed before 0.12.1.
  const algoShort = -free(st, 0);
  if (algoShort > 0n) { txns.push(depositAlgo(ctx, algoShort)); st.algo += algoShort; }
  if (ownerOptin) {
    txns.push(makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: ctx.owner, receiver: ctx.owner, assetIndex: order.assetOut, amount: 0n, suggestedParams: ctx.params,
      note: arc2('owner_optin', { a: order.assetOut }),
    }));
  }

  // 2. the calls, in the order the contract's checks need them
  for (const a of optins) txns.push(optIn(ctx, a));
  if (order.assetIn !== 0n) {
    const short = -free(st, order.assetIn);
    if (short > 0n) {
      txns.push(makeAssetTransferTxnWithSuggestedParamsFromObject({
        sender: ctx.owner, receiver: getApplicationAddress(st.app).toString(), assetIndex: order.assetIn, amount: short,
        suggestedParams: ctx.params, note: arc2('deposit', { p: st.app, a: order.assetIn }),
      }));
      st.assets.set(order.assetIn, (st.assets.get(order.assetIn) ?? 0n) + short);
    }
  }
  if (st.isNew && !st.routerAuto) { txns.push(setRouterAuto(ctx, true)); st.routerAuto = true; } // never override an owner's choice
  if (gas > 0n) txns.push(lock(ctx, { asset: 0, amount: gas }));
  txns.push(openStrategy(ctx, { sid, type: order.stype, quoteAsset: 0, quoteAmount: 0, refundBudget: UNLIMITED_REFUND_BUDGET, name: order.name, src: SRC_SW }));
  txns.push(addRule(ctx, { sid, ruleId: 0, assetA: order.assetIn, committedA: order.committed, assetB: order.assetOut, committedB: 0, tail: order.tail }));
  // 1.0.x / 1.1.0 have no set_profit: fills stay in the passport
  if (st.profitRouting !== false) { txns.push(setProfit(ctx, { sid, kind: 'owner', mode: 'rate', value: RATE_ALL })); st.profitSids?.add(sid); }
  txns.push(refundReserveRefs(ctx, st.gasAsset));
  st.openSids.add(sid);
  st.nextSid += 1n;
  return { txns, sid };
}

/**
 * Prompt 2, after the create lands: two groups in ONE signing request, `[link, box]`. Separate groups because
 * `confirm_version` must sit directly before `link_passport`, and a box group is already near the 16-transaction
 * limit. `line` and `version` are what `read.entitled` returned for the create. Set `ownerOptin` when the owner
 * doesn't hold the bought asset (`ownerNeedsOptin`), or the proceeds would stay in the wallet.
 */
export function setupGroups(
  c: Omit<PassportCtx, 'passport'>,
  a: { app: Num; version: Num; line: Num; order: BoxOrder; ownerOptin?: boolean; gasReserve?: Num },
): { groups: [Group, Group]; state: WalletState; sid: bigint } {
  const st = freshWallet(a.app);
  const box = boxTxns(c, st, a.order, a.ownerOptin ?? false, BigInt(a.gasReserve ?? GAS_RESERVE));
  const link = linkGroup({ owner: c.owner, registry: c.registry, passport: a.app, version: a.version, line: a.line, params: c.params });
  return { groups: [link, assignGroupID(box.txns)], state: st, sid: box.sid };
}

/** Every later box: one group, one approval. `st` from `walletState`; it is updated. */
export function placeBoxGroup(
  c: Omit<PassportCtx, 'passport'>, st: WalletState, order: BoxOrder, o: { ownerOptin?: boolean; gasReserve?: Num } = {},
): { group: Group; sid: bigint } {
  const box = boxTxns(c, st, order, o.ownerOptin ?? false, BigInt(o.gasReserve ?? GAS_RESERVE));
  return { group: assignGroupID(box.txns), sid: box.sid };
}

/**
 * Refill the shared gas reserve to `target`: `[deposit of the shortfall, lock(0, top-up)]`, one approval. Fills drain
 * the reserve between box placements, and a Smart Wallet keeps no spare balance for the keeper's gas top-up policy to
 * draw on, so offer this when the reserve is below `GAS_LOW` (a box placement tops up anyway). Returns [] when the
 * reserve already meets the target. `st` is updated.
 */
export function topupGasGroup(c: Omit<PassportCtx, 'passport'>, st: WalletState, target: Num = GAS_RESERVE): Group {
  const goal = BigInt(target), top = goal > st.gasLocked ? goal - st.gasLocked : 0n;
  if (top === 0n) return [];
  const ctx = ctxOf(c, st), txns: Transaction[] = [];
  if (!st.hasGasBox) { st.minBalance += MBR_POS; st.hasGasBox = true; }
  commit(st, 0n, top);
  st.gasLocked += top;
  const short = -free(st, 0);
  if (short > 0n) { txns.push(depositAlgo(ctx, short)); st.algo += short; }
  txns.push(lock(ctx, { asset: 0, amount: top }));
  return assignGroupID(txns);
}

/**
 * Close a box's strategy and send what it frees back to the owner, in one group.
 *
 * `heldIn` = what the rule still commits of `assetIn` (its prelude `committedA`; 0 once a limit box has filled and its
 * rule is gone). Fill proceeds already went to the owner through profit routing. `order` needs only the box's type,
 * assets and tail (read back from chain for an old box).
 *
 * THE GAS RESERVE IS ONE SHARED POOL (`p`+0), as in every passport: a cancel leaves it alone while anything on the
 * passport can still use it (another strategy of any kind or client, a keeper policy, a joined farm, a loan). Only when
 * the passport is idle does the whole reserve come back, with its box. Every storage deposit the close frees is
 * withdrawn in the same group; what it cannot free is `tidyGroup`'s job.
 */
export function cancelBoxGroup(
  c: Omit<PassportCtx, 'passport'>, st: WalletState,
  a: { sid: Num; ruleIds: Num[]; order: Pick<BoxOrder, 'stype' | 'assetIn' | 'assetOut' | 'tail'>; heldIn: Num },
): Group {
  const ctx = ctxOf(c, st), sid = BigInt(a.sid), held = BigInt(a.heldIn), { order } = a;
  const mb0 = st.minBalance;
  const txns = ungrouped([...closeStrategyGroup(ctx, { sid, ruleIds: a.ruleIds, assets: [order.assetIn, order.assetOut] })]);
  release(st, order.assetIn, held);
  st.minBalance -= MBR_HEADER + mbrRule(order.tail.length) * BigInt(a.ruleIds.length) + mbrProfitOf(st, sid);
  st.openSids.delete(sid);
  st.profitSids?.delete(sid);
  let algoOut = order.assetIn === 0n ? held : 0n;
  if (order.assetIn !== 0n && held > 0n) {
    txns.push(withdraw(ctx, { asset: order.assetIn, amount: held }));
    st.assets.set(order.assetIn, (st.assets.get(order.assetIn) ?? 0n) - held);
  }
  const gas = idle(st) ? st.gasLocked : 0n;
  if (gas > 0n) {
    txns.push(unlock(ctx, { asset: 0, amount: gas }));
    release(st, 0n, gas);
    st.gasLocked -= gas;
    algoOut += gas;
    if (st.gasLocked === 0n && st.hasGasBox) { st.hasGasBox = false; st.minBalance -= MBR_POS; } // a plain reservation is deleted at 0
  }
  algoOut += mb0 - st.minBalance; // every storage deposit freed above
  txns.push(withdraw(ctx, { asset: 0, amount: algoOut }));
  st.algo -= algoOut;
  return assignGroupID(txns);
}

/**
 * Once NO strategy of any kind is open: hand back the storage a close cannot free. Send it with the last cancel, in
 * the same signing request. Returns [] when there is nothing to tidy.
 *
 *   - a `cm` box left at zero (an asset a box bought) → `unlock(asset, 0)`, which deletes it. Moves no tokens.
 *   - asset opt-ins → `optout`, ONLY with `optOuts: true`, and then only for an asset whose wallet balance is ZERO and
 *     that the owner holds. Pass true only for a wallet that is Smart-Wallet-only (every strategy ever opened on it
 *     carries `src: "sw"`): on a passport also run from the passport site an opt-in may be one the owner wants.
 *
 * The passport itself (1.884 ALGO, and the registry entry) is held while the wallet exists: there is no close flow (W9).
 */
export function tidyGroup(
  c: Omit<PassportCtx, 'passport'>, st: WalletState, a: { ownerAssets: Iterable<Num>; optOuts?: boolean },
): Group {
  if (st.openSids.size) throw new RangeError('strategies are still open: tidy only after the last one closes');
  if (st.policies?.size) throw new RangeError('keeper policies, farms or loans are still active: tidy only on an idle wallet');
  const ctx = ctxOf(c, st), mb0 = st.minBalance, owned = new Set([...a.ownerAssets].map(BigInt)), txns: Transaction[] = [];
  for (const asset of [...st.cmBoxes].filter((x) => x !== 0n).sort((x, y) => (x < y ? -1 : 1))) {
    if ((st.committed.get(asset) ?? 0n) === 0n) {
      txns.push(unlock(ctx, { asset, amount: 0 }));
      st.cmBoxes.delete(asset);
      st.minBalance -= MBR_CM;
    }
  }
  if (a.optOuts) {
    for (const asset of [...st.opted].sort((x, y) => (x < y ? -1 : 1))) {
      if ((st.committed.get(asset) ?? 0n) === 0n && (st.assets.get(asset) ?? 0n) === 0n && owned.has(asset)) {
        txns.push(optOut(ctx, asset));
        st.opted.delete(asset);
        st.assets.set(asset, 0n);
        st.minBalance -= OPTIN_MBR;
      }
    }
  }
  if (!txns.length) return [];
  const freed = mb0 - st.minBalance;
  txns.push(withdraw(ctx, { asset: 0, amount: freed }));
  st.algo -= freed;
  return assignGroupID(txns);
}

// ── grids (W10) ──────────────────────────────────────────────────────────
//
// Manny's choices (2026-12-11): "Both sides", "Even % steps", "Default 6, change 2-12" cells, "One per pair, cancel
// all". ONE grid strategy per pair (find-else-open), each CELL a rule; to change it, cancel (everything back in one
// step) and draw again. Mirrors smartwallet.py's grid builders (reference 514fbc9).
//
// WHAT THE CHAIN HOLDS: per cell only side / quote_in / base_amt / quote_out (the 32-byte tail; side flips with every
// fill). No levels are stored.
//   buy  cell (side 0): holds quoteIn of the QUOTE; fills when the swap delivers >= baseAmt + the keeper fee, then
//        holds baseAmt of the BASE (side 1).
//   sell cell (side 1): holds baseAmt; fills when it delivers >= quoteOut + the keeper fee, then re-commits ONLY
//        quoteIn (side 0).
// The prices are the OWNER'S, net of every fee: the market has to beat a level by the keeper and router fees plus the
// pool's own before a cell fills.
// PROFIT: a fill's surplus ABOVE baseAmt / quoteOut is routed by set_profit. The cycle's spread, quoteOut − quoteIn,
// is NOT: it stays FREE in the passport (all of it on a passport without set_profit). `gridProfit` shows it,
// `collectGridProfit` takes it, and the cancel sweeps it.

export const GRID_CELLS_DEFAULT = 6;
export const GRID_CELLS_MIN = 2;
/** Raised 12 → 20 with resize by edge drag (2026-12-12): the contract has no rules-per-strategy limit, and the keeper
 *  cranks each cell's box on its own. */
export const GRID_CELLS_MAX = 20;
/** The passport site's cap, and the reference's: at most this many cells a group. */
export const GRID_CELLS_PER_GROUP = 10;
/** Restricted 1.0.0 / 1.0.1 take DCA and limit only. Every other build, v1 or v2, takes grids. */
export const NO_GRID_VERSIONS: readonly bigint[] = [1_000_000n, 1_000_001n];
const GRID_TAIL_LEN = 32;
const MBR_GRID_CELL = mbrRule(GRID_TAIL_LEN);
/** A group's limit, less one slot kept for a read-budget ping. */
const GRID_GROUP_TXNS = 15;

/** Whether a passport with this `version` global takes a grid (type 3). 0 (no version) does not. */
export const acceptsGridVersion = (version: Num): boolean => BigInt(version) !== 0n && !NO_GRID_VERSIONS.includes(BigInt(version));

/**
 * Whether a passport takes a grid. The type gate is a constant compare in the program, not a method, so there is no
 * selector to look for: this reads the `version` global, which `confirm_version` sets on every passport.
 */
export async function acceptsGrid(algod: Algodv2, app: Num): Promise<boolean> {
  const g = await read.globals(algod, BigInt(app));
  return acceptsGridVersion(typeof g.version === 'bigint' ? g.version : 0n);
}

/** floor(x^(1/n)) for x ≥ 0, by Newton's method on integers. */
function iroot(x: bigint, n: number): bigint {
  if (x < 2n) return x;
  const N = BigInt(n);
  let r = 1n << BigInt(Math.ceil(x.toString(2).length / n)); // ≥ the root
  for (;;) {
    const next = ((N - 1n) * r + x / r ** (N - 1n)) / N;
    if (next >= r) break;
    r = next;
  }
  while (r ** N > x) r -= 1n;
  while ((r + 1n) ** N <= x) r += 1n;
  return r;
}

const ratioLt = (a: Ratio, b: Ratio): boolean => a.num * b.den < b.num * a.den;
const ratioLe = (a: Ratio, b: Ratio): boolean => a.num * b.den <= b.num * a.den;

/**
 * The chart's levels: lo × (hi/lo)^(i/cells), i = 0..cells, each snapped to 4 significant figures exactly as
 * `snapPrice` snaps a box edge (and as the site's gridLevels does), so the chart and the encoded cells cannot drift.
 * Returns cells + 1 exact prices, strictly increasing, or throws.
 */
export function gridLevels(lo: string | number, hi: string | number, cells = GRID_CELLS_DEFAULT): Ratio[] {
  if (!Number.isInteger(cells) || cells < GRID_CELLS_MIN || cells > GRID_CELLS_MAX) throw new RangeError(`a grid has ${GRID_CELLS_MIN}-${GRID_CELLS_MAX} cells`);
  const a = snapPrice(lo), b = snapPrice(hi);
  if (ratioLe(b, a)) throw new RangeError('the top edge must be above the bottom edge');
  const P = 40; // digits kept before snapping, as the reference's Decimal context
  const levels: Ratio[] = [a];
  for (let i = 1; i < cells; i++) {
    // lo^(n-i) · hi^i, taken to the n-th root at 10^-P
    const num = a.num ** BigInt(cells - i) * b.num ** BigInt(i), den = a.den ** BigInt(cells - i) * b.den ** BigInt(i);
    const root = iroot((num * pow10(P * cells)) / den, cells);
    levels.push(snapPrice(`${root}e-${P}`));
  }
  levels.push(b);
  for (let i = 1; i < levels.length; i++) {
    if (ratioLe(levels[i]!, levels[i - 1]!)) throw new RangeError('steps too narrow for 4 significant figures: widen the box or use fewer cells');
  }
  return levels;
}

/** One cell = one rule. `ruleId` is set once placed (or read from chain); `low`/`high` are the drawn levels (labels). */
export interface GridCell {
  /** 0 buy (holds quoteIn), 1 sell (holds baseAmt). */
  side: 0 | 1;
  quoteIn: bigint;
  baseAmt: bigint;
  quoteOut: bigint;
  low?: Ratio | undefined;
  high?: Ratio | undefined;
  ruleId?: bigint | undefined;
}

export const gridCellTail = (c: GridCell): Uint8Array => gridTail({ side: c.side, quoteIn: c.quoteIn, baseAmt: c.baseAmt, quoteOut: c.quoteOut });
/** (committedA, committedB): base on A for a sell cell, quote on B for a buy. */
export const gridPrelude = (c: Pick<GridCell, 'side' | 'quoteIn' | 'baseAmt'>): [bigint, bigint] => (c.side === 0 ? [0n, c.quoteIn] : [c.baseAmt, 0n]);

export interface GridOrder {
  pair: Pair;
  levels: Ratio[];
  /** Bottom to top. */
  cells: GridCell[];
  name: string;
  label: string;
  /** Base units of the QUOTE the buy cells hold. */
  needQuote: bigint;
  /** Base units of the BASE the sell cells hold. */
  needBase: bigint;
  /** W7 basis: one full cycle (buy + sell) of every cell. A grid runs until cancelled, so this is per cycle. */
  fills: number;
  /** Expected gas USE per full cycle (µALGO). */
  gas: bigint;
  /** Quote base units one full cycle of every cell leaves FREE in the wallet (Σ quoteOut − quoteIn). */
  cycleProfit: bigint;
}

/** A level as an exact price, NOT snapped: a Ratio, or a decimal string/number read exactly. */
function exactPrice(x: Ratio | string | number): Ratio {
  if (typeof x === 'object') return x;
  const { digits, exp } = decimal(x);
  return exp >= 0 ? { num: digits * pow10(exp), den: 1n } : { num: digits, den: pow10(-exp) };
}

/** Python's `{:g}`: 6 significant figures, trailing zeros dropped, exponent form below 1e-4 or from 1e6. */
function fmtG(x: number): string {
  if (x === 0) return '0';
  const [m, e] = x.toExponential(5).split('e') as [string, string];
  const exp = Number(e);
  if (exp < -4 || exp >= 6) return `${m.replace(/\.?0+$/, '')}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  return x.toFixed(Math.max(0, 5 - exp)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}
const ratioNumber = (r: Ratio): number => Number(r.num) / Number(r.den);

/**
 * Encode a drawn grid. `levels` from `gridLevels` (the chart's, verbatim). `totalQuote` is the grid's size in base
 * units of the QUOTE asset, split EQUALLY: every cell trades quoteIn = totalQuote / cells, so every cell earns the
 * same % per cycle.
 *
 * SIDES AT START, from `nowPrice`: a cell whose LOW level is below the price buys there (holds quote); every other cell
 * sells at its HIGH level (holds base). The cell spanning the price starts as a buy, so nothing is marketable at
 * placement. A price outside the band is allowed: all cells buy (price above) or all sell (price below).
 *
 * ROUNDING never loosens a level: baseAmt = ceil(quoteIn / low), quoteOut = ceil(baseAmt × high).
 */
export function gridBox(pair: Pair, levels: readonly (Ratio | string | number)[], totalQuote: Num, nowPrice: string | number): GridOrder {
  const lv = levels.map(exactPrice), n = lv.length - 1;
  if (n < GRID_CELLS_MIN || n > GRID_CELLS_MAX) throw new RangeError(`a grid has ${GRID_CELLS_MIN}-${GRID_CELLS_MAX} cells`);
  const quoteIn = BigInt(totalQuote) / BigInt(n);
  if (quoteIn <= 0n) throw new RangeError('size too small for that many cells');
  return gridOrder(pair, lv, quoteIn, nowPrice);
}

/** The cells for `lv` at `quoteIn` each: gridBox's and extendGrid's shared encoding (sides from the price, protective rounding). */
function gridOrder(pair: Pair, lv: Ratio[], quoteIn: bigint, nowPrice: string | number): GridOrder {
  if (BigInt(pair.base) === BigInt(pair.quote)) throw new RangeError('a grid needs two distinct assets');
  for (let i = 1; i < lv.length; i++) if (ratioLe(lv[i]!, lv[i - 1]!)) throw new RangeError('levels must be strictly increasing');
  const n = lv.length - 1;
  const now = snapPrice(nowPrice, 8);
  const cells: GridCell[] = [];
  for (let i = 0; i < n; i++) {
    const low = lv[i]!, high = lv[i + 1]!;
    const bo = outFor(pair, 'buy', quoteIn, low), baseAmt = ceilDiv(bo.num, bo.den);
    const so = outFor(pair, 'sell', baseAmt, high), quoteOut = ceilDiv(so.num, so.den);
    if (baseAmt <= 0n || quoteOut < quoteIn) throw new RangeError('cell rounds to nothing; the size is too small');
    cells.push({ side: ratioLt(low, now) ? 0 : 1, quoteIn, baseAmt, quoteOut, low, high });
  }
  const step = ratioNumber({ num: lv[1]!.num * lv[0]!.den, den: lv[1]!.den * lv[0]!.num }) - 1;
  const fills = 2 * n;
  return {
    pair, levels: lv, cells, name: swName('grid', { pair }),
    label: `grid ${n} cell${n > 1 ? 's' : ''} ${fmtG(ratioNumber(lv[0]!))}-${fmtG(ratioNumber(lv[n]!))} (+${(step * 100).toFixed(2)}% a step)`,
    needQuote: cells.reduce((s, c) => s + (c.side === 0 ? c.quoteIn : 0n), 0n),
    needBase: cells.reduce((s, c) => s + (c.side === 1 ? c.baseAmt : 0n), 0n),
    fills, gas: BigInt(fills) * GAS_PER_FILL,
    cycleProfit: cells.reduce((s, c) => s + c.quoteOut - c.quoteIn, 0n),
  };
}

// ── resizing a grid by dragging an edge (2026-12-12) ──
// Grow = add k ≥ 1 cells beyond an edge (extendLevels + extendGrid, then placeGridGroups with existingSid / nextRule).
// Shrink = remove edge cells and send their coins back in one approval (removeGridCells). Every cell is independent on
// chain, so neither touches the other cells, the free balance or the gas.

/** A grid's even step, ratio^(1/n): kept as a root, not a rounded decimal, so extending it stays exact. */
export interface GridStep { ratio: Ratio; n: number }

/** The grid's even step, (hi/lo)^(1/n) of the drawn levels. */
export function gridStep(levels: readonly (Ratio | string | number)[]): GridStep {
  const lv = levels.map(exactPrice);
  if (lv.length < 2) throw new RangeError('a step needs two levels');
  const lo = lv[0]!, hi = lv[lv.length - 1]!;
  return { ratio: { num: hi.num * lo.den, den: hi.den * lo.num }, n: lv.length - 1 };
}

/** Round an exact positive ratio to `sig` significant figures, half up (snapPrice for a Ratio). */
function snapRatio(r: Ratio, sig = 4): Ratio {
  let adj = r.num.toString().length - r.den.toString().length;
  if (adj >= 0 ? r.num < r.den * pow10(adj) : r.num * pow10(-adj) < r.den) adj -= 1;
  const q = adj - sig + 1;
  const n = q < 0 ? (2n * r.num * pow10(-q) + r.den) / (2n * r.den) : (2n * r.num + r.den * pow10(q)) / (2n * r.den * pow10(q));
  return q >= 0 ? { num: n * pow10(q), den: 1n } : { num: n, den: pow10(-q) };
}

/**
 * k new cells beyond `edge` (an existing outer level): edge × step^i, i = 1..k ("up") or edge / step^i ("down"), each
 * snapped to 4 significant figures as gridLevels snaps. Returns k + 1 increasing levels INCLUDING the edge, for
 * extendGrid.
 */
export function extendLevels(edge: Ratio | string | number, step: GridStep, k: number, side: 'up' | 'down' = 'up'): Ratio[] {
  if (!Number.isInteger(k) || k < 1) throw new RangeError('extend by at least one cell');
  if (side !== 'up' && side !== 'down') throw new RangeError("side is 'up' or 'down'");
  if (step.ratio.num <= step.ratio.den) throw new RangeError('step must be above 1');
  const e = exactPrice(edge), n = step.n, P = 40, out: Ratio[] = [];
  for (let i = 1; i <= k; i++) {
    // (edge^n · ratio^±i)^(1/n), at 10^-P
    const rn = side === 'up' ? step.ratio.num : step.ratio.den, rd = side === 'up' ? step.ratio.den : step.ratio.num;
    const num = e.num ** BigInt(n) * rn ** BigInt(i), den = e.den ** BigInt(n) * rd ** BigInt(i);
    out.push(snapPrice(`${iroot((num * pow10(P * n)) / den, n)}e-${P}`));
  }
  const levels = side === 'up' ? [e, ...out] : [...out.reverse(), e];
  for (let i = 1; i < levels.length; i++) if (ratioLe(levels[i]!, levels[i - 1]!)) throw new RangeError('steps too narrow for 4 significant figures');
  return levels;
}

/**
 * Encode k ≥ 1 NEW cells for an open grid at the grid's own `quoteIn` (equal across the grid), from `extendLevels`.
 * Sides come from the price exactly as in gridBox. `existing`: the grid's current cell count, so the total stays
 * within GRID_CELLS_MAX. Place with placeGridGroups(..., { existingSid, nextRule: await nextRuleOf(...) }).
 */
export function extendGrid(pair: Pair, levels: readonly (Ratio | string | number)[], quoteIn: Num, nowPrice: string | number, existing = 0): GridOrder {
  const lv = levels.map(exactPrice), k = lv.length - 1;
  if (k < 1) throw new RangeError('extend by at least one cell');
  if (existing + k > GRID_CELLS_MAX) throw new RangeError(`a grid has at most ${GRID_CELLS_MAX} cells`);
  if (BigInt(quoteIn) <= 0n) throw new RangeError('quote_in must be positive');
  return gridOrder(pair, lv, BigInt(quoteIn), nowPrice);
}

/** The strategy header's rule counter: the next cell's rule id. Never max(ruleId) + 1: removed cells leave gaps. */
export const nextRuleOf = (algod: Algodv2, app: Num, sid: Num): Promise<bigint> => read.nextRuleId(algod, app, sid);

/**
 * (low, high) of a cell read from the chain, which keeps no levels: the buy price quoteIn/baseAmt and the sell price
 * quoteOut/baseAmt, snapped back to 4 significant figures. Exact when baseAmt ≥ 20,000 base units; approximate below.
 */
export function cellLevels(pair: Pair, cell: Pick<GridCell, 'quoteIn' | 'baseAmt' | 'quoteOut'>): [Ratio, Ratio] {
  const px = (q: bigint): Ratio => snapRatio({ num: q * pow10(pair.baseDecimals), den: cell.baseAmt * pow10(pair.quoteDecimals) });
  return [px(cell.quoteIn), px(cell.quoteOut)];
}

function cloneState(st: WalletState): WalletState {
  return {
    ...st, committed: new Map(st.committed), cmBoxes: new Set(st.cmBoxes), opted: new Set(st.opted), assets: new Map(st.assets),
    openSids: new Set(st.openSids), policies: st.policies ? new Set(st.policies) : undefined,
    freePolicies: st.freePolicies ? new Set(st.freePolicies) : undefined,
    profitSids: st.profitSids ? new Set(st.profitSids) : undefined,
  };
}

/** A gas top-up or loan-rescue policy may draw on free balance (see `WalletState.freePolicies`). */
const spendsFree = (st: WalletState): boolean =>
  st.freePolicies ? st.freePolicies.size > 0 : [...(st.policies ?? [])].some((n) => n.startsWith(KP_HEX));

const ownerOptinTxn = (ctx: PassportCtx, asset: Num): Transaction => makeAssetTransferTxnWithSuggestedParamsFromObject({
  sender: ctx.owner, receiver: ctx.owner, assetIndex: BigInt(asset), amount: 0n, suggestedParams: ctx.params,
  note: arc2('owner_optin', { a: BigInt(asset) }),
});

/** One group of a grid placement, self-funded: if a later group fails, its deposit fails with it. Updates `st`. */
function gridPart(
  c: Omit<PassportCtx, 'passport'>, st: WalletState, order: GridOrder, cells: { cell: GridCell; ruleId: bigint }[], sid: bigint,
  first: boolean, opening: boolean, ownerOptin: readonly Num[], gasReserve: bigint,
): Transaction[] {
  const ctx = ctxOf(c, st), base = BigInt(order.pair.base), quote = BigInt(order.pair.quote), txns: Transaction[] = [];
  let optins: bigint[] = [], gas = 0n;
  if (first) {
    optins = [base, quote].filter((a) => a !== 0n && !st.opted.has(a));
    st.minBalance += OPTIN_MBR * BigInt(optins.length);
    for (const a of optins) st.opted.add(a);
    gas = gasReserve > st.gasLocked ? gasReserve - st.gasLocked : 0n;
    if (gas > 0n) {
      if (!st.hasGasBox) { st.minBalance += MBR_POS; st.hasGasBox = true; }
      commit(st, 0n, gas);
      st.gasLocked += gas;
    }
  }
  if (opening) st.minBalance += MBR_HEADER + mbrProfit(st);
  for (const { cell } of cells) {
    const [ca, cb] = gridPrelude(cell);
    st.minBalance += MBR_GRID_CELL;
    commit(st, base, ca); // add_rule pre-creates BOTH cm boxes, even at 0
    commit(st, quote, cb);
  }
  // ALGO first (it pays the opt-ins' storage), then the opt-ins, THEN the asset deposits: an asset transfer to a
  // wallet not yet opted in is refused.
  const algoShort = -free(st, 0);
  if (algoShort > 0n) { txns.push(depositAlgo(ctx, algoShort)); st.algo += algoShort; }
  if (first) {
    for (const a of ownerOptin) txns.push(ownerOptinTxn(ctx, a));
    for (const a of optins) txns.push(optIn(ctx, a));
  }
  for (const a of [base, quote]) {
    if (a === 0n) continue;
    const short = -free(st, a);
    if (short > 0n) {
      txns.push(makeAssetTransferTxnWithSuggestedParamsFromObject({
        sender: ctx.owner, receiver: getApplicationAddress(st.app).toString(), assetIndex: a, amount: short,
        suggestedParams: ctx.params, note: arc2('deposit', { p: st.app, a }),
      }));
      st.assets.set(a, (st.assets.get(a) ?? 0n) + short);
    }
  }
  if (first) {
    if (st.isNew && !st.routerAuto) { txns.push(setRouterAuto(ctx, true)); st.routerAuto = true; }
    if (gas > 0n) txns.push(lock(ctx, { asset: 0, amount: gas }));
  }
  if (opening) {
    txns.push(openStrategy(ctx, { sid, type: RuleType.Grid, quoteAsset: quote, quoteAmount: 0, refundBudget: UNLIMITED_REFUND_BUDGET, name: order.name, src: SRC_SW }));
    if (st.profitRouting !== false) { txns.push(setProfit(ctx, { sid, kind: 'owner', mode: 'rate', value: RATE_ALL })); st.profitSids?.add(sid); }
    st.openSids.add(sid);
    st.nextSid += 1n;
  }
  for (const { cell, ruleId } of cells) {
    const [ca, cb] = gridPrelude(cell);
    txns.push(addRule(ctx, { sid, ruleId, assetA: base, committedA: ca, assetB: quote, committedB: cb, tail: gridCellTail(cell) }));
  }
  txns.push(refundReserveRefs(ctx, st.gasAsset));
  return txns;
}

/**
 * Place a grid: one or more groups, ALL SIGNED IN ONE REQUEST, sent in order, each after the previous confirms.
 * Group 1 = deposits, opt-ins, router auto (a new wallet only), the gas top-up, open_strategy(type 3, quote, 0) with
 * the note, set_profit (where it exists) and as many cells as fit; later groups = more cells, each with its OWN
 * deposit. Up to `maxCells` cells and 15 transactions a group. Every id is known before signing: sid = order_count + 1,
 * rule ids count up from `nextRule` (0 in a new strategy). `st` is updated.
 *
 * NOT ATOMIC ACROSS GROUPS: if group 2 fails after group 1 landed, the grid is open with group 1's cells. Re-send group
 * 2 (same ids), or cancel all. `existingSid`/`nextRule`: add cells to an open grid strategy of this pair (no open, no
 * set_profit); "one per pair, cancel all" is the site's policy. `ownerOptin`: assets the OWNER must opt into first
 * (profit routing sends buy-cell surplus in BASE; withdraws need both).
 */
export function placeGridGroups(
  c: Omit<PassportCtx, 'passport'>, st: WalletState, order: GridOrder,
  o: { ownerOptin?: readonly Num[]; gasReserve?: Num; existingSid?: Num; nextRule?: Num; maxCells?: number } = {},
): { groups: Group[]; sid: bigint; ruleIds: bigint[] } {
  const opening = o.existingSid === undefined;
  const sid = opening ? st.nextSid : BigInt(o.existingSid!);
  const next = BigInt(o.nextRule ?? 0), maxCells = o.maxCells ?? GRID_CELLS_PER_GROUP, gasReserve = BigInt(o.gasReserve ?? GAS_RESERVE);
  const all = order.cells.map((cell, i) => ({ cell, ruleId: next + BigInt(i) }));
  const groups: Group[] = [];
  let left = all, first = true;
  while (left.length) {
    let built: { txns: Transaction[]; st: WalletState; k: number } | undefined;
    for (let k = Math.min(left.length, maxCells); k > 0; k--) {
      const trial = cloneState(st);
      const txns = gridPart(c, trial, order, left.slice(0, k), sid, first, opening && first, o.ownerOptin ?? [], gasReserve);
      if (txns.length <= GRID_GROUP_TXNS) { built = { txns, st: trial, k }; break; }
    }
    if (!built) throw new RangeError('a single cell does not fit a group');
    Object.assign(st, built.st);
    groups.push(assignGroupID(built.txns));
    left = left.slice(built.k);
    first = false;
  }
  return { groups, sid, ruleIds: all.map((x) => x.ruleId) };
}

/** Prompt 2 for a first grid: `[link, ...grid groups]`, one signing request. See `setupGroups` for `line`/`version`. */
export function setupGridGroups(
  c: Omit<PassportCtx, 'passport'>,
  a: { app: Num; version: Num; line: Num; order: GridOrder; ownerOptin?: readonly Num[]; gasReserve?: Num },
): { groups: Group[]; state: WalletState; sid: bigint; ruleIds: bigint[] } {
  const st = freshWallet(a.app);
  const placed = placeGridGroups(c, st, a.order, { ownerOptin: a.ownerOptin ?? [], gasReserve: a.gasReserve ?? GAS_RESERVE });
  const link = linkGroup({ owner: c.owner, registry: c.registry, passport: a.app, version: a.version, line: a.line, params: c.params });
  return { groups: [link, ...placed.groups], state: st, sid: placed.sid, ruleIds: placed.ruleIds };
}

/** The grid's cells as `boxes` (name hex → value, as `read.boxes` returns) hold them NOW, by rule id. */
export function readGridFrom(boxes: Map<string, Uint8Array>, sid: Num): GridCell[] {
  const pre = read.hex(TXT.encode(BOX.rule)) + BigInt(sid).toString(16).padStart(16, '0');
  const out: GridCell[] = [];
  for (const [name, raw] of boxes) {
    if (name.length === 36 && name.startsWith(pre)) {
      const side = readU64(raw, 32);
      out.push({ side: side === 0n ? 0 : 1, quoteIn: readU64(raw, 40), baseAmt: readU64(raw, 48), quoteOut: readU64(raw, 56), ruleId: BigInt('0x' + name.slice(20)) });
    }
  }
  return out.sort((x, y) => (x.ruleId! < y.ruleId! ? -1 : 1));
}

/** `readGridFrom`, read from algod. The side flips with every fill: read it right before a cancel. */
export async function readGrid(algod: Algodv2, app: Num, sid: Num): Promise<GridCell[]> {
  return readGridFrom(await read.boxes(algod, BigInt(app)), sid);
}

/**
 * Cancel all, in ONE group: close_strategy with EVERY rule id, then withdraw both coins, the storage it frees and (only
 * when the passport is then idle) the shared gas reserve. `cells` from `readGrid` at build time.
 *
 * Withdrawn: base = what the sell cells hold, quote = what the buy cells hold, PLUS (`sweepFree`) all FREE base and
 * quote, the cycles' spread. Default: sweep unless the passport has a gas top-up or loan-rescue policy
 * (`freePolicies`), which may draw on free balance; a farm policy does not stop the sweep. A fill between build and send changes what each cell holds; the exact withdraw then exceeds free and the
 * WHOLE group reverts: re-read and rebuild. A `cm` box left at zero is not deleted by a close: `tidyGroup` does that.
 */
export function cancelGridGroup(
  c: Omit<PassportCtx, 'passport'>, st: WalletState,
  a: { sid: Num; pair: Pair; cells: readonly GridCell[]; sweepFree?: boolean },
): Group {
  const ctx = ctxOf(c, st), sid = BigInt(a.sid), base = BigInt(a.pair.base), quote = BigInt(a.pair.quote);
  const sweep = a.sweepFree ?? !spendsFree(st);
  const mb0 = st.minBalance;
  const held = new Map<bigint, bigint>([
    [base, a.cells.reduce((s, x) => s + (x.side === 1 ? x.baseAmt : 0n), 0n)],
    [quote, a.cells.reduce((s, x) => s + (x.side === 0 ? x.quoteIn : 0n), 0n)],
  ]);
  const ruleIds = a.cells.map((x) => {
    if (x.ruleId === undefined) throw new RangeError('every cell needs its ruleId (readGrid)');
    return x.ruleId;
  });
  const txns = ungrouped([...closeStrategyGroup(ctx, { sid, ruleIds, assets: [base, quote] })]);
  for (const [asset, amt] of held) if (amt) release(st, asset, amt);
  st.minBalance -= MBR_HEADER + MBR_GRID_CELL * BigInt(a.cells.length) + mbrProfitOf(st, sid);
  st.openSids.delete(sid);
  st.profitSids?.delete(sid);
  for (const asset of [base, quote]) {
    if (asset === 0n) continue;
    const f = free(st, asset), amt = sweep ? (f > 0n ? f : 0n) : held.get(asset)!;
    if (amt) { txns.push(withdraw(ctx, { asset, amount: amt })); st.assets.set(asset, (st.assets.get(asset) ?? 0n) - amt); }
  }
  const gas = idle(st) ? st.gasLocked : 0n;
  if (gas > 0n) {
    txns.push(unlock(ctx, { asset: 0, amount: gas }));
    release(st, 0n, gas);
    st.gasLocked -= gas;
    if (st.gasLocked === 0n && st.hasGasBox) { st.hasGasBox = false; st.minBalance -= MBR_POS; }
  }
  let algoOut: bigint;
  if (sweep) { const f = free(st, 0); algoOut = f > 0n ? f : 0n; }
  else algoOut = (held.get(0n) ?? 0n) + gas + (mb0 - st.minBalance);
  if (algoOut) { txns.push(withdraw(ctx, { asset: 0, amount: algoOut })); st.algo -= algoOut; }
  return assignGroupID(txns);
}

/**
 * Shrink a grid: remove `cells` (with rule ids, from `readGrid`) and send back exactly what they held plus the storage
 * they free, in ONE group. `grid` is the whole grid from the same `readGrid` read.
 *
 * Withdrawn: baseAmt of each removed SELL cell, quoteIn of each removed BUY cell, the rule box's storage per cell, and a
 * `cm` box's where it reaches zero. Untouched: the other cells, the free balance (the spread stays for Collect) and the
 * gas reserve. Refuses removing every cell (that is cancelGridGroup), and more cells than fit one group (about 12).
 * A fill between build and send flips a cell; the exact withdraw then exceeds free and the WHOLE group reverts: re-read
 * and rebuild.
 */
export function removeGridCells(
  c: Omit<PassportCtx, 'passport'>, st: WalletState,
  a: { sid: Num; pair: Pair; cells: readonly GridCell[]; grid: readonly GridCell[] },
): Group {
  const ids = a.cells.map((x) => x.ruleId), gridIds = new Set(a.grid.map((x) => x.ruleId));
  if (!ids.length) throw new RangeError('no cells to remove');
  if (ids.some((x) => x === undefined) || new Set(ids).size !== ids.length || !ids.every((x) => gridIds.has(x))) throw new RangeError('cells must be distinct cells of this grid');
  if (ids.length === gridIds.size) throw new RangeError('removing every cell is a cancel: use cancel_grid_group');
  const ctx = ctxOf(c, st), sid = BigInt(a.sid), base = BigInt(a.pair.base), quote = BigInt(a.pair.quote), mb0 = st.minBalance;
  const held = new Map<bigint, bigint>([
    [base, a.cells.reduce((s, x) => s + (x.side === 1 ? x.baseAmt : 0n), 0n)],
    [quote, a.cells.reduce((s, x) => s + (x.side === 0 ? x.quoteIn : 0n), 0n)],
  ]);
  const txns: Transaction[] = ids.map((ruleId) => removeRule(ctx, { sid, ruleId: ruleId!, assetA: base, assetB: quote }));
  for (const [asset, amt] of held) if (amt) release(st, asset, amt);
  st.minBalance -= MBR_GRID_CELL * BigInt(a.cells.length);
  for (const asset of [base, quote]) {
    const amt = held.get(asset)!;
    if (asset !== 0n && amt) { txns.push(withdraw(ctx, { asset, amount: amt })); st.assets.set(asset, (st.assets.get(asset) ?? 0n) - amt); }
  }
  const algoOut = (held.get(0n) ?? 0n) + (mb0 - st.minBalance);
  txns.push(withdraw(ctx, { asset: 0, amount: algoOut }));
  st.algo -= algoOut;
  if (txns.length > GRID_GROUP_TXNS) throw new RangeError(`too many cells for one group (${txns.length} txns): remove fewer`);
  return assignGroupID(txns);
}

/**
 * What the grid card shows as profit waiting: the FREE balance of the pair's two assets (asset → base units). Free
 * quote is the cycles' spread; free base is buy-side surplus that could not be routed. Committed coins, the gas reserve
 * and storage are never free. Free balance belongs to the passport, not to one strategy: label it "free in your
 * wallet".
 */
export function gridProfit(st: WalletState, pair: Pair): Map<bigint, bigint> {
  const out = new Map<bigint, bigint>();
  for (const a of [BigInt(pair.base), BigInt(pair.quote)]) { const f = free(st, a); out.set(a, f > 0n ? f : 0n); }
  return out;
}

/**
 * The Collect button: withdraw ALL free base and quote in one approval, touching nothing committed. Returns [] when
 * there is nothing to collect. A fill between build and send only adds to free balance, so it cannot make this revert.
 * Throws (unless `force`) while the passport has a gas top-up or loan-rescue policy (`freePolicies`): those may draw
 * on free balance, so send the owner to the passport site. A farm policy does not block: it spends only what it claimed
 * in the same call. `ownerOptin`: assets the owner must opt into first.
 */
export function collectGridProfit(
  c: Omit<PassportCtx, 'passport'>, st: WalletState, a: { pair: Pair; ownerOptin?: readonly Num[]; force?: boolean },
): Group {
  if (!a.force && spendsFree(st)) throw new RangeError('a gas top-up or loan-rescue policy may draw on free balance: collect on the passport site');
  const ctx = ctxOf(c, st), optins = a.ownerOptin ?? [];
  const txns: Transaction[] = optins.map((x) => ownerOptinTxn(ctx, x));
  for (const [asset, amt] of gridProfit(st, a.pair)) {
    if (!amt) continue;
    txns.push(withdraw(ctx, { asset, amount: amt }));
    if (asset === 0n) st.algo -= amt; else st.assets.set(asset, (st.assets.get(asset) ?? 0n) - amt);
  }
  return txns.length === optins.length ? [] : assignGroupID(txns);
}

/** The first-run sheet for a grid, in µALGO and base units. The deposit includes the ALGO side of the cells. */
export function onboardingCostGrid(order: GridOrder): {
  creatorLocked: bigint; registryBoxes: bigint; walletDeposit: bigint; ofWhichOrder: bigint; ofWhichGas: bigint; needBase: bigint; needQuote: bigint;
} {
  const st = freshWallet(1);
  const zero = { fee: 1000n, minFee: 1000n, firstValid: 1n, lastValid: 2n, genesisID: 'x', genesisHash: new Uint8Array(32), flatFee: true };
  placeGridGroups({ algod: null as unknown as Algodv2, registry: 1, params: zero, owner: encodeAddress(new Uint8Array(32)) }, st, order);
  const algoCells = (BigInt(order.pair.quote) === 0n ? order.needQuote : 0n) + (BigInt(order.pair.base) === 0n ? order.needBase : 0n);
  return {
    creatorLocked: CREATOR_MBR, registryBoxes: REGISTRY_BOXES, walletDeposit: st.algo, ofWhichOrder: algoCells,
    ofWhichGas: st.gasLocked, needBase: order.needBase, needQuote: order.needQuote,
  };
}

/**
 * What the first-run sheet shows, in µALGO. `ofWhichGas` is the shared reserve's first top-up. Everything but fees and
 * the gas actually spent comes back when the boxes are cancelled; the creator lock and registry entry are held while
 * the wallet exists (W9).
 */
export function onboardingCost(order: BoxOrder): { creatorLocked: bigint; registryBoxes: bigint; walletDeposit: bigint; ofWhichOrder: bigint; ofWhichGas: bigint } {
  const st = freshWallet(1);
  const zero = { fee: 1000n, minFee: 1000n, firstValid: 1n, lastValid: 2n, genesisID: 'x', genesisHash: new Uint8Array(32), flatFee: true };
  boxTxns({ algod: null as unknown as Algodv2, registry: 1, params: zero, owner: encodeAddress(new Uint8Array(32)) }, st, order, false);
  return { creatorLocked: CREATOR_MBR, registryBoxes: REGISTRY_BOXES, walletDeposit: st.algo, ofWhichOrder: order.assetIn === 0n ? order.committed : 0n, ofWhichGas: st.gasLocked };
}

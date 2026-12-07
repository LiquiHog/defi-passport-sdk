/**
 * v2.0 keeper permissions, owner-written. NEW IN 0.8.0.
 *
 * Three permissions, each an ordinary owner call in a group the owner signs anyway:
 *
 * - Router auto-update: `set_router_auto(1)`. The keeper may then copy the router the registry publishes; it never
 *   picks one. Off: `set_router_auto(0)`.
 * - Gas top-up: a policy with destination GAS (the gas reserve), source FREE ALGO. Set it AFTER the first `lock(0, x)`.
 * - Loan rescue: a policy with destination RULE (a lending DEPOSIT or REPAY rule, not one-shot), set when a loan opens.
 *
 * A policy is a 120-byte header and 1–4 sources of 40 bytes, all u64s. Every limit is required: caps, a period, a
 * cooldown, a refund budget of 1..10 ALGO, and a minimum price (that expires) on any source that converts. A rewrite
 * keeps the runtime window and the locked fee, whatever is sent, so an edit cannot reset the period cap.
 * `clear_keeper_policy(pid)` deletes a policy and returns its box min-balance.
 *
 * Refusals mirrored here, so they fail with a sentence before signing:
 *   caps required · period and cooldown required · refund budget 1..10 ALGO · at most 4 sources ·
 *   gas target must exceed trigger · gas target must exceed trigger by more than one refund ·
 *   utilisation: target < trigger < 10,000 · converting source needs a minimum price ·
 *   minimum prices must expire in the future
 */
import { type BoxReference, type Transaction, makeApplicationNoOpTxnFromObject } from 'algosdk';
import { PASSPORT } from './abi.js';
import { BOX } from './constants.js';
import { flat } from './create.js';
import { abiBytes, boxName, concat, u64 } from './encode.js';
import { arc2 } from './note.js';
import { padBoxes } from './pages.js';
import { MAX_PROGRAM_OVERFLOW } from './programs.js';
import type { Num, PassportCtx } from './types.js';

export const KP_HDR = 120;
export const KP_SRC = 40;
export const KP_MAX_SRC = 4;
export const KP_REFUND_MAX = 10_000_000n;
/** One full keeper refund at most: 272 transactions at the 1,000 µALGO minimum. An ALGO top-up gap must exceed it. */
export const ONE_REFUND = 272_000n;
export const HOG_ASSET = 3178895177n;

export enum PolicyDest { Gas = 1, Rule = 2, Farm = 3 }
export enum SourceKind { Free = 1, Reserve = 2, Budget = 3, Position = 4 }

export interface PolicySource {
  kind: SourceKind;
  /** FREE: the asset id. RESERVE / BUDGET / POSITION: the strategy id. */
  sid: Num;
  /** BUDGET / POSITION: the rule id. */
  rule?: Num;
  /** Minimum destination units per source unit, after the fee. Required when the source asset differs from the destination's. */
  minNum?: Num;
  minDen?: Num;
  /** The asset this source draws (the caller knows it from the strategy or rule). Used for the converting-source check. */
  asset: Num;
}

export interface KeeperPolicy {
  dest: PolicyDest;
  /** GAS: the gas asset (0 = ALGO, or the elected gas asset). RULE: the lending rule's strategy id. */
  destA: Num;
  /** RULE: the lending rule's id (LEND_BIT set). */
  destRule?: Num;
  /** The destination's asset (GAS: destA; RULE: the rule's asset). */
  destAsset: Num;
  maxPerAction: Num;
  maxPerPeriod: Num;
  period: Num;
  cooldown: Num;
  /** GAS: the reserve level that triggers a top-up. RULE: loan utilisation in bps that triggers a rescue. */
  trigger: Num;
  /** GAS: the level to fill to. RULE: the utilisation to bring it back to. */
  target: Num;
  /** Unix seconds when every minimum price lapses; 0 when no source converts. */
  pricesExpire: Num;
  /** The policy's own gas-refund budget, µALGO, 1..10 ALGO. */
  refundLeft: Num;
  sources: PolicySource[];
}

/**
 * The minimum balance a policy's `kp`+pid box adds to the passport: 2,500 + 400 × (10 B name + 120 B header + 40 B per
 * source). The contract checks free ALGO covers it ("insufficient free balance"), so a first write needs that much free.
 */
export const policyMinBalance = (sources: number): bigint => 2_500n + 400n * BigInt(10 + KP_HDR + KP_SRC * sources);

/** Validate a policy the way the contract does, and encode it (header with fee and runtime zeroed, then sources). */
export function encodePolicy(k: KeeperPolicy, now: number = Math.floor(Date.now() / 1000)): Uint8Array {
  const n = (x: Num | undefined) => BigInt(x ?? 0);
  if (k.sources.length < 1) throw new RangeError('a policy needs at least one source');
  if (k.sources.length > KP_MAX_SRC) throw new RangeError('at most 4 sources');
  if (n(k.maxPerAction) <= 0n || n(k.maxPerPeriod) <= 0n) throw new RangeError('caps required');
  if (n(k.period) <= 0n || n(k.cooldown) <= 0n) throw new RangeError('period and cooldown required');
  if (n(k.refundLeft) <= 0n || n(k.refundLeft) > KP_REFUND_MAX) throw new RangeError('refund budget 1..10 ALGO');
  const trigger = n(k.trigger), target = n(k.target);
  if (k.dest === PolicyDest.Gas) {
    if (target <= trigger) throw new RangeError('gas target must exceed trigger');
    if (n(k.destA) === 0n && target - trigger <= ONE_REFUND) throw new RangeError('gas target must exceed trigger by more than one refund');
  } else if (!(target < trigger && trigger < 10_000n)) {
    throw new RangeError('utilisation: target < trigger < 10,000');
  }
  for (const s of k.sources) {
    if (n(s.asset) !== n(k.destAsset)) {
      if (n(s.minNum) <= 0n || n(s.minDen) <= 0n) throw new RangeError('converting source needs a minimum price');
      if (n(k.pricesExpire) <= BigInt(now)) throw new RangeError('minimum prices must expire in the future');
    }
  }
  const header = concat(
    u64(k.dest), u64(k.destA), u64(k.destRule ?? 0), u64(0) /* fee: locked by the contract */,
    u64(k.maxPerAction), u64(k.maxPerPeriod), u64(k.period), u64(k.cooldown),
    u64(trigger), u64(target), u64(k.pricesExpire), u64(k.refundLeft),
    u64(0), u64(0), u64(0) /* runtime: last_ts, period_start, used — ignored on write */,
  );
  return concat(header, ...k.sources.map((s) => concat(u64(s.kind), u64(s.sid), u64(s.rule ?? 0), u64(s.minNum ?? 0), u64(s.minDen ?? 0))));
}

/** The gas top-up Manny set as the default (2 Dec): 0.5 → 1.5 ALGO from free ALGO, capped 1 / 3 ALGO a day. */
export function defaultGasPolicy(): KeeperPolicy {
  return {
    dest: PolicyDest.Gas, destA: 0, destAsset: 0,
    trigger: 500_000, target: 1_500_000,
    maxPerAction: 1_000_000, maxPerPeriod: 3_000_000, period: 86_400, cooldown: 3_600,
    pricesExpire: 0, refundLeft: 1_000_000,
    sources: [{ kind: SourceKind.Free, sid: 0, asset: 0 }],
  };
}

/**
 * The default loan rescue (2 Dec): at 70% utilisation, repay from free balance of the debt asset back to 55%, up to
 * 25% of the debt per action and 50% a day. A fresh loan has no debt, so size `debtCap` from the BORROW rule's
 * `max_total` (or the planned borrow); both caps must be above 0.
 */
export function defaultRescuePolicy(a: { lendSid: Num; repayRule: Num; debtAsset: Num; debtCap: Num }): KeeperPolicy {
  const cap = BigInt(a.debtCap);
  const perAction = cap / 4n, perPeriod = cap / 2n;
  if (perAction <= 0n) throw new RangeError('size the rescue from a borrow cap above 0');
  return {
    dest: PolicyDest.Rule, destA: a.lendSid, destRule: a.repayRule, destAsset: a.debtAsset,
    trigger: 7_000, target: 5_500,
    maxPerAction: perAction, maxPerPeriod: perPeriod, period: 86_400, cooldown: 600,
    pricesExpire: 0, refundLeft: 1_000_000,
    sources: [{ kind: SourceKind.Free, sid: a.debtAsset, asset: a.debtAsset }],
  };
}

/** Warn when a rescue's sources together hold less than a tenth of the per-action cap: the keeper can't move it. */
export function rescueSourcesTooSmall(maxPerAction: Num, sourcesHold: Num): boolean {
  return BigInt(sourcesHold) * 10n < BigInt(maxPerAction);
}

const call = (ctx: PassportCtx, method: { name: string; getSelector(): Uint8Array }, args: Uint8Array[], boxes: BoxReference[], apps: Num[] = []): Transaction =>
  makeApplicationNoOpTxnFromObject({
    sender: ctx.owner,
    suggestedParams: flat(ctx.params, 1000),
    appIndex: BigInt(ctx.passport),
    appArgs: [method.getSelector(), ...args],
    note: arc2(method.name),
    ...(boxes.length || MAX_PROGRAM_OVERFLOW ? { boxes: padBoxes(boxes, MAX_PROGRAM_OVERFLOW) } : {}),
    ...(apps.length ? { foreignApps: apps.map(Number) } : {}),
  });

/**
 * Write policy `pid`. Names the policy box, `cm`+0 (the box raises min-balance), the registry (the policy's fee is
 * read from it and locked), and the boxes the contract reads to check the destination and each source.
 */
export function setKeeperPolicy(ctx: PassportCtx, pid: Num, k: KeeperPolicy): Transaction {
  const p = BigInt(ctx.passport);
  const boxes: BoxReference[] = [{ appIndex: p, name: boxName('kp', pid) }, { appIndex: p, name: boxName(BOX.committed, 0) }];
  const add = (b: BoxReference) => { if (!boxes.some((x) => x.appIndex === b.appIndex && x.name.join() === b.name.join())) boxes.push(b); };
  if (k.dest === PolicyDest.Rule) {
    add({ appIndex: p, name: boxName(BOX.strategy, k.destA) });
    add({ appIndex: p, name: boxName(BOX.rule, k.destA, k.destRule ?? 0) });
  }
  for (const s of k.sources) {
    if (s.kind === SourceKind.Free) continue;
    add({ appIndex: p, name: boxName(BOX.strategy, s.sid) });
    if (s.kind !== SourceKind.Reserve) add({ appIndex: p, name: boxName(BOX.rule, s.sid, s.rule ?? 0) });
  }
  if (boxes.length + 1 > 8) throw new RangeError('this policy names more boxes than one transaction can carry; use fewer sources');
  return call(ctx, PASSPORT.set_keeper_policy, [u64(pid), abiBytes(encodePolicy(k))], boxes, [ctx.registry]);
}

/**
 * 2.1.1 beta: a farm policy (KP_FARM = 3). The keeper claims a joined farm's rewards (mode 0) or claims, converts to
 * the stake asset and restakes them (mode 1), in one `farm_keep` call. Caps are in REWARD units and bound only what is
 * converted or restaked. One policy per farm: a claim pays every reward the farm owes.
 */
export enum FarmMode { Claim = 0, Compound = 1 }

export interface FarmPolicy {
  /** The farm app the passport has joined (its `fm` box must exist). */
  farm: Num;
  /** The farm's stake asset (0 = ALGO). Filled for claim-only too: the keeper prices it. */
  stakeAsset: Num;
  /** The reward asset claimed, and compounded. */
  rewardAsset: Num;
  mode: FarmMode;
  maxPerAction: Num;
  maxPerPeriod: Num;
  period: Num;
  cooldown: Num;
  /** Reward units the keeper waits for before claiming. Above 0. */
  minClaim: Num;
  /** Unix seconds the minimum price lapses. Required (future) when compounding converts; else 0. */
  pricesExpire: Num;
  /** µALGO, 1..10 ALGO. */
  refundLeft: Num;
  /** Minimum stake units per reward unit, as minNum / minDen. Required when compounding converts; else 0/0. */
  minNum?: Num;
  minDen?: Num;
}

/** Whether a farm policy converts (and so needs a minimum price): compounding a reward that is not the stake asset. */
export const farmConverts = (k: Pick<FarmPolicy, 'mode' | 'stakeAsset' | 'rewardAsset'>): boolean =>
  k.mode === FarmMode.Compound && BigInt(k.stakeAsset) !== BigInt(k.rewardAsset);

/** Box min-balance of a farm policy: 10 B name + 120 B header + one 40 B source = 70,500 µALGO. */
export const FARM_POLICY_MBR = policyMinBalance(1);

/** Validate a farm policy the way 2.1.1 does ("caps required", "bad farm policy") and encode its 160 bytes. */
export function encodeFarmPolicy(k: FarmPolicy, now: number = Math.floor(Date.now() / 1000)): Uint8Array {
  const n = (x: Num | undefined) => BigInt(x ?? 0);
  if (n(k.maxPerAction) <= 0n || n(k.maxPerPeriod) <= 0n) throw new RangeError('caps required');
  if (n(k.period) <= 0n || n(k.cooldown) <= 0n) throw new RangeError('period and cooldown required');
  if (n(k.refundLeft) < 1_000_000n || n(k.refundLeft) > KP_REFUND_MAX) throw new RangeError('refund budget 1..10 ALGO');
  if (n(k.minClaim) <= 0n) throw new RangeError('a minimum claim is required');
  if (k.mode !== FarmMode.Claim && k.mode !== FarmMode.Compound) throw new RangeError('mode is claim (0) or compound (1)');
  const converts = farmConverts(k);
  if (converts) {
    if (n(k.minNum) <= 0n || n(k.minDen) <= 0n) throw new RangeError('converting source needs a minimum price');
    if (n(k.pricesExpire) <= BigInt(now)) throw new RangeError('minimum prices must expire in the future');
  }
  const header = concat(
    u64(PolicyDest.Farm), u64(k.farm), u64(k.stakeAsset), u64(0) /* fee: locked by the contract */,
    u64(k.maxPerAction), u64(k.maxPerPeriod), u64(k.period), u64(k.cooldown),
    u64(k.minClaim), u64(k.mode), u64(n(k.pricesExpire)), u64(k.refundLeft),
    u64(0), u64(0), u64(0) /* runtime: kept by the contract on a rewrite */,
  );
  const source = concat(u64(SourceKind.Free), u64(k.rewardAsset), u64(0), u64(converts ? n(k.minNum) : 0n), u64(converts ? n(k.minDen) : 0n));
  return concat(header, source);
}

/** Read a farm policy box back (160 B), runtime fields included. Null for any other policy kind or length. */
export function decodeFarmPolicy(raw: Uint8Array): (FarmPolicy & { fee: bigint; lastTs: bigint; periodStart: bigint; used: bigint }) | null {
  if (raw.length !== KP_HDR + KP_SRC) return null;
  const r = (o: number) => new DataView(raw.buffer, raw.byteOffset + o, 8).getBigUint64(0);
  if (r(0) !== BigInt(PolicyDest.Farm)) return null;
  return {
    farm: r(8), stakeAsset: r(16), fee: r(24), maxPerAction: r(32), maxPerPeriod: r(40), period: r(48), cooldown: r(56),
    minClaim: r(64), mode: Number(r(72)) as FarmMode, pricesExpire: r(80), refundLeft: r(88),
    lastTs: r(96), periodStart: r(104), used: r(112),
    rewardAsset: r(128), minNum: r(144), minDen: r(152),
  };
}

/** Write farm policy `pid`. Names `kp`+pid, `fm`+farm, `cm`+0 and the registry (the keeper fee is read from it). */
export function setFarmPolicy(ctx: PassportCtx, pid: Num, k: FarmPolicy): Transaction {
  const p = BigInt(ctx.passport);
  return call(ctx, PASSPORT.set_keeper_policy, [u64(pid), abiBytes(encodeFarmPolicy(k))], [
    { appIndex: p, name: boxName('kp', pid) },
    { appIndex: p, name: boxName(BOX.farm, k.farm) },
    { appIndex: p, name: boxName(BOX.committed, 0) },
  ], [ctx.registry]);
}

export function clearKeeperPolicy(ctx: PassportCtx, pid: Num): Transaction {
  return call(ctx, PASSPORT.clear_keeper_policy, [u64(pid)], [{ appIndex: BigInt(ctx.passport), name: boxName('kp', pid) }]);
}

export function setRouterAuto(ctx: PassportCtx, on: boolean): Transaction {
  return call(ctx, PASSPORT.set_router_auto, [u64(on ? 1 : 0)], []);
}

/** The HOG fee-discount stake (v2): committed HOG, not a position, so gas refunds never draw it. Names cm+HOG and cm+0. */
export function stakeHog(ctx: PassportCtx, amount: Num): Transaction {
  if (BigInt(amount) <= 0n) throw new RangeError('amount must be positive');
  const p = BigInt(ctx.passport);
  return makeApplicationNoOpTxnFromObject({
    sender: ctx.owner, suggestedParams: flat(ctx.params, 1000), appIndex: p,
    appArgs: [PASSPORT.stake_hog.getSelector(), u64(amount)], note: arc2('stake_hog'),
    foreignAssets: [Number(HOG_ASSET)],
    boxes: padBoxes([{ appIndex: p, name: boxName(BOX.committed, HOG_ASSET) }, { appIndex: p, name: boxName(BOX.committed, 0) }], MAX_PROGRAM_OVERFLOW),
  });
}

export function unstakeHog(ctx: PassportCtx, amount: Num): Transaction {
  if (BigInt(amount) <= 0n) throw new RangeError('amount must be positive');
  const p = BigInt(ctx.passport);
  return makeApplicationNoOpTxnFromObject({
    sender: ctx.owner, suggestedParams: flat(ctx.params, 1000), appIndex: p,
    appArgs: [PASSPORT.unstake_hog.getSelector(), u64(amount)], note: arc2('unstake_hog'),
    boxes: padBoxes([{ appIndex: p, name: boxName(BOX.committed, HOG_ASSET) }], MAX_PROGRAM_OVERFLOW),
  });
}

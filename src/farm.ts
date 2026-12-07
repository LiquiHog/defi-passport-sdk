/**
 * Farms: the 2.1.0 beta's owner-only `farm(app, fop, asset, amount)`. Since 0.9.0.
 *
 * Two platforms, one method:
 *
 *   Alpha Arcade  five fixed staking pools (compiled allowlist), stake ALPHA-family tokens, pay USDC.
 *   Pact          any farm Pact's factory created (`i` == 1), any stake asset or ALGO, rewards in its
 *                 `output_assets` (POW, ALGO, …).
 *
 * Positions are NOT stored in the passport. The truth is the farm's own local state for the passport's
 * address, which `position` reads. The passport keeps only `fm`+app (0 bytes) while a farm is joined, and
 * `destroy` refuses ("exit the farm first") while any is left.
 *
 * Every builder here follows the recipes the contracts session proved live (docs/v2.1-farm-design.md,
 * "Calling it"): the references per farm, the outer fees per op, the Vault boxes on a `ping` for Pact, and
 * the opt-ins before OPTIN.
 */
import {
  assignGroupID,
  base64ToBytes,
  getApplicationAddress,
  makeApplicationNoOpTxnFromObject,
  type Algodv2,
  type BoxReference,
  type Indexer,
  type Transaction,
} from 'algosdk';
import { PASSPORT } from './abi.js';
import { BOX, BOX_READ_BOUND } from './constants.js';
import { flat } from './create.js';
import { boxName, u64 } from './encode.js';
import { optIn } from './manage.js';
import { arc2 } from './note.js';
import { boxRefsNeeded, EMPTY_BOX } from './pages.js';
import { MAX_PROGRAM_OVERFLOW } from './programs.js';
import { hex, type Globals } from './read.js';
import type { Group, Num, PassportCtx } from './types.js';

// ── constants ───────────────────────────────────────────────────────────────

/** The five Alpha Arcade staking pools the 2.1.0 build admits. Compiled into the passport; nothing else is. */
export const ALPHA_POOLS: readonly bigint[] = [3626756314n, 3728084423n, 3728085408n, 3728142594n, 3728143970n];
/** What every Alpha pool pays. */
export const USDC = 31566704n;
/** Pact's farm factory. A Pact farm is admitted when its creator is this app's ACCOUNT and its global `i` is 1. */
export const PACT_FACTORY = 3656084442n;
export const PACT_FACTORY_ACCOUNT = getApplicationAddress(PACT_FACTORY).toString();
/** Pact's Vault, which holds every farm's stake and rewards. Its boxes are `itob(asset)` (`itob(0)` for ALGO). */
export const PACT_VAULT = 3656084807n;
/** Bytes one Pact Vault box (per asset) adds to a group's read: a 496 B value and an 8 B name, measured 2026-12-07. */
export const PACT_VAULT_BOX_READ = 504;

export const FOP = { OPTIN: 0, STAKE: 1, CLAIM: 2, UNSTAKE: 3, EXIT: 4, ABANDON: 5 } as const;
export type FarmOp = (typeof FOP)[keyof typeof FOP];
export const FOP_NAME = ['OPTIN', 'STAKE', 'CLAIM', 'UNSTAKE', 'EXIT', 'ABANDON'] as const;

export type FarmKind = 'alpha' | 'pact';

/** Alpha accumulator scale (`acc_reward_per_share`). */
/** Alpha's `acc_reward_per_share` scale: reward units per stake unit × 1e12. Exported since 0.10.0 (APR from its growth). */
export const ALPHA_SCALE = 10n ** 12n;
/** Pact accumulator scale (`rewards_per_stake`). */
const PACT_SCALE = 10_000_000_000n;

/** Minimum balance the passport carries per joined farm, besides the farm's local state: the `fm` box. */
export const FM_BOX_MBR = 6_500;
const ASSET_MBR = 100_000;

// ── what a farm is ──────────────────────────────────────────────────────────

export interface FarmInfo {
  app: bigint;
  kind: FarmKind;
  /** False when the app no longer exists (deleted farm): only ABANDON is left. */
  exists: boolean;
  /** Would OPTIN pass the passport's allowlist? (Alpha: one of five pools. Pact: factory-created, `i` 1.) */
  allowed: boolean;
  /** Why `allowed` is false, in the passport's own words where it has them. */
  refusal?: string | undefined;
  /** The asset staked; 0 for ALGO. `asset` on every `farm` call. */
  stakeAsset: bigint;
  /** What it pays, in `output_assets` order (Pact) or USDC (Alpha). May contain 0 (ALGO). */
  rewardAssets: bigint[];
  /** Pact `output_weights`, one per reward asset: a reward unit pays `weight` base units of each. Alpha: [1]. */
  rewardWeights: bigint[];
  /** The farm's local schema, which sets the minimum balance OPTIN adds to the passport. */
  localSchema: { uints: number; bytes: number };
  /** Pact `restricted` farms take an opt-in fee the passport can't pay; refused here before they revert. */
  restricted: boolean;
  /**
   * Pact: bootstrapped, paying past now and not ended. Alpha: `is_setup`. A farm that isn't live still takes
   * exits; only joining it is pointless.
   */
  live: boolean;
  totalStaked: bigint;
  /** Pact only: unix seconds rewards are funded until (`paid_until`) and the end (`end_time`, 0 = open). */
  paidUntil?: number | undefined;
  endTime?: number | undefined;
  /** Raw globals, for anything else a caller wants (Pact's accrual, Alpha's accumulator). */
  globals: Globals;
  /**
   * When the stake asset is a Pact pool's LP token: the pool's two assets (0 = ALGO). Pact LP tokens are all named
   * "Managed Weighted Pool Token", so this is the only way to label one. Set by `pactCatalogue`; absent otherwise.
   */
  stakePair?: [bigint, bigint] | undefined;
  /** Pact weighted pool LP stake: the pool app that mints it (for an LP_MINT quote when compounding). Since 0.10.0. */
  stakePool?: bigint | undefined;
}

export const farmKind = (app: Num): FarmKind => (ALPHA_POOLS.includes(BigInt(app)) ? 'alpha' : 'pact');

/** ABI `uint64[]` as Pact stores it: a 2-byte count, then the u64s. */
export function u64s(b: Uint8Array | bigint | undefined): bigint[] {
  if (!(b instanceof Uint8Array) || b.length < 2) return [];
  const n = (b[0]! << 8) | b[1]!;
  const out: bigint[] = [];
  for (let i = 0; i < n && 2 + 8 * i + 8 <= b.length; i++) out.push(beU(b.subarray(2 + 8 * i, 10 + 8 * i)));
  return out;
}

const beU = (b: Uint8Array): bigint => b.reduce((n, x) => (n << 8n) | BigInt(x), 0n);
const gU = (g: Globals, k: string): bigint => (typeof g[k] === 'bigint' ? (g[k] as bigint) : 0n);
const gB = (g: Globals, k: string): bigint => (g[k] instanceof Uint8Array ? beU(g[k] as Uint8Array) : gU(g, k));

/**
 * Read a farm from its app params. Pure: no network. `now` (unix seconds) decides `live`.
 *
 * `app` is the farm, `creator` and `globals` come from `getApplicationByID`, and `localSchema` from its
 * `localStateSchema`. A farm that is neither an Alpha pool nor Pact-shaped comes back `allowed: false`.
 */
export function parseFarm(
  app: Num,
  p: { creator: string; globals: Globals; localSchema: { uints: number; bytes: number } } | null,
  now: number = Math.floor(Date.now() / 1000),
): FarmInfo {
  const id = BigInt(app);
  const kind = farmKind(id);
  const none = { stakeAsset: 0n, rewardAssets: [], rewardWeights: [], localSchema: { uints: 0, bytes: 0 }, restricted: false, live: false, totalStaked: 0n };
  if (!p) return { app: id, kind, exists: false, allowed: false, refusal: 'this farm no longer exists', globals: {}, ...none };
  const g = p.globals;
  if (kind === 'alpha') {
    return {
      app: id,
      kind,
      exists: true,
      allowed: true,
      stakeAsset: gU(g, 'alpha_asset_id'),
      rewardAssets: [gU(g, 'reward_asset_id') || USDC],
      rewardWeights: [1n],
      localSchema: p.localSchema,
      restricted: false,
      live: gU(g, 'is_setup') === 1n,
      totalStaked: gU(g, 'total_staked'),
      globals: g,
    };
  }
  const isPact = p.creator === PACT_FACTORY_ACCOUNT;
  const template = gU(g, 'i');
  const restricted = gU(g, 'restricted') !== 0n;
  const paidUntil = Number(gU(g, 'paid_until'));
  const endTime = Number(gU(g, 'end_time'));
  const refusal = !isPact || template !== 1n ? 'not an allowed farm' : restricted ? 'restricted farms are not supported' : undefined;
  return {
    app: id,
    kind,
    exists: true,
    allowed: refusal === undefined,
    refusal,
    stakeAsset: u64s(g.input_assets as Uint8Array)[0] ?? 0n,
    rewardAssets: u64s(g.output_assets as Uint8Array),
    rewardWeights: u64s(g.output_weights as Uint8Array),
    localSchema: p.localSchema,
    restricted,
    live: gU(g, 'bootstrapped') === 1n && paidUntil > now && (endTime === 0 || endTime > now),
    totalStaked: gU(g, 'total_staked'),
    paidUntil,
    endTime,
    globals: g,
  };
}

function decodeGlobals(state: readonly { key: Uint8Array | string; value: { type: number; uint?: bigint | number; bytes?: Uint8Array | string } }[] | undefined): Globals {
  const out: Globals = {};
  for (const kv of state ?? []) {
    const key = new TextDecoder().decode(typeof kv.key === 'string' ? base64ToBytes(kv.key) : kv.key);
    const v = kv.value;
    out[key] =
      v.type === 2
        ? BigInt(v.uint ?? 0)
        : typeof v.bytes === 'string'
          ? base64ToBytes(v.bytes)
          : (v.bytes ?? new Uint8Array());
  }
  return out;
}

/** `parseFarm` on live state. A missing app (deleted farm) comes back `exists: false`. */
export async function readFarm(algod: Algodv2, app: Num, now?: number): Promise<FarmInfo> {
  const info = await algod
    .getApplicationByID(BigInt(app))
    .do()
    .catch((e: { status?: number; response?: { status?: number } }) => {
      if (e?.status === 404 || e?.response?.status === 404) return null;
      throw e;
    });
  if (!info?.params) return parseFarm(app, null, now);
  const params = info.params;
  const s = params.localStateSchema;
  return parseFarm(
    app,
    {
      creator: params.creator.toString(),
      globals: decodeGlobals(params.globalState as never),
      localSchema: { uints: Number(s?.numUint ?? 0), bytes: Number(s?.numByteSlice ?? 0) },
    },
    now,
  );
}

/**
 * Every app Pact's factory created, from an indexer (`created-applications` of the factory's account): the farms
 * (`i` 1), and every pool's LP token → its two assets (`i` 0 weighted pools), for labelling LP stakes. Deleted apps
 * are dropped; restricted and dead farms are kept, flagged. Each farm whose stake is a pool LP gets `stakePair`.
 */
export async function pactCatalogue(indexer: Indexer, now?: number): Promise<{ farms: FarmInfo[]; lpPairs: Map<bigint, [bigint, bigint]>; lpPools: Map<bigint, bigint> }> {
  const farms: FarmInfo[] = [];
  const lpPairs = new Map<bigint, [bigint, bigint]>();
  const lpPools = new Map<bigint, bigint>();
  let next: string | undefined;
  do {
    let q = indexer.lookupAccountCreatedApplications(PACT_FACTORY_ACCOUNT).limit(1000);
    if (next) q = q.nextToken(next);
    const page = await q.do();
    for (const a of page.applications ?? []) {
      if (a.deleted) continue;
      const g = decodeGlobals(a.params.globalState as never);
      const template = gU(g, 'i');
      if (template === 0n && gU(g, 'lp_asset')) {
        lpPairs.set(gU(g, 'lp_asset'), [gU(g, 'asset_a'), gU(g, 'asset_b')]);
        lpPools.set(gU(g, 'lp_asset'), BigInt(a.id));
      }
      if (template !== 1n) continue;
      const s = a.params.localStateSchema;
      farms.push(
        parseFarm(
          a.id,
          { creator: PACT_FACTORY_ACCOUNT, globals: g, localSchema: { uints: Number(s?.numUint ?? 0), bytes: Number(s?.numByteSlice ?? 0) } },
          now,
        ),
      );
    }
    next = page.nextToken;
  } while (next);
  for (const f of farms) {
    f.stakePair = lpPairs.get(f.stakeAsset);
    f.stakePool = lpPools.get(f.stakeAsset);
  }
  return { farms, lpPairs, lpPools };
}

/** The farms of `pactCatalogue`. */
export const listPactFarms = async (indexer: Indexer, now?: number): Promise<FarmInfo[]> => (await pactCatalogue(indexer, now)).farms;

/** The farms a passport has joined, from its boxes (`read.boxes`): every `fm`+app. */
export function joinedFarms(boxes: ReadonlyMap<string, Uint8Array>): bigint[] {
  const out: bigint[] = [];
  for (const h of boxes.keys()) if (h.length === 20 && h.startsWith('666d')) out.push(BigInt('0x' + h.slice(4)));
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// ── positions ───────────────────────────────────────────────────────────────

export interface FarmPosition {
  joined: boolean;
  staked: bigint;
  /**
   * Claimable now, one entry per reward asset (in `rewardAssets` order), computed from the farm's own
   * accumulator the way its next call will. Alpha: `pending + staked × Δacc / 1e12` in USDC. Pact: the drip
   * accrued since `last_update`, times each output weight.
   */
  claimable: bigint[];
  /** Raw local state. */
  local: Globals;
}

export async function position(algod: Algodv2, passport: Num, farm: FarmInfo, now?: number): Promise<FarmPosition> {
  const addr = getApplicationAddress(BigInt(passport)).toString();
  const r = await algod
    .accountApplicationInformation(addr, farm.app)
    .do()
    .catch(() => null);
  const kv = r?.appLocalState?.keyValue;
  if (!r?.appLocalState) return { joined: false, staked: 0n, claimable: farm.rewardAssets.map(() => 0n), local: {} };
  return positionFrom(farm, decodeGlobals(kv as never), now);
}

/** `position` without the network: the farm, and the passport's local state in it. */
export function positionFrom(farm: FarmInfo, local: Globals, now: number = Math.floor(Date.now() / 1000)): FarmPosition {
  const staked = gU(local, 'staked');
  if (farm.kind === 'alpha') {
    const acc = gB(farm.globals, 'acc_reward_per_share');
    const snap = gB(local, 'acc_snapshot');
    const claim = gU(local, 'pending') + (acc > snap ? (staked * (acc - snap)) / ALPHA_SCALE : 0n);
    return { joined: true, staked, claimable: [claim], local };
  }
  const rps = pactRewardsPerStake(farm.globals, now);
  const paid = gU(local, 'rewards_per_stake_paid');
  const units = gU(local, 'rewards') + (rps > paid ? ((rps - paid) * staked) / PACT_SCALE : 0n);
  return { joined: true, staked, claimable: farm.rewardWeights.map((w) => units * w), local };
}

/**
 * Pact: what the whole farm pays a day at today's rate, per reward asset (base units). From the farm's own rate, not
 * from accumulator differences: the accumulator's catch-up clamp makes two readings of an idle farm equal. Rate = the
 * rewards left over the duration, held between the farm's per-stake min and max rates; 0 once paid out or ended, or
 * with nothing staked. Since 0.10.0.
 */
export function pactDailyRewards(farm: Pick<FarmInfo, 'globals' | 'rewardWeights'>, now: number = Math.floor(Date.now() / 1000)): bigint[] {
  const g = farm.globals, t = BigInt(now);
  const ts = gU(g, 'total_staked'), tr = gU(g, 'total_rewards'), end = gU(g, 'end_time'), paid = gU(g, 'paid_until');
  const dur = gU(g, 'duration') || (end > t ? end - t : 0n);
  if (ts === 0n || tr === 0n || dur === 0n || (paid && paid <= t) || (end && end <= t)) return farm.rewardWeights.map(() => 0n);
  let rate = (tr * PACT_SCALE) / dur;
  const perStake = (rate * 1_000_000n) / ts, maxRate = gU(g, 'max_rate'), minRate = gU(g, 'min_rate');
  if (maxRate && perStake > maxRate) rate = (maxRate * ts) / 1_000_000n;
  else if (minRate > perStake) rate = (minRate * ts) / 1_000_000n;
  const units = (rate * 86_400n) / PACT_SCALE;
  return farm.rewardWeights.map((w) => units * w);
}

/** Alpha: the pool's reward accumulator (reward units per stake unit × `ALPHA_SCALE`). Since 0.10.0. */
export const alphaAccumulator = (farm: Pick<FarmInfo, 'globals'>): bigint => gB(farm.globals, 'acc_reward_per_share');

/** Pact's accumulator advanced to `now`, as its next user call computes it (research port of label39/label50). */
export function pactRewardsPerStake(g: Globals, now: number): bigint {
  const paidUntil = gU(g, 'paid_until');
  const start = gU(g, 'start_time');
  const t = BigInt(now) < paidUntil ? BigInt(now) : paidUntil;
  const lastU = gU(g, 'last_update');
  const last = lastU > start ? lastU : start;
  let rps = gU(g, 'rewards_per_stake');
  if (t <= start) return rps;
  let dt = t - last;
  let duration = gU(g, 'duration');
  const end = gU(g, 'end_time');
  if (end && end < t) {
    dt = end - last;
    duration = dt;
  } else if (end && duration && duration < end + dt - t) duration = end + dt - t;
  const ts = gU(g, 'total_staked');
  const tr = gU(g, 'total_rewards');
  if (ts <= 0n || tr <= 0n || dt <= 0n) return rps;
  const dur = duration || end - last;
  if (dur <= 0n) return rps;
  let rate = (tr * PACT_SCALE) / dur;
  const perStake = (rate * 1_000_000n) / ts;
  const maxRate = gU(g, 'max_rate');
  const minRate = gU(g, 'min_rate');
  if (maxRate && perStake > maxRate) rate = (maxRate * ts) / 1_000_000n;
  else if (minRate > perStake) rate = (minRate * ts) / 1_000_000n;
  let drps = (((rate * dt) / PACT_SCALE) * PACT_SCALE) / ts;
  if (drps > tr) drps = (tr * PACT_SCALE) / ts;
  rps += drps;
  return rps;
}

// ── fees and minimum balance ────────────────────────────────────────────────

const ALPHA_FEE: Record<FarmOp, number> = { 0: 2000, 1: 3000, 2: 3000, 3: 3000, 4: 2000, 5: 2000 };

/**
 * The outer fee for one `farm` call. Alpha: the proven table. Pact: 1,000 × (1 + own inners + 1 Vault call per
 * deposit + 2 per payout), with one payout per reward asset on CLAIM, the stake on UNSTAKE, both on EXIT.
 */
export function farmFee(farm: Pick<FarmInfo, 'kind' | 'rewardAssets'>, op: FarmOp): number {
  if (farm.kind === 'alpha') return ALPHA_FEE[op];
  const rewards = Math.max(1, farm.rewardAssets.length);
  switch (op) {
    case FOP.OPTIN:
    case FOP.ABANDON:
      return 2000;
    case FOP.STAKE:
      return 4000; // 1 + deposit + stake() + 1 Vault call
    case FOP.CLAIM:
      return 1000 * (2 + 2 * rewards);
    case FOP.UNSTAKE:
      return 4000;
    case FOP.EXIT:
      return 1000 * (2 + 2 * (1 + rewards));
  }
}

/**
 * ALGO to deposit so the passport has `need` FREE ALGO on top of its minimum balance and committed ALGO.
 * Unlike `read.freeBalance`, which floors at 0, this counts an account BELOW its own minimum (a fresh passport holds
 * 0 against a 0.1 ALGO base): that deficit has to be covered too, or the farm call fails "would result negative".
 */
export async function algoTopUp(algod: Algodv2, passport: Num, need: Num): Promise<bigint> {
  const p = BigInt(passport);
  const ai = await algod.accountInformation(getApplicationAddress(p)).do();
  const cm = await algod
    .getApplicationBoxByName(p, boxName(BOX.committed, 0))
    .do()
    .then((b) => beU(b.value.subarray(0, 8)))
    .catch(() => 0n);
  const want = BigInt(need) + BigInt(ai.minBalance) + cm;
  return want > BigInt(ai.amount) ? want - BigInt(ai.amount) : 0n;
}

/**
 * The FREE ALGO the passport needs before OPTIN: the farm's local state, the `fm` box, and 100,000 per asset
 * opt-in still to make. All but the opt-ins come back on EXIT.
 */
export function joinMinBalance(farm: Pick<FarmInfo, 'localSchema'>, optIns: number): number {
  const local = 100_000 + 28_500 * farm.localSchema.uints + 50_000 * farm.localSchema.bytes;
  return local + FM_BOX_MBR + ASSET_MBR * optIns;
}

/**
 * The assets the passport must be opted into before OPTIN: the stake asset and every reward asset (Alpha: USDC).
 * A Pact exit that owes a reward in an asset the passport lacks reverts, so this is a precondition, not a nicety.
 * ALGO (0) never needs one.
 */
export function requiredAssets(farm: Pick<FarmInfo, 'stakeAsset' | 'rewardAssets'>): bigint[] {
  return [...new Set([farm.stakeAsset, ...farm.rewardAssets])].filter((a) => a !== 0n);
}

// ── builders ────────────────────────────────────────────────────────────────

const MAX_REFS = 8;
const refsOf = (t: { apps: number; assets: number; boxes: number }) => t.apps + t.assets + t.boxes;

interface Parts {
  app: bigint;
  op: FarmOp;
  asset: bigint;
  amount: bigint;
  apps: bigint[];
  assets: bigint[];
  boxes: BoxReference[];
  fee: number;
}

function parts(ctx: PassportCtx, farm: FarmInfo, op: FarmOp, amount: Num, fee?: number): Parts {
  const p = BigInt(ctx.passport);
  const pact = farm.kind === 'pact';
  const rewards = pact ? (op === FOP.CLAIM || op === FOP.EXIT ? farm.rewardAssets : []) : [USDC];
  const asset = op === FOP.ABANDON && !farm.exists ? 0n : farm.stakeAsset;
  const assets = [...new Set([asset, ...rewards])].filter((a) => a !== 0n);
  const boxes: BoxReference[] = [{ appIndex: p, name: boxName(BOX.farm, farm.app) }, { appIndex: p, name: boxName(BOX.committed, asset) }];
  if (asset !== 0n) boxes.push({ appIndex: p, name: boxName(BOX.committed, 0) });
  return {
    app: farm.app,
    op,
    asset,
    amount: BigInt(amount),
    apps: pact ? [farm.app, PACT_VAULT] : [farm.app],
    assets,
    boxes,
    fee: fee ?? farmFee(farm, op),
  };
}

function farmTxn(ctx: PassportCtx, x: Parts, boxes: BoxReference[]): Transaction {
  return makeApplicationNoOpTxnFromObject({
    sender: ctx.owner,
    suggestedParams: flat(ctx.params, x.fee),
    appIndex: BigInt(ctx.passport),
    appArgs: [PASSPORT.farm.getSelector(), u64(x.app), u64(x.op), u64(x.asset), u64(x.amount)],
    note: arc2('farm'),
    foreignApps: x.apps.map(Number),
    ...(x.assets.length ? { foreignAssets: x.assets.map(Number) } : {}),
    ...(boxes.length ? { boxes } : {}),
  });
}

function pingTxn(ctx: PassportCtx, apps: bigint[], boxes: BoxReference[]): Transaction {
  return makeApplicationNoOpTxnFromObject({
    sender: ctx.owner,
    suggestedParams: flat(ctx.params, 1000),
    appIndex: BigInt(ctx.passport),
    appArgs: [PASSPORT.ping.getSelector()],
    note: arc2('ping'),
    ...(apps.length ? { foreignApps: apps.map(Number) } : {}),
    ...(boxes.length ? { boxes } : {}),
  });
}

/**
 * The `farm` calls of one group, plus the `ping` that carries what they can't: for Pact, the Vault and its
 * boxes for every asset the inner calls move (Pact farms are TEAL v11 and see group-level references), and
 * the read budget for the 15,215 B program. References are shared across the group, so passport boxes that
 * don't fit on a `farm` call ride on the ping, and padding goes wherever there is room.
 */
function farmCalls(ctx: PassportCtx, farm: FarmInfo, ops: Parts[], before: Transaction[] = []): Transaction[] {
  const pact = farm.kind === 'pact';
  const vaultBoxes: BoxReference[] = pact
    ? [...new Set([farm.stakeAsset, ...ops.flatMap((o) => (o.op === FOP.CLAIM || o.op === FOP.EXIT ? farm.rewardAssets : []))])].map((a) => ({
        appIndex: PACT_VAULT,
        name: u64(a),
      }))
    : [];
  // Each farm call keeps the boxes that fit beside its apps and assets; the rest go to the ping.
  const spill: BoxReference[] = [];
  const named = new Set<string>();
  const key = (b: BoxReference) => `${b.appIndex}:${hex(b.name)}`;
  const calls = ops.map((o) => {
    const room = MAX_REFS - o.apps.length - o.assets.length;
    const mine: BoxReference[] = [];
    for (const b of o.boxes) {
      if (named.has(key(b))) continue;
      named.add(key(b));
      (mine.length < room ? mine : spill).push(b);
    }
    return { o, mine };
  });
  // Read budget: every real box in the group (the opt-ins before it pad themselves) plus empties. A Pact Vault box
  // is 496 B + an 8 B name, far over the 128 B bound passport boxes are counted at; 2.1.0's slack hid that, 2.1.1's
  // 7,756 B draw doesn't (an ALGO-farm unstake read 8,260 > 8,192 on R2). So each one adds its real size.
  const real = calls.reduce((n, c) => n + c.mine.length, 0) + spill.length + vaultBoxes.length;
  let empties = Math.max(0, boxRefsNeeded(MAX_PROGRAM_OVERFLOW + (PACT_VAULT_BOX_READ - BOX_READ_BOUND) * vaultBoxes.length, real) - real);
  const txns: Transaction[] = [];
  const needPing = pact || spill.length > 0;
  for (const c of calls) {
    const room = MAX_REFS - c.o.apps.length - c.o.assets.length - c.mine.length;
    const pad = needPing ? 0 : Math.min(room, empties);
    empties -= pad;
    txns.push(farmTxn(ctx, c.o, [...c.mine, ...Array.from({ length: pad }, () => EMPTY_BOX)]));
  }
  if (needPing || empties > 0) {
    const pingApps = pact ? [PACT_VAULT] : [];
    const pingBoxes = [...vaultBoxes, ...spill];
    const room = MAX_REFS - pingApps.length - pingBoxes.length;
    if (room < empties) throw new Error(`farm group needs ${empties} more read-budget references than its ping can carry`);
    pingBoxes.push(...Array.from({ length: empties }, () => EMPTY_BOX));
    if (refsOf({ apps: pingApps.length, assets: 0, boxes: pingBoxes.length }) > MAX_REFS) throw new Error('farm ping over 8 references');
    return [pingTxn(ctx, pingApps, pingBoxes), ...before, ...txns];
  }
  return [...before, ...txns];
}

/** One farm op as its own group: `[ping (Pact), farm(op)]`. */
export function farmOp(ctx: PassportCtx, farm: FarmInfo, op: FarmOp, amount: Num = 0, o: { fee?: number } = {}): Group {
  return assignGroupID(farmCalls(ctx, farm, [parts(ctx, farm, op, amount, o.fee)]));
}

/**
 * Join and (optionally) stake: `[ping, optin(each asset still missing), farm(OPTIN), farm(STAKE)]`.
 *
 * `missing` is `requiredAssets(farm)` less what the passport already holds. The passport needs
 * `joinMinBalance(farm, missing.length)` free ALGO, plus `amount` of the stake asset free (ALGO: on top).
 */
export function joinGroup(ctx: PassportCtx, farm: FarmInfo, o: { amount?: Num; missing?: readonly Num[] } = {}): Group {
  const optIns = (o.missing ?? []).map((a) => optIn(ctx, a));
  const ops = [parts(ctx, farm, FOP.OPTIN, 0)];
  if (o.amount !== undefined && BigInt(o.amount) > 0n) ops.push(parts(ctx, farm, FOP.STAKE, o.amount));
  return assignGroupID(farmCalls(ctx, farm, ops, optIns));
}

/** Stake more into a farm already joined. */
export const stakeGroup = (ctx: PassportCtx, farm: FarmInfo, amount: Num): Group => farmOp(ctx, farm, FOP.STAKE, amount);

/**
 * Collect rewards. Alpha's `claim()` REVERTS at 0, so don't offer it when `position(...).claimable[0]` is 0.
 * Pact's `harvest()` is fine at 0. `missing`: reward assets the passport isn't opted into, opted in first —
 * a Pact harvest owing a reward in one of those reverts.
 */
export function claimGroup(ctx: PassportCtx, farm: FarmInfo, o: { missing?: readonly Num[] } = {}): Group {
  const optIns = (o.missing ?? []).map((a) => optIn(ctx, a));
  return assignGroupID(farmCalls(ctx, farm, [parts(ctx, farm, FOP.CLAIM, 0)], optIns));
}

/** Withdraw part of the stake. Pact's `withdraw_stake` never pays rewards; Alpha's `unstake` settles them into `pending`. */
export const unstakeGroup = (ctx: PassportCtx, farm: FarmInfo, amount: Num): Group => farmOp(ctx, farm, FOP.UNSTAKE, amount);

/**
 * Leave a farm completely; the `fm` box and the local-state minimum balance come back.
 *
 *   Alpha  `[farm(UNSTAKE, staked) if staked, farm(CLAIM) if claim, farm(EXIT)]`. `close_out` asserts staked and
 *          pending are both 0, and `claim` reverts at 0 — so pass `claim` from `position` read AFTER accounting
 *          for the unstake (its claimable already includes what the unstake settles). If the claim decision
 *          turns out wrong by a rounding unit, the group fails in simulation; flip `claim` and try again.
 *   Pact   `[ping, optin(missing reward assets), farm(EXIT)]`. `exit_farm` pays the stake and every reward.
 */
export function exitGroup(
  ctx: PassportCtx,
  farm: FarmInfo,
  o: { staked?: Num; claim?: boolean; missing?: readonly Num[] } = {},
): Group {
  if (farm.kind === 'alpha') {
    const ops: Parts[] = [];
    if (o.staked !== undefined && BigInt(o.staked) > 0n) ops.push(parts(ctx, farm, FOP.UNSTAKE, o.staked));
    if (o.claim) ops.push(parts(ctx, farm, FOP.CLAIM, 0));
    ops.push(parts(ctx, farm, FOP.EXIT, 0));
    return assignGroupID(farmCalls(ctx, farm, ops));
  }
  const optIns = (o.missing ?? []).map((a) => optIn(ctx, a));
  return assignGroupID(farmCalls(ctx, farm, [parts(ctx, farm, FOP.EXIT, 0)], optIns));
}

/**
 * LAST RESORT: ClearState the farm and drop `fm`. FORFEITS anything still staked or owed. Offer it only when
 * EXIT fails or the farm app is gone (`exists: false`), behind a double confirmation.
 */
export const abandonGroup = (ctx: PassportCtx, farm: FarmInfo): Group => farmOp(ctx, farm, FOP.ABANDON, 0);

// ── refusals ────────────────────────────────────────────────────────────────

/** The passport's farm refusals, for matching a simulate failure to a sentence. */
export const FARM_REFUSALS: Readonly<Record<string, string>> = {
  'unknown farm op': 'That farm operation does not exist.',
  'not an allowed farm': 'This farm is not on the passport’s allowlist.',
  'already in this farm': 'The passport has already joined this farm.',
  'not in this farm': 'The passport has not joined this farm.',
  'insufficient free balance': 'Not enough free balance in the passport.',
  'exit the farm first': 'Exit every farm before closing the passport.',
  'close every asset first': 'Opt the passport out of every token before closing it.',
};

/** Reverts inside a farm, by the farm's own pc (`inner tx 0 failed … app=<farm>`). */
export const FARM_INNER_PCS: Readonly<Record<FarmKind, Readonly<Record<number, string>>>> = {
  alpha: { 1029: 'Nothing to claim yet.', 1118: 'Unstake everything before leaving the pool.' },
  pact: { 2121: 'Nothing to withdraw.' },
};

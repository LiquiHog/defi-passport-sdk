// 2.1.1 beta: keeper claim / compound for farms (KP_FARM policies), farm_keep's `fkeep` event, and the bundle.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { keeperPolicy, events, programs, abi, lending, strategy, FolksOp } from '../dist/index.js';
import { BOX } from '../dist/constants.js';
import { boxName } from '../dist/encode.js';
import { boxRefsNeeded } from '../dist/pages.js';
import { ctx, hex } from './helpers.ts';

const { BUILDS, MAX_PROGRAM_OVERFLOW } = programs;
const { FarmMode, encodeFarmPolicy, decodeFarmPolicy, setFarmPolicy, clearKeeperPolicy, FARM_POLICY_MBR, farmConverts } = keeperPolicy;
const NOW = 1_800_000_000;
const ALPHA_POOL = 3_078_581_851n, ALPHA = 2_726_252_423n, USDC = 31_566_704n;
const u64At = (b: Uint8Array, o: number) => new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0);
const base = {
  farm: ALPHA_POOL, stakeAsset: ALPHA, rewardAsset: USDC, mode: FarmMode.Compound,
  maxPerAction: 5_000_000n, maxPerPeriod: 5_000_000n, period: 86_400, cooldown: 86_400, minClaim: 250_000n,
  pricesExpire: NOW + 30 * 86_400, refundLeft: 1_000_000, minNum: 97n, minDen: 100n,
};

test('the 2.1.1 beta build is bundled from the bytes keeper pinned (f401d17)', () => {
  const b = BUILDS['beta@2.1.1'];
  assert.equal(b.approval.length, 15_944);
  assert.equal(b.pageHash, 'e4845c4ef105569edc0e2948afa77122cf2d6b437efa1edf4a4548f77e6a77eb');
  assert.equal(b.registry, 'v2');
  assert.equal(b.tier, 'beta');
  assert.deepEqual([...b.clear], [...BUILDS['beta@2.1.0'].clear], 'the same 4 B clear program');
  assert.equal(MAX_PROGRAM_OVERFLOW, 15_944 + 4 - 8_192);
  for (const m of ['bad farm policy', 'bad policy', 'caps required', 'not in this farm', 'not a farm policy', 'no such policy']) {
    assert.ok(Object.values(b.assertMessages).includes(m), `2.1.1 map carries "${m}"`);
  }
  assert.equal(b.assertMessages[7250], 'bad farm policy');
  assert.equal(b.assertMessages[6923], 'caps required');
});

test('encodeFarmPolicy writes the 160 B layout of the brief: kind 3, farm, stake, fee 0, caps, ..., one FREE source', () => {
  const b = encodeFarmPolicy(base, NOW);
  assert.equal(b.length, 160);
  const want = [3n, ALPHA_POOL, ALPHA, 0n, 5_000_000n, 5_000_000n, 86_400n, 86_400n, 250_000n, 1n, BigInt(NOW + 30 * 86_400), 1_000_000n, 0n, 0n, 0n,
    1n, USDC, 0n, 97n, 100n];
  assert.deepEqual(want.map((_, i) => u64At(b, i * 8)), want);
});

test('encodeFarmPolicy matches keeper\'s v211_compound_sim policy() byte for byte', () => {
  // policy(KP_FARM, ALPHA_POOL, ALPHA, 1, 1, src=(SRC_FREE, USDC, 0, 1, 1), expire=ts + 3600), with its defaults.
  const u = (x: bigint | number) => { const o = new Uint8Array(8); new DataView(o.buffer).setBigUint64(0, BigInt(x)); return o; };
  const ts = NOW;
  const py = [3, ALPHA_POOL, ALPHA, 0, 10n ** 15n, 10n ** 15n, 86_400, 3_600, 1, 1, ts + 3600, 1_000_000, 0, 0, 0, 1, USDC, 0, 1, 1].map(u);
  const mine = encodeFarmPolicy({ farm: ALPHA_POOL, stakeAsset: ALPHA, rewardAsset: USDC, mode: FarmMode.Compound,
    maxPerAction: 10n ** 15n, maxPerPeriod: 10n ** 15n, period: 86_400, cooldown: 3_600, minClaim: 1,
    pricesExpire: ts + 3600, refundLeft: 1_000_000, minNum: 1, minDen: 1 }, NOW);
  assert.equal(hex(mine), py.map(hex).join(''));
});

test('a minimum price is needed only to compound a reward that is not the stake asset', () => {
  assert.ok(farmConverts(base));
  assert.ok(!farmConverts({ ...base, mode: FarmMode.Claim }), 'claim-only converts nothing');
  assert.ok(!farmConverts({ ...base, stakeAsset: 0, rewardAsset: 0 }), 'a Pact ALGO farm restakes the claim');
  assert.throws(() => encodeFarmPolicy({ ...base, minNum: 0 }, NOW), /minimum price/);
  assert.throws(() => encodeFarmPolicy({ ...base, pricesExpire: NOW }, NOW), /expire in the future/);
  // Claim-only and same-asset compounds encode 0/0, whatever was passed.
  const claim = encodeFarmPolicy({ ...base, mode: FarmMode.Claim, pricesExpire: 0 }, NOW);
  assert.equal(u64At(claim, 144), 0n);
  assert.equal(u64At(claim, 152), 0n);
  assert.equal(u64At(claim, 72), 0n);
});

test('encodeFarmPolicy refuses what the contract refuses, with its words', () => {
  assert.throws(() => encodeFarmPolicy({ ...base, maxPerAction: 0 }, NOW), /caps required/);
  assert.throws(() => encodeFarmPolicy({ ...base, maxPerPeriod: 0 }, NOW), /caps required/);
  assert.throws(() => encodeFarmPolicy({ ...base, cooldown: 0 }, NOW), /period and cooldown/);
  assert.throws(() => encodeFarmPolicy({ ...base, minClaim: 0 }, NOW), /minimum claim/);
  assert.throws(() => encodeFarmPolicy({ ...base, mode: 2 as never }, NOW), /mode/);
  assert.throws(() => encodeFarmPolicy({ ...base, refundLeft: 999_999 }, NOW), /refund budget/);
  assert.throws(() => encodeFarmPolicy({ ...base, refundLeft: 10_000_001 }, NOW), /refund budget/);
});

test('decodeFarmPolicy reads back what was written, and nothing else', () => {
  const d = decodeFarmPolicy(encodeFarmPolicy(base, NOW))!;
  assert.equal(d.farm, ALPHA_POOL);
  assert.equal(d.stakeAsset, ALPHA);
  assert.equal(d.rewardAsset, USDC);
  assert.equal(d.mode, FarmMode.Compound);
  assert.equal(d.minClaim, 250_000n);
  assert.equal(d.minNum, 97n);
  assert.equal(d.used, 0n);
  assert.equal(decodeFarmPolicy(new Uint8Array(160)), null, 'kind 0 is not a farm policy');
  assert.equal(decodeFarmPolicy(new Uint8Array(200)), null);
});

test('setFarmPolicy names kp+pid, fm+farm, cm+0 and the registry; the policy box costs 70,500 µALGO', () => {
  const t = setFarmPolicy(ctx, 7, base);
  const call = t.applicationCall!;
  assert.equal(hex(call.appArgs[0]!), hex(abi.PASSPORT.set_keeper_policy.getSelector()));
  const names = call.boxes.filter((b) => b.name.length).map((b) => hex(b.name));
  assert.deepEqual(names, [hex(boxName('kp', 7)), hex(boxName(BOX.farm, ALPHA_POOL)), hex(boxName(BOX.committed, 0))]);
  assert.ok(call.boxes.length >= boxRefsNeeded(MAX_PROGRAM_OVERFLOW, 3), 'padded to the read budget');
  assert.deepEqual(call.foreignApps.map(BigInt), [BigInt(ctx.registry)]);
  assert.equal(FARM_POLICY_MBR, 70_500n);
  assert.doesNotThrow(() => algosdk.encodeUnsignedTransaction(t));
  const c = clearKeeperPolicy(ctx, 7).applicationCall!;
  assert.equal(hex(c.appArgs[0]!), hex(abi.PASSPORT.clear_keeper_policy.getSelector()));
});

test('fkeep decodes: pid, app, got, fee, spend, staked, refund (61 B)', () => {
  const u = (x: number) => { const o = new Uint8Array(8); new DataView(o.buffer).setBigUint64(0, BigInt(x)); return o; };
  const log = new Uint8Array([...new TextEncoder().encode('fkeep'), ...[3, 3_078_581_851, 1_000, 1, 990, 41_000, 29_000].flatMap((x) => [...u(x)])]);
  assert.equal(log.length, 61);
  const e = events.decodeEvent(log)!;
  assert.equal(e.tag, 'fkeep');
  assert.deepEqual(e.fields, { pid: 3n, app: 3_078_581_851n, got: 1_000n, fee: 1n, spend: 990n, staked: 41_000n, refund: 29_000n });
});

test('groups that name four real boxes carry the fifth reference 2.1.1 needs', () => {
  const refs = (g: algosdk.Transaction[]) => g.reduce((n, t) => n + (t.applicationCall?.boxes.length ?? 0), 0);
  const realCount = (g: algosdk.Transaction[]) => g.reduce((n, t) => n + (t.applicationCall?.boxes.filter((b) => b.name.length).length ?? 0), 0);
  const close = strategy.closeStrategyGroup(ctx, { sid: 7, ruleIds: [], assets: [] });
  assert.equal(realCount(close), 4);
  assert.ok(refs(close) >= boxRefsNeeded(MAX_PROGRAM_OVERFLOW, 4));
  // A repay in ALGO: s, sr, fl, cm+0 and nothing on the ledger ping.
  const repay = lending.addLendRule(ctx, { sid: 7, nextRule: 0, loanId: 8, op: FolksOp.Repay, pool: 971368268, batch: 1_000, interval: 60,
    maxTotal: 0, minCb: 0, boundsExpire: 0, underlying: 0, earmark: 1_000 }).txns;
  assert.equal(realCount(repay), 4);
  assert.ok(refs(repay) >= boxRefsNeeded(MAX_PROGRAM_OVERFLOW, 4));
  for (const t of [...close, ...repay]) assert.doesNotThrow(() => algosdk.encodeUnsignedTransaction(t));
});

test('encodeFarmPolicy matches keeper\'s v211_compound_prove vectors (a) Alpha compound and (b) Pact ALGO claim-only', () => {
  const a = encodeFarmPolicy({ farm: 3_626_756_314n, stakeAsset: ALPHA, rewardAsset: USDC, mode: FarmMode.Compound, minClaim: 50_000,
    maxPerAction: 250_000, maxPerPeriod: 250_000, period: 86_400, cooldown: 86_400, pricesExpire: 1_767_225_600, refundLeft: 1_000_000,
    minNum: 119_752_999, minDen: 5_000_000 }, 1_700_000_000); // the hex carries 119,752,999 (0x7234927); the message said 119,753,000
  assert.equal(hex(a), '000000000000000300000000d82be8da00000000a27f4f870000000000000000000000000003d090000000000003d09000000000000151800000000000015180000000000000c3500000000000000001000000006955b90000000000000f424000000000000000000000000000000000000000000000000000000000000000010000000001e1ab700000000000000000000000000723492700000000004c4b40');
  const b = encodeFarmPolicy({ farm: 3_739_167_588n, stakeAsset: 0, rewardAsset: 0, mode: FarmMode.Claim, minClaim: 100_000,
    maxPerAction: 1_000_000, maxPerPeriod: 1_000_000, period: 86_400, cooldown: 86_400, pricesExpire: 0, refundLeft: 1_000_000 });
  assert.equal(hex(b), '000000000000000300000000dedf2b640000000000000000000000000000000000000000000f424000000000000f42400000000000015180000000000001518000000000000186a00000000000000000000000000000000000000000000f424000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000');
});

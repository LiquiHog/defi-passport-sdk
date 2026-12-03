/** v2.0 keeper permissions, the HOG stake, the 128 B balancer tail and the C3 refund-reserve refs (0.8.0). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { keeperPolicy as kp, abi, strategy } from '../dist/index.js';
import { balTail, boxName } from '../dist/encode.js';
import { BOX } from '../dist/constants.js';
import { ctx, hex } from './helpers.ts';

const u = (b: Uint8Array, off: number) => algosdk.bytesToBigInt(b.slice(off, off + 8));
const NOW = 1_800_000_000;

test('the default gas policy encodes to 160 B: header then one FREE ALGO source', () => {
  const b = kp.encodePolicy(kp.defaultGasPolicy(), NOW);
  assert.equal(b.length, 120 + 40);
  assert.deepEqual([0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88].map((o) => u(b, o)), [1n, 0n, 0n, 0n, 1_000_000n, 3_000_000n, 86_400n, 3_600n, 500_000n, 1_500_000n, 0n, 1_000_000n]);
  assert.deepEqual([96, 104, 112].map((o) => u(b, o)), [0n, 0n, 0n], 'runtime sent as zeros');
  assert.deepEqual([120, 128, 136, 144, 152].map((o) => u(b, o)), [1n, 0n, 0n, 0n, 0n]);
});

test('the contract\'s refusals, as sentences before signing', () => {
  const g = kp.defaultGasPolicy();
  assert.throws(() => kp.encodePolicy({ ...g, maxPerAction: 0 }, NOW), /caps required/);
  assert.throws(() => kp.encodePolicy({ ...g, cooldown: 0 }, NOW), /period and cooldown required/);
  assert.throws(() => kp.encodePolicy({ ...g, refundLeft: 10_000_001 }, NOW), /refund budget 1..10 ALGO/);
  assert.throws(() => kp.encodePolicy({ ...g, target: 500_000 }, NOW), /gas target must exceed trigger$/);
  assert.throws(() => kp.encodePolicy({ ...g, target: 772_000 }, NOW), /more than one refund/, 'a gap of exactly 272,000 is refused');
  assert.doesNotThrow(() => kp.encodePolicy({ ...g, target: 772_001 }, NOW));
  assert.throws(() => kp.encodePolicy({ ...g, sources: Array(5).fill(g.sources[0]) }, NOW), /at most 4 sources/);
  const r = kp.defaultRescuePolicy({ lendSid: 7, repayRule: (1n << 63n) | 1n, debtAsset: 31566704, debtCap: 1_000_000 });
  assert.throws(() => kp.encodePolicy({ ...r, target: 7_000 }, NOW), /target < trigger < 10,000/);
  const converting = { ...r, sources: [{ kind: kp.SourceKind.Free, sid: 0, asset: 0 }] };
  assert.throws(() => kp.encodePolicy(converting, NOW), /converting source needs a minimum price/);
  assert.throws(() => kp.encodePolicy({ ...converting, sources: [{ ...converting.sources[0]!, minNum: 1, minDen: 5 }] }, NOW), /expire in the future/);
  assert.doesNotThrow(() => kp.encodePolicy({ ...converting, pricesExpire: NOW + 86_400, sources: [{ ...converting.sources[0]!, minNum: 1, minDen: 5 }] }, NOW));
});

test('the default rescue: 25% / 50% of the borrow cap, 70% → 55%, cooldown 600', () => {
  const r = kp.defaultRescuePolicy({ lendSid: 7, repayRule: 9, debtAsset: 31566704, debtCap: 1_000_000 });
  assert.equal(r.maxPerAction, 250_000n);
  assert.equal(r.maxPerPeriod, 500_000n);
  assert.deepEqual([r.trigger, r.target, r.cooldown], [7_000, 5_500, 600]);
  assert.throws(() => kp.defaultRescuePolicy({ lendSid: 7, repayRule: 9, debtAsset: 1, debtCap: 3 }), /above 0/);
  assert.equal(kp.rescueSourcesTooSmall(1_000_000, 99_999), true);
  assert.equal(kp.rescueSourcesTooSmall(1_000_000, 100_000), false);
});

test('setKeeperPolicy names kp+pid, cm+0, the registry, and the rescue destination', () => {
  const r = kp.defaultRescuePolicy({ lendSid: 7, repayRule: 9, debtAsset: 31566704, debtCap: 1_000_000 });
  const t = kp.setKeeperPolicy(ctx, 2, r);
  assert.equal(hex(t.applicationCall!.appArgs[0]!), hex(abi.PASSPORT.set_keeper_policy.getSelector()));
  const real = (t.applicationCall?.boxes ?? []).filter((b) => b.name.length).map((b) => hex(b.name)).sort();
  assert.deepEqual(real, [boxName('kp', 2), boxName(BOX.committed, 0), boxName(BOX.strategy, 7), boxName(BOX.rule, 7, 9)].map(hex).sort());
  assert.deepEqual((t.applicationCall?.foreignApps ?? []).map(Number), [1]);
});

test('router auto-update, clear, and the HOG stake', () => {
  assert.equal(hex(kp.setRouterAuto(ctx, true).applicationCall!.appArgs[1]!), '0000000000000001');
  assert.equal(hex(kp.setRouterAuto(ctx, false).applicationCall!.appArgs[1]!), '0000000000000000');
  assert.equal(hex(kp.clearKeeperPolicy(ctx, 2).applicationCall!.appArgs[0]!), hex(abi.PASSPORT.clear_keeper_policy.getSelector()));
  const s = kp.stakeHog(ctx, 100_000_000);
  assert.deepEqual((s.applicationCall?.foreignAssets ?? []).map(Number), [3178895177]);
  const real = (s.applicationCall?.boxes ?? []).filter((b) => b.name.length).map((b) => hex(b.name)).sort();
  assert.deepEqual(real, [boxName(BOX.committed, 3178895177), boxName(BOX.committed, 0)].map(hex).sort());
  assert.throws(() => kp.unstakeHog(ctx, 0), /positive/);
});

test('C2: the 2.x balancer tail is 128 B with lo_num/lo_den, always sent, below the ceiling', () => {
  const base = { target: 5000, bandBps: 500, buyNum: 10, buyDen: 1, sellNum: 9, sellDen: 1, boundsExpire: NOW + 86_400 };
  assert.equal(balTail(base).length, 112);
  const wide = balTail({ ...base, wide: true });
  assert.equal(wide.length, 128);
  assert.deepEqual([u(wide, 112), u(wide, 120)], [0n, 0n]);
  const lo = balTail({ ...base, wide: true, lowestBuy: { num: 8, den: 1 } });
  assert.deepEqual([u(lo, 112), u(lo, 120)], [8n, 1n]);
  assert.throws(() => balTail({ ...base, wide: true, lowestBuy: { num: 10, den: 1 } }), /below the buy ceiling/);
  assert.throws(() => balTail({ ...base, lowestBuy: { num: 8, den: 1 } }), /128 B/);
});

test('C3: the refund-reserve ping names p+0, and the elected gas asset\'s p box', () => {
  const real = (t: algosdk.Transaction) => (t.applicationCall?.boxes ?? []).map((b) => hex(b.name)).sort();
  assert.deepEqual(real(strategy.refundReserveRefs(ctx)), [hex(boxName(BOX.position, 0))]);
  assert.deepEqual(real(strategy.refundReserveRefs(ctx, 3178895177)), [boxName(BOX.position, 0), boxName(BOX.position, 3178895177)].map(hex).sort());
});

test('a one-source policy box adds 70,500 µALGO of min-balance', () => {
  assert.equal(kp.policyMinBalance(1), 70_500n);
  assert.equal(kp.policyMinBalance(4), 118_500n);
});

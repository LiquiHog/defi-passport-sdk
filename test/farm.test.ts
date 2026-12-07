/** 2.1.0 beta farms (0.9.0): parsing, positions, fees, and the groups' resource layout. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { farm, abi, events, programs, pages } from '../dist/index.js';
const { BUILDS } = programs;
import { PASSPORT, ctx, hex } from './helpers.ts';

const { FOP } = farm;
const enc = (s: string) => new TextEncoder().encode(s);
const u64 = (n: bigint) => algosdk.bigIntToBytes(n, 8);
const arr = (xs: bigint[]) => { const b = new Uint8Array(2 + 8 * xs.length); b[1] = xs.length; xs.forEach((x, i) => b.set(u64(x), 2 + 8 * i)); return b; };

const NOW = 1_796_500_000;
const ALPHA_POOL = 3626756314n, ALPHA = 2726252423n, USDC = 31566704n;
const LP_FARM = 3737018430n, LP = 3662410377n, POW = 2994233666n, VAULT = 3656084807n;

// Live globals (2026-12-05), trimmed to what the code reads.
const alpha = farm.parseFarm(ALPHA_POOL, {
  creator: algosdk.encodeAddress(new Uint8Array(32).fill(7)),
  globals: { alpha_asset_id: ALPHA, reward_asset_id: USDC, is_setup: 1n, total_staked: 119977020875206n, acc_reward_per_share: new Uint8Array([0x36, 0xb5, 0xe3, 0xcb]) },
  localSchema: { uints: 2, bytes: 1 },
}, NOW);
const pactG = {
  i: 1n, bootstrapped: 1n, restricted: 0n, paid_until: 1796882941n, end_time: 0n, start_time: 1791698912n,
  last_update: 1796494880n, duration: 2592000n, total_staked: 174522962641n, total_rewards: 440777089972n,
  rewards_per_stake: 141588752019n, max_rate: 77623636608n, min_rate: 0n,
  input_assets: arr([LP]), output_assets: arr([POW]), output_weights: arr([1n]),
};
const pact = farm.parseFarm(LP_FARM, { creator: farm.PACT_FACTORY_ACCOUNT, globals: pactG, localSchema: { uints: 3, bytes: 1 } }, NOW);
const pact2 = farm.parseFarm(3767131033n, {
  creator: farm.PACT_FACTORY_ACCOUNT,
  globals: { ...pactG, input_assets: arr([3684485531n]), output_assets: arr([393537671n, POW]), output_weights: arr([1n, 1n]) },
  localSchema: { uints: 3, bytes: 1 },
}, NOW);
const algoFarm = farm.parseFarm(3739167588n, {
  creator: farm.PACT_FACTORY_ACCOUNT,
  globals: { ...pactG, input_assets: arr([0n]), output_assets: arr([0n]), output_weights: arr([1n]) },
  localSchema: { uints: 3, bytes: 1 },
}, NOW);

const refs = (t: algosdk.Transaction) => {
  const a = t.applicationCall!;
  return a.foreignApps.length + a.foreignAssets.length + a.accounts.length + a.boxes.length;
};
const isFarm = (t: algosdk.Transaction) => hex(t.applicationCall?.appArgs[0] ?? new Uint8Array()) === hex(abi.PASSPORT.farm.getSelector());
const isPing = (t: algosdk.Transaction) => hex(t.applicationCall?.appArgs[0] ?? new Uint8Array()) === hex(abi.PASSPORT.ping.getSelector());
const boxNames = (g: algosdk.Transaction[]) => g.flatMap((t) => t.applicationCall?.boxes ?? []).filter((b) => b.name.length).map((b) => `${b.appIndex}:${hex(b.name)}`);
const empties = (g: algosdk.Transaction[]) => g.flatMap((t) => t.applicationCall?.boxes ?? []).filter((b) => b.name.length === 0).length;

test('the 2.1.0 beta build is bundled from the pinned bytes', () => {
  const b = BUILDS['beta@2.1.0'];
  assert.equal(b.approval.length, 15_215);
  assert.equal(b.pageHash, '2a559a40ae722461c9762c5924055e9367a3a51c5e8619f1bf2fbbfa8f109a2a');
  assert.equal(b.registry, 'v2');
  assert.equal(b.tier, 'beta');
  assert.deepEqual([...b.clear], [...BUILDS['stable@2.0.0'].clear], 'the same 4 B clear program');
  for (const m of ['not an allowed farm', 'already in this farm', 'not in this farm', 'exit the farm first', 'close every asset first', 'unknown farm op']) {
    assert.ok(Object.values(b.assertMessages).includes(m), `2.1.0 map carries "${m}"`);
  }
});

test('parseFarm: Alpha pools by the compiled list, Pact by factory account and template', () => {
  assert.equal(alpha.kind, 'alpha');
  assert.ok(alpha.allowed && alpha.live);
  assert.equal(alpha.stakeAsset, ALPHA);
  assert.deepEqual(alpha.rewardAssets, [USDC]);
  assert.equal(pact.kind, 'pact');
  assert.ok(pact.allowed && pact.live);
  assert.equal(pact.stakeAsset, LP);
  assert.deepEqual(pact.rewardAssets, [POW]);
  assert.deepEqual(pact2.rewardAssets, [393537671n, POW]);
  assert.equal(algoFarm.stakeAsset, 0n);

  const pool = farm.parseFarm(3764898004n, { creator: farm.PACT_FACTORY_ACCOUNT, globals: { ...pactG, i: 2n }, localSchema: { uints: 3, bytes: 1 } }, NOW);
  assert.equal(pool.allowed, false);
  assert.equal(pool.refusal, 'not an allowed farm');
  const stranger = farm.parseFarm(3999n, { creator: algosdk.encodeAddress(new Uint8Array(32).fill(1)), globals: pactG, localSchema: { uints: 3, bytes: 1 } }, NOW);
  assert.equal(stranger.allowed, false);
  const restricted = farm.parseFarm(4000n, { creator: farm.PACT_FACTORY_ACCOUNT, globals: { ...pactG, restricted: 1n }, localSchema: { uints: 3, bytes: 1 } }, NOW);
  assert.equal(restricted.allowed, false);
  const lapsed = farm.parseFarm(LP_FARM, { creator: farm.PACT_FACTORY_ACCOUNT, globals: pactG, localSchema: { uints: 3, bytes: 1 } }, 1796882941 + 1);
  assert.ok(lapsed.allowed && !lapsed.live, 'past paid_until: still allowed, not live');
  const gone = farm.parseFarm(LP_FARM, null);
  assert.ok(!gone.exists && !gone.allowed);
});

test('the factory account is the one the passport compares against', () => {
  assert.equal(farm.PACT_FACTORY_ACCOUNT, 'H2XDAFUDTEPTN24HNUAZI6RCKQ2KDIIO45U767FEHGSGSEGCWWOK4QEIXM');
});

test('minimum balance before OPTIN: local state + fm box + 100,000 per opt-in', () => {
  assert.equal(farm.joinMinBalance(pact, 0), 235_500 + 6_500, 'the design doc’s 235,500 for a Pact farm');
  assert.equal(farm.joinMinBalance(alpha, 2), 100_000 + 2 * 28_500 + 50_000 + 6_500 + 200_000);
  assert.deepEqual(farm.requiredAssets(alpha), [ALPHA, USDC]);
  assert.deepEqual(farm.requiredAssets(pact), [LP, POW]);
  assert.deepEqual(farm.requiredAssets(algoFarm), [], 'ALGO never needs an opt-in');
});

test('fees match the proven simulations; Pact scales with reward assets', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((op) => farm.farmFee(alpha, op as never)), [2000, 3000, 3000, 3000, 2000, 2000]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((op) => farm.farmFee(pact, op as never)), [2000, 4000, 4000, 4000, 6000, 2000]);
  assert.equal(farm.farmFee(pact2, FOP.CLAIM), 6000, 'two rewards: 1 + 1 + 2×2');
  assert.equal(farm.farmFee(pact2, FOP.EXIT), 8000, 'stake and two rewards: 1 + 1 + 2×3');
});

test('Alpha op: one call naming the pool, stake asset and USDC, fm + cm boxes, and the read budget', () => {
  const g = farm.farmOp(ctx, alpha, FOP.STAKE, 1000n);
  assert.equal(g.length, 1);
  const t = g[0]!;
  assert.ok(isFarm(t));
  const a = t.applicationCall!;
  assert.deepEqual(a.appArgs.slice(1).map(hex), [u64(ALPHA_POOL), u64(1n), u64(ALPHA), u64(1000n)].map(hex));
  assert.deepEqual(a.foreignApps, [ALPHA_POOL]);
  assert.deepEqual([...a.foreignAssets].sort(), [USDC, ALPHA].sort());
  assert.deepEqual(boxNames(g), [`${PASSPORT}:${hex(enc('fm'))}${hex(u64(ALPHA_POOL))}`, `${PASSPORT}:${hex(enc('cm'))}${hex(u64(ALPHA))}`, `${PASSPORT}:${hex(enc('cm'))}${hex(u64(0n))}`]);
  assert.equal(empties(g), pages.boxRefsNeeded(programs.MAX_PROGRAM_OVERFLOW, 3) - 3);
  assert.equal(t.fee, 3000n);
  assert.ok(refs(t) <= 8);
});

test('Pact op: a ping names the Vault and its boxes, the farm call names farm + Vault', () => {
  const g = farm.claimGroup(ctx, pact);
  assert.equal(g.length, 2);
  assert.ok(isPing(g[0]!));
  assert.deepEqual(g[0]!.applicationCall!.foreignApps, [VAULT]);
  const vb = g[0]!.applicationCall!.boxes.filter((b) => b.name.length).map((b) => `${b.appIndex}:${hex(b.name)}`);
  assert.deepEqual(vb, [`${VAULT}:${hex(u64(LP))}`, `${VAULT}:${hex(u64(POW))}`]);
  const t = g[1]!;
  assert.ok(isFarm(t));
  assert.deepEqual(t.applicationCall!.foreignApps, [LP_FARM, VAULT]);
  assert.deepEqual([...t.applicationCall!.foreignAssets].sort(), [LP, POW].sort());
  assert.equal(t.fee, 4000n);
  const real = boxNames(g).length;
  assert.ok(real + empties(g) >= pages.boxRefsNeeded(programs.MAX_PROGRAM_OVERFLOW, real), 'the group meets the read budget');
  for (const x of g) assert.ok(refs(x) <= 8);
  assert.equal(new Set(g.map((x) => hex(x.group!))).size, 1);
});

test('Pact ALGO farm: Vault box itob(0), no foreign asset, cm+0 once', () => {
  const g = farm.farmOp(ctx, algoFarm, FOP.STAKE, 1_000_000n);
  const t = g.find(isFarm)!;
  assert.deepEqual(t.applicationCall!.foreignAssets, []);
  assert.deepEqual(boxNames(g).filter((n) => n.startsWith(`${VAULT}:`)), [`${VAULT}:${hex(u64(0n))}`]);
  assert.equal(boxNames(g).filter((n) => n.endsWith(hex(enc('cm')) + hex(u64(0n)))).length, 1);
});

test('join: [ping, optin(missing)…, farm(OPTIN), farm(STAKE)] in one group, under 8 references each', () => {
  const g = farm.joinGroup(ctx, pact2, { amount: 5n, missing: [3684485531n, 393537671n, POW] });
  assert.equal(g.length, 6);
  assert.ok(isPing(g[0]!));
  assert.deepEqual(g.slice(1, 4).map((t) => hex(t.applicationCall!.appArgs[0]!)), Array(3).fill(hex(abi.PASSPORT.optin.getSelector())));
  assert.deepEqual(g.slice(4).map((t) => Number(algosdk.bytesToBigInt(t.applicationCall!.appArgs[2]!))), [FOP.OPTIN, FOP.STAKE]);
  for (const x of g) assert.ok(refs(x) <= 8, `${refs(x)} references`);
  const alphaJoin = farm.joinGroup(ctx, alpha, { amount: 1n });
  assert.equal(alphaJoin.length, 2, 'Alpha needs no ping');
});

test('Alpha exit: unstake, claim only when asked, then close out', () => {
  const ops = (g: algosdk.Transaction[]) => g.filter(isFarm).map((t) => Number(algosdk.bytesToBigInt(t.applicationCall!.appArgs[2]!)));
  assert.deepEqual(ops(farm.exitGroup(ctx, alpha, { staked: 10n, claim: true })), [FOP.UNSTAKE, FOP.CLAIM, FOP.EXIT]);
  assert.deepEqual(ops(farm.exitGroup(ctx, alpha, { staked: 10n })), [FOP.UNSTAKE, FOP.EXIT]);
  assert.deepEqual(ops(farm.exitGroup(ctx, alpha, {})), [FOP.EXIT]);
  const g = farm.exitGroup(ctx, alpha, { staked: 10n, claim: true });
  assert.equal(new Set(boxNames(g)).size, boxNames(g).length, 'each box named once across the group');
});

test('Pact exit: optins for missing rewards first, then exit_farm with every reward asset named', () => {
  const g = farm.exitGroup(ctx, pact2, { missing: [393537671n] });
  assert.ok(isPing(g[0]!));
  assert.equal(hex(g[1]!.applicationCall!.appArgs[0]!), hex(abi.PASSPORT.optin.getSelector()));
  const t = g.find(isFarm)!;
  assert.equal(t.fee, 8000n);
  for (const x of g) assert.ok(refs(x) <= 8, `${refs(x)} references`);
  const all = new Set(g.flatMap((x) => x.applicationCall!.foreignAssets));
  for (const a of [3684485531n, 393537671n, POW]) assert.ok(all.has(a), `${a} named`);
});

test('abandon on a deleted farm names asset 0 and no stake asset', () => {
  const gone = { ...pact, exists: false };
  const t = farm.abandonGroup(ctx, gone).find(isFarm)!;
  assert.equal(algosdk.bytesToBigInt(t.applicationCall!.appArgs[3]!), 0n);
  assert.equal(t.fee, 2000n);
});

test('positions: Alpha claimable from the accumulator, Pact from the drip', () => {
  const a = farm.positionFrom(alpha, { staked: 85_590_000n, pending: 3n, acc_snapshot: new Uint8Array([0x36, 0xb5, 0xe3, 0x00]) }, NOW);
  assert.equal(a.staked, 85_590_000n);
  assert.equal(a.claimable[0], 3n + (85_590_000n * 0xcbn) / 10n ** 12n);
  const p = farm.positionFrom(pact, { staked: 18_114_998_925n, rewards: 0n, rewards_per_stake_paid: 138_410_786_096n }, NOW);
  const rps = farm.pactRewardsPerStake(pactG, NOW);
  assert.ok(rps > pactG.rewards_per_stake, 'accrues since last_update');
  assert.equal(p.claimable[0], ((rps - 138_410_786_096n) * 18_114_998_925n) / 10_000_000_000n);
  assert.equal(farm.pactRewardsPerStake(pactG, Number(pactG.last_update)), pactG.rewards_per_stake, 'no time, no accrual');
});

test('joinedFarms reads fm boxes; the farm event decodes', () => {
  const m = new Map<string, Uint8Array>([
    [hex(enc('fm')) + hex(u64(LP_FARM)), new Uint8Array()],
    [hex(enc('cm')) + hex(u64(0n)), u64(0n)],
    [hex(enc('fm')) + hex(u64(ALPHA_POOL)), new Uint8Array()],
  ]);
  assert.deepEqual(farm.joinedFarms(m), [ALPHA_POOL, LP_FARM]);
  const log = new Uint8Array([...enc('farm'), ...u64(LP_FARM), ...u64(1n), ...u64(42n)]);
  const e = events.decodeEvent(log)!;
  assert.equal(e.tag, 'farm');
  assert.deepEqual([e.fields.app, e.fields.fop, e.fields.amount], [LP_FARM, 1n, 42n]);
});

test('u64s reads Pact’s length-prefixed arrays', () => {
  assert.deepEqual(farm.u64s(arr([1n, 2n, 3n])), [1n, 2n, 3n]);
  assert.deepEqual(farm.u64s(undefined), []);
});

test('Pact groups budget each Vault box at its real 504 B read, so an ALGO-farm unstake meets 2.1.1 (8,260 > 8,192 on R2)', () => {
  for (const g of [farm.unstakeGroup(ctx, algoFarm, 500_000n), farm.claimGroup(ctx, pact), farm.exitGroup(ctx, algoFarm, {})]) {
    const all = g.flatMap((t) => t.applicationCall?.boxes ?? []);
    const vault = all.filter((b) => b.name.length && BigInt(b.appIndex) === VAULT).length;
    const passportBoxes = all.filter((b) => b.name.length && BigInt(b.appIndex) !== VAULT).length;
    const read = programs.MAX_PROGRAM_OVERFLOW + 128 * passportBoxes + farm.PACT_VAULT_BOX_READ * vault;
    assert.ok(vault >= 1);
    assert.ok(all.length * 2048 >= read, `${all.length} refs buy ${all.length * 2048} B for a ${read} B read`);
    for (const x of g) assert.ok(refs(x) <= 8);
  }
});

test('pactDailyRewards: the farm rate (rewards left over the duration, within min/max) for a day; 0 when nothing is staked or paid out', () => {
  const g = pact.globals as Record<string, bigint>;
  const d = farm.pactDailyRewards(pact, NOW);
  assert.equal(d.length, pact.rewardWeights.length);
  let rate = (g.total_rewards! * 10_000_000_000n) / g.duration!;
  const per = (rate * 1_000_000n) / g.total_staked!;
  if (g.max_rate && per > g.max_rate) rate = (g.max_rate * g.total_staked!) / 1_000_000n;
  assert.equal(d[0], ((rate * 86_400n) / 10_000_000_000n) * pact.rewardWeights[0]!);
  assert.deepEqual(farm.pactDailyRewards({ ...pact, globals: { ...pact.globals, total_staked: 0n } }, NOW), pact.rewardWeights.map(() => 0n));
  assert.deepEqual(farm.pactDailyRewards({ ...pact, globals: { ...pact.globals, paid_until: BigInt(NOW) } }, NOW), pact.rewardWeights.map(() => 0n));
  assert.equal(farm.ALPHA_SCALE, 10n ** 12n);
});

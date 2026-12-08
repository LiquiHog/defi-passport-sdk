/**
 * Smart Wallet builders against the contracts team's reference, smartwallet.py.
 *
 * test/fixtures/smart-wallet.json is what that reference produced for fixed inputs
 * (scripts/smart-wallet-fixtures.py). Boxes, names, the open_strategy note, wallet state and costs must match EXACTLY.
 * Groups must match transaction for transaction (type, sender, receiver, amount, asset, app, arguments, foreign apps
 * and assets, fee), with these deliberate differences, each checked rather than skipped:
 *   - the SDK's ARC-2 method labels on calls and `deposit` notes on transfers (only open_strategy's note is compared);
 *   - read-budget padding (empty references) and the C3 gas-reserve `ping` the SDK adds, so every box the reference
 *     names must be named SOMEWHERE in the SDK's group (references are shared group-wide), except `fl`+sid on
 *     add_rule, which only a Folks strategy reads;
 *   - close_strategy's fee: the SDK's is at least the reference's.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Transaction } from 'algosdk';
import { smartWallet as sw, abi } from '../dist/index.js';
import { PARAMS, hex } from './helpers.ts';

const F = JSON.parse(readFileSync(new URL('./fixtures/smart-wallet.json', import.meta.url), 'utf8'));
const OWNER: string = F.owner;
const C = { algod: null as never, registry: 3797278820, params: PARAMS, owner: OWNER };
const USDC_ALGO = { base: 31566704, baseDecimals: 6, quote: 0, quoteDecimals: 6, baseSymbol: 'USDC', quoteSymbol: 'ALGO' };
const ODD = { base: 1234567, baseDecimals: 8, quote: 31566704, quoteDecimals: 6, quoteSymbol: 'USDC' };
const NOW: number = F.now, END: number = F.end;

const boxes: Record<string, ReturnType<typeof sw.limitBox>> = {
  limitBuy: sw.limitBox(USDC_ALGO, 'buy', 300_000, '5.123456', END, NOW),
  limitSell: sw.limitBox(ODD, 'sell', 12_345_678, '0.012345678', END, NOW),
  limitWhole: sw.limitBox(USDC_ALGO, 'buy', 1_000_003, '4.7', END, NOW, { partial: false }),
  dcaBuy: sw.dcaBox(USDC_ALGO, 'buy', 600_000, '5.25', NOW + 12 * 3600 + 59, NOW, { farPrice: '4.9' }),
  dcaSell: sw.dcaBox(ODD, 'sell', 9_999_999, '0.0125', NOW + 5 * 600, NOW, { buys: 5 }),
  limitSellUsdc: sw.limitBox(USDC_ALGO, 'sell', 5_000_000, '5.5', END, NOW),
};

const big = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [BigInt(k), BigInt(v)]));
function stateFrom(s: any): sw.WalletState {
  return {
    app: BigInt(s.app), algo: BigInt(s.algo), minBalance: BigInt(s.minBalance), committed: big(s.committed),
    cmBoxes: new Set(s.cmBoxes.map(BigInt)), opted: new Set(s.opted.map(BigInt)), assets: big(s.assets),
    gasLocked: BigInt(s.gasLocked), hasGasBox: s.hasGasBox, nextSid: BigInt(s.nextSid), routerAuto: s.routerAuto,
    isNew: s.isNew, openSids: new Set(s.openSids.map(BigInt)),
  };
}
function stateOut(st: sw.WalletState) {
  const s = (xs: Set<bigint>) => [...xs].map(Number).sort((a, b) => a - b);
  const m = (x: Map<bigint, bigint>) => Object.fromEntries([...x].sort((a, b) => Number(a[0] - b[0])).map(([k, v]) => [String(k), Number(v)]));
  return {
    app: Number(st.app), algo: Number(st.algo), minBalance: Number(st.minBalance), committed: m(st.committed), cmBoxes: s(st.cmBoxes),
    opted: s(st.opted), assets: m(st.assets), gasLocked: Number(st.gasLocked), hasGasBox: st.hasGasBox, nextSid: Number(st.nextSid),
    routerAuto: st.routerAuto, isNew: st.isNew, openSids: s(st.openSids),
  };
}

const PING = hex(abi.PASSPORT.ping.getSelector()), OPEN = hex(abi.PASSPORT.open_strategy.getSelector());
const ADD = hex(abi.PASSPORT.add_rule.getSelector()), CLOSE = hex(abi.PASSPORT.close_strategy.getSelector());
const FL = hex(new TextEncoder().encode('fl'));

/** The SDK group, matched transaction for transaction against the reference's. */
function sameGroup(sdk: Transaction[], ref: any[], label: string) {
  const real = sdk.filter((t) => !(t.type === 'appl' && hex(t.applicationCall!.appArgs[0]!) === PING));
  assert.equal(real.length, ref.length, `${label}: transaction count`);
  // A box on app 0 is a box on the called app itself (Python's encoder writes it that way).
  const named = new Set(sdk.flatMap((t) => (t.applicationCall?.boxes ?? []).filter((b) => b.name.length).map((b) => `${b.appIndex || t.applicationCall!.appIndex}:${hex(b.name)}`)));
  real.forEach((t, i) => {
    const r = ref[i], at = `${label} #${i}`;
    assert.equal(t.type, r.type, `${at} type`);
    assert.equal(t.sender.toString(), r.sender, `${at} sender`);
    if (t.type === 'pay') { assert.equal(t.payment!.receiver.toString(), r.receiver, at); assert.equal(t.payment!.amount, BigInt(r.amount), `${at} amount`); }
    if (t.type === 'axfer') {
      assert.equal(t.assetTransfer!.receiver.toString(), r.receiver, at);
      assert.equal(t.assetTransfer!.amount, BigInt(r.amount), `${at} amount`);
      assert.equal(t.assetTransfer!.assetIndex, BigInt(r.asset), `${at} asset`);
    }
    if (t.type !== 'appl') { assert.equal(t.fee, BigInt(r.fee), `${at} fee`); return; }
    const a = t.applicationCall!, sel = hex(a.appArgs[0]!);
    assert.equal(a.appIndex, BigInt(r.app), `${at} app`);
    assert.deepEqual(a.appArgs.map(hex), r.args, `${at} args`);
    assert.deepEqual(a.foreignApps.map(Number), r.apps, `${at} foreign apps`);
    assert.deepEqual([...a.foreignAssets].map(Number).sort(), [...r.assets].sort(), `${at} foreign assets`);
    if (sel === CLOSE) assert.ok(t.fee >= BigInt(r.fee), `${at} fee`);
    else assert.equal(t.fee, BigInt(r.fee), `${at} fee`);
    if (sel === OPEN) assert.equal(hex(t.note), r.note, `${at} note`);
    for (const [app, name] of r.boxes as [number, string][]) {
      if (!name || (sel === ADD && name.startsWith(FL))) continue;
      assert.ok(named.has(`${app || r.app}:${name}`), `${at}: box ${name} on ${app || r.app} is named in the group`);
    }
  });
  const gid = sdk[0]!.group;
  if (sdk.length > 1) for (const t of sdk) assert.deepEqual(t.group, gid, `${label}: one group id`);
}

test('snapPrice and snapTime match the reference', () => {
  for (const s of F.snap) {
    const r = sw.snapPrice(s.in);
    assert.equal(r.num * BigInt(s.den), BigInt(s.num) * r.den, `snap ${s.in}`);
  }
  assert.deepEqual(sw.snapPrice(0.012345678), sw.snapPrice('0.012345678'));
  for (const [ts, c, want] of F.snapTime) assert.equal(sw.snapTime(ts, c), want);
  assert.throws(() => sw.snapPrice('0'), /positive/);
  assert.throws(() => sw.snapPrice('-1'), /not a decimal/);
});

test('limit and DCA boxes: tails, amounts, names and labels match the reference', () => {
  for (const [k, o] of Object.entries(boxes)) {
    const r = F.boxes[k];
    assert.deepEqual(
      { stype: o.stype, side: o.side, assetIn: Number(o.assetIn), assetOut: Number(o.assetOut), committed: Number(o.committed), tail: hex(o.tail), fills: o.fills, label: o.label, endsAt: o.endsAt, name: o.name },
      r, k,
    );
  }
});

test('the open_strategy note is byte-identical, and only the owner’s marked note is believed', () => {
  assert.equal(hex(sw.swNote(boxes.limitBuy!.name)), F.noteHex);
  const note = sw.swNote(boxes.limitBuy!.name);
  assert.equal(sw.parseSwNote(note, OWNER, OWNER), 'Smart Wallet · Limit buy USDC/ALGO');
  assert.equal(sw.parseSwNote(note, 'SOMEONE', OWNER), undefined);
  assert.equal(sw.parseSwNote(new TextEncoder().encode('defi-passport:j{"t":"open_strategy","v":1,"n":"x"}'), OWNER, OWNER), undefined);
});

test('draw-time refusals match the reference', () => {
  const tries: Record<string, () => unknown> = {
    pastExpiry: () => sw.limitBox(USDC_ALGO, 'buy', 1, '5', NOW, NOW),
    zeroAmount: () => sw.limitBox(USDC_ALGO, 'buy', 0, '5', END, NOW),
    shortSpacing: () => sw.dcaBox(USDC_ALGO, 'buy', 600_000, '5', NOW + 12 * 59, NOW),
    farWrongSide: () => sw.dcaBox(USDC_ALGO, 'buy', 600_000, '5', END, NOW, { farPrice: '5.1' }),
    narrowBand: () => sw.dcaBox(ODD, 'sell', 12, '0.0125', END, NOW, { buys: 12, farPrice: '0.01251' }),
  };
  for (const [k, fn] of Object.entries(tries)) assert.throws(fn, (e: Error) => e.message === F.refusals[k], k);
});

test('setup: link group and first box group match the reference', () => {
  const c = F.cases.setup;
  const { groups, state, sid } = sw.setupGroups(C, { app: c.app, version: c.version, line: c.line, order: boxes[c.order]!, ownerOptin: c.ownerOptin });
  sameGroup(groups[0], c.groups[0], 'link');
  sameGroup(groups[1], c.groups[1], 'first box');
  assert.equal(Number(sid), c.sid);
  assert.deepEqual(stateOut(state), c.state);
  // router auto-update is turned on for a wallet the flow creates
  assert.ok(groups[1].some((t) => t.applicationCall && hex(t.applicationCall.appArgs[0]!) === hex(abi.PASSPORT.set_router_auto.getSelector())));
});

for (const key of ['placeDca', 'placeSellUsdc']) {
  test(`a later box on an existing passport (${key}) matches the reference`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    const { group, sid } = sw.placeBoxGroup(C, st, boxes[c.order]!);
    sameGroup(group, c.group, key);
    assert.equal(Number(sid), c.sid);
    assert.deepEqual(stateOut(st), c.state);
    // an existing passport keeps the owner's router setting
    assert.ok(!group.some((t) => t.applicationCall && hex(t.applicationCall.appArgs[0]!) === hex(abi.PASSPORT.set_router_auto.getSelector())));
  });
}

for (const key of ['cancelShared', 'cancelLast']) {
  test(`cancel (${key}) matches the reference`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    const group = sw.cancelBoxGroup(C, st, { sid: c.sid, ruleIds: c.ruleIds, order: boxes[c.order]!, heldIn: c.heldIn });
    sameGroup(group, c.group, key);
    assert.deepEqual(stateOut(st), c.state);
  });
}

for (const key of ['tidy', 'tidyOptOuts', 'tidyHeld']) {
  test(`tidy (${key}) matches the reference`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    const group = sw.tidyGroup(C, st, { ownerAssets: c.ownerAssets, optOuts: c.optOuts });
    sameGroup(group, c.group, key);
    assert.deepEqual(stateOut(st), c.state);
  });
}

test('keeper policies, farms and loans keep the gas reserve: a cancel returns only its share, and tidy refuses', () => {
  const c = F.cases.cancelLast, st = stateFrom(c.before);
  st.policies = new Set(['6b700000000000000001']);
  const group = sw.cancelBoxGroup(C, st, { sid: c.sid, ruleIds: c.ruleIds, order: boxes[c.order]!, heldIn: c.heldIn });
  const unlocks = group.filter((t) => t.applicationCall && hex(t.applicationCall.appArgs[0]!) === hex(abi.PASSPORT.unlock.getSelector()));
  assert.equal(unlocks.length, 1);
  assert.equal(hex(unlocks[0]!.applicationCall!.appArgs[2]!), (BigInt(sw.remainingFills(1, boxes.dcaBuy!.tail, c.heldIn)) * sw.GAS_PER_FILL).toString(16).padStart(16, '0'));
  assert.equal(st.hasGasBox, true);
  assert.throws(() => sw.tidyGroup(C, st, { ownerAssets: [] }), /keeper policies/);
});

test('tidy refuses while anything is open', () => {
  const st = stateFrom(F.cases.placeDca.before);
  assert.throws(() => sw.tidyGroup(C, st, { ownerAssets: [] }), /still open/);
});

test('first-run costs match the reference (and the brief: 0.7662 and 1.2694 ALGO deposits)', () => {
  for (const k of ['limitBuy', 'dcaBuy']) {
    const c = sw.onboardingCost(boxes[k]!), r = F.onboarding[k];
    assert.deepEqual(
      { creator_locked: Number(c.creatorLocked), registry_boxes: Number(c.registryBoxes), wallet_deposit: Number(c.walletDeposit), of_which_order: Number(c.ofWhichOrder), of_which_gas: Number(c.ofWhichGas) },
      r, k,
    );
  }
  assert.equal(sw.onboardingCost(boxes.limitBuy!).walletDeposit, 766_200n);
  assert.equal(sw.onboardingCost(boxes.dcaBuy!).walletDeposit, 1_269_400n);
});

test('remainingFills: limit by min_fill, DCA by batch', () => {
  assert.equal(sw.remainingFills(4, boxes.limitBuy!.tail, 150_000), 2);
  assert.equal(sw.remainingFills(4, boxes.limitWhole!.tail, 5), 1);
  assert.equal(sw.remainingFills(1, boxes.dcaBuy!.tail, 50_001), 2);
  assert.equal(sw.remainingFills(1, boxes.dcaBuy!.tail, 0), 0);
});

test('walletStateFrom reads open strategies, committed funds, the gas box and the elected gas token', () => {
  const u = (n: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
  const name = (p: string, ...ks: number[]) => hex(new Uint8Array([...new TextEncoder().encode(p), ...ks.flatMap((k) => [...u(k)])]));
  const p0 = new Uint8Array(104); p0.set(u(75_000), 24);
  const boxesMap = new Map<string, Uint8Array>([
    [name('cm', 0), u(175_000)], [name('cm', 31566704), u(0)], [name('s', 4), new Uint8Array(64)], [name('sp', 4), new Uint8Array(40)],
    [name('sr', 4, 0), new Uint8Array(88)], [name('p', 0), p0], [name('kp', 1), new Uint8Array(160)], [name('fm', 3626756314), new Uint8Array(0)], [name('fl', 8), new Uint8Array(48)],
  ]);
  const ga = new Uint8Array(32); ga.set(u(31566704), 0);
  const st = sw.walletStateFrom({ app: 9, amount: 2_000_000, minBalance: 500_000, holdings: [{ assetId: 31566704n, amount: 7n }], boxes: boxesMap, globals: { order_count: 6n, router_auto: 1n, ga } });
  assert.deepEqual([...st.openSids], [4n]);
  assert.equal(st.committed.get(0n), 175_000n);
  assert.equal(st.gasLocked, 75_000n);
  assert.equal(st.nextSid, 7n);
  assert.equal(st.routerAuto, true);
  assert.equal(st.isNew, false);
  assert.equal(st.gasAsset, 31566704n);
  assert.equal(st.policies?.size, 3);
  assert.equal(sw.idle(st), false);
  assert.equal(sw.free(st, 0), 2_000_000n - 500_000n - 175_000n);
});

test('openStrategy writes the src marker next to the name, and only when given', async () => {
  const { strategy } = await import('../dist/index.js');
  const ctx = { ...C, passport: 777 };
  const marked = strategy.openStrategy(ctx, { sid: 1, type: 4, quoteAsset: 0, quoteAmount: 0, name: 'Smart Wallet · Limit buy USDC/ALGO', src: 'sw' });
  assert.equal(hex(marked.note), F.noteHex);
  const plain = strategy.openStrategy(ctx, { sid: 1, type: 4, quoteAsset: 0, quoteAmount: 0, name: 'Mine' });
  assert.equal(new TextDecoder().decode(plain.note), 'defi-passport:j{"t":"open_strategy","v":1,"n":"Mine"}');
});

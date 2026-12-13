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
    isNew: s.isNew, openSids: new Set(s.openSids.map(BigInt)), profitRouting: s.profitRouting, profitSids: new Set(s.profitSids.map(BigInt)),
  };
}
function stateOut(st: sw.WalletState) {
  const s = (xs: Set<bigint>) => [...xs].map(Number).sort((a, b) => a - b);
  const m = (x: Map<bigint, bigint>) => Object.fromEntries([...x].sort((a, b) => Number(a[0] - b[0])).map(([k, v]) => [String(k), Number(v)]));
  return {
    app: Number(st.app), algo: Number(st.algo), minBalance: Number(st.minBalance), committed: m(st.committed), cmBoxes: s(st.cmBoxes),
    opted: s(st.opted), assets: m(st.assets), gasLocked: Number(st.gasLocked), hasGasBox: st.hasGasBox, nextSid: Number(st.nextSid),
    routerAuto: st.routerAuto, isNew: st.isNew, openSids: s(st.openSids), profitRouting: st.profitRouting !== false, profitSids: s(st.profitSids ?? new Set()),
  };
}

const PING = hex(abi.PASSPORT.ping.getSelector()), OPEN = hex(abi.PASSPORT.open_strategy.getSelector());
const ADD = hex(abi.PASSPORT.add_rule.getSelector()), CLOSE = hex(abi.PASSPORT.close_strategy.getSelector());
const FL = hex(new TextEncoder().encode('fl'));

/** The SDK group, matched transaction for transaction against the reference's. */
function sameGroup(sdk: Transaction[], refAll: any[], label: string, o: { pooled?: boolean } = {}) {
  const real = sdk.filter((t) => !(t.type === 'appl' && hex(t.applicationCall!.appArgs[0]!) === PING));
  // pooled: the reference spreads box and asset references over the group (_pack_refs), adding pings; compare them
  // group-wide, as the AVM shares them
  const ref = o.pooled ? refAll.filter((r) => !(r.type === 'appl' && r.args[0] === PING)) : refAll;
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
    if (!o.pooled) assert.deepEqual([...a.foreignAssets].map(Number).sort(), [...r.assets].sort(), `${at} foreign assets`);
    if (sel === CLOSE) assert.ok(t.fee >= BigInt(r.fee), `${at} fee`);
    else assert.equal(t.fee, BigInt(r.fee), `${at} fee`);
    if (sel === OPEN) assert.equal(hex(t.note), r.note, `${at} note`);
    for (const [app, name] of r.boxes as [number, string][]) {
      if (!name || ((sel === ADD || o.pooled) && name.startsWith(FL))) continue;
      assert.ok(named.has(`${app || r.app}:${name}`), `${at}: box ${name} on ${app || r.app} is named in the group`);
    }
  });
  if (o.pooled) {
    const sdkAssets = new Set(sdk.flatMap((t) => [...(t.applicationCall?.foreignAssets ?? [])].map(Number)));
    for (const r of refAll) for (const x of r.assets ?? []) assert.ok(sdkAssets.has(x), `${label}: asset ${x} is referenced in the group`);
    for (const r of refAll) for (const [app, name] of (r.boxes ?? []) as [number, string][]) {
      if (name && !name.startsWith(FL)) assert.ok(named.has(`${app || r.app}:${name}`), `${label}: box ${name} is named in the group`);
    }
  }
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

for (const key of ['placeDca', 'placeSellUsdc', 'placeNoProfit', 'placeFull']) {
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

for (const key of ['cancelShared', 'cancelLast', 'cancelNoProfit']) {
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

const UNLOCK = hex(abi.PASSPORT.unlock.getSelector()), LOCK = hex(abi.PASSPORT.lock.getSelector());
const calls = (g: Transaction[], sel: string) => g.filter((t) => t.applicationCall && hex(t.applicationCall.appArgs[0]!) === sel);

test('keeper policies, farms and loans keep the gas reserve: a cancel leaves it alone, and tidy refuses', () => {
  const c = F.cases.cancelLast, st = stateFrom(c.before);
  st.policies = new Set(['6b700000000000000001']);
  const group = sw.cancelBoxGroup(C, st, { sid: c.sid, ruleIds: c.ruleIds, order: boxes[c.order]!, heldIn: c.heldIn });
  assert.equal(calls(group, UNLOCK).length, 0);
  assert.equal(st.gasLocked, BigInt(c.before.gasLocked));
  assert.equal(st.hasGasBox, true);
  assert.throws(() => sw.tidyGroup(C, st, { ownerAssets: [] }), /keeper policies/);
});

test('a passport without set_profit (1.0.x / 1.1.0) gets no set_profit call; one with it does', () => {
  const SET = hex(abi.PASSPORT.set_profit.getSelector());
  const calls = (g: Transaction[]) => g.filter((t) => t.applicationCall && hex(t.applicationCall.appArgs[0]!) === SET).length;
  assert.equal(calls(sw.placeBoxGroup(C, stateFrom(F.cases.placeNoProfit.before), boxes.limitBuy!).group), 0);
  assert.equal(calls(sw.placeBoxGroup(C, stateFrom(F.cases.placeDca.before), boxes.dcaBuy!).group), 1);
  // read from the program bytes: the selector anywhere in it
  const sel = abi.PASSPORT.set_profit.getSelector();
  assert.equal(sw.hasMethod(new Uint8Array([6, 0x80, 4, ...sel, 0x36]), 'set_profit'), true);
  assert.equal(sw.hasMethod(new Uint8Array([6, 0x80, 4, ...sel.slice(0, 3), 0x36]), 'set_profit'), false);
  const base = { app: 777, amount: 1, minBalance: 1, holdings: [], boxes: new Map(), globals: {} };
  assert.equal(sw.walletStateFrom({ ...base, program: new Uint8Array([6, ...sel]) }).profitRouting, true);
  assert.equal(sw.walletStateFrom({ ...base, program: new Uint8Array([6, 1, 2, 3, 4]) }).profitRouting, false);
});

test('a sell box on a wallet not opted into the asset: the wallet opts in BEFORE the asset deposit (0.12.1)', () => {
  const st = stateFrom(F.cases.placeSellUsdc.before);
  st.opted = new Set(); st.assets = new Map(); st.committed.delete(31566704n); st.cmBoxes.delete(31566704n);
  const { group } = sw.placeBoxGroup(C, st, boxes.limitSellUsdc!);
  const OPTIN = hex(abi.PASSPORT.optin.getSelector());
  const optinAt = group.findIndex((t) => t.applicationCall && hex(t.applicationCall.appArgs[0]!) === OPTIN);
  const depositAt = group.findIndex((t) => t.type === 'axfer' && t.assetTransfer!.assetIndex === 31566704n && t.assetTransfer!.receiver.toString() !== OWNER);
  assert.ok(optinAt >= 0 && depositAt >= 0, 'both an opt-in and a USDC deposit');
  assert.ok(optinAt < depositAt, `opt-in (#${optinAt}) before the deposit (#${depositAt})`);
  const algoAt = group.findIndex((t) => t.type === 'pay');
  if (algoAt >= 0) assert.ok(algoAt < optinAt, 'the ALGO deposit (it pays the opt-in) comes first');
});

test('tidy refuses while anything is open', () => {
  const st = stateFrom(F.cases.placeDca.before);
  assert.throws(() => sw.tidyGroup(C, st, { ownerAssets: [] }), /still open/);
});

test('first-run costs match the reference (0.9162 and 1.2194 ALGO deposits, with the shared 0.25 ALGO gas reserve)', () => {
  for (const k of ['limitBuy', 'dcaBuy']) {
    const c = sw.onboardingCost(boxes[k]!), r = F.onboarding[k];
    assert.deepEqual(
      { creator_locked: Number(c.creatorLocked), registry_boxes: Number(c.registryBoxes), wallet_deposit: Number(c.walletDeposit), of_which_order: Number(c.ofWhichOrder), of_which_gas: Number(c.ofWhichGas) },
      r, k,
    );
  }
  assert.equal(sw.onboardingCost(boxes.limitBuy!).walletDeposit, 916_200n);
  assert.equal(sw.onboardingCost(boxes.dcaBuy!).walletDeposit, 1_219_400n);
});

test('one shared gas reserve: the first box tops it up, a second locks nothing, another strategy’s cancel keeps it', () => {
  assert.equal(sw.GAS_RESERVE, BigInt(F.gasReserve));
  assert.equal(sw.GAS_LOW, BigInt(F.gasLow));
  const st = stateFrom(F.cases.placeDca.before);
  const first = sw.placeBoxGroup(C, st, boxes.dcaBuy!).group;
  assert.equal(calls(first, LOCK).length, 1);
  assert.equal(st.gasLocked, sw.GAS_RESERVE);
  const second = sw.placeBoxGroup(C, st, boxes.limitBuy!).group;
  assert.equal(calls(second, LOCK).length, 0);
  assert.equal(st.gasLocked, sw.GAS_RESERVE);
  // a site may pass its own target
  const st2 = stateFrom(F.cases.placeDca.before);
  sw.placeBoxGroup(C, st2, boxes.dcaBuy!, { gasReserve: 400_000 });
  assert.equal(st2.gasLocked, 400_000n);
});

for (const key of ['topupRefill', 'topupFromBalance', 'topupFull']) {
  test(`gas top-up (${key}) matches the reference`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    const group = sw.topupGasGroup(C, st);
    if (c.group.length) sameGroup(group, c.group, key); else assert.deepEqual(group, []);
    assert.deepEqual(stateOut(st), c.state);
  });
}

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
  assert.deepEqual([...st.freePolicies!], [name('kp', 1)], 'kind 0 is not a farm policy: it counts');
  assert.equal(sw.idle(st), false);
  assert.equal(sw.free(st, 0), 2_000_000n - 500_000n - 175_000n);
});

test('walletStateFrom: a farm keeper policy (kind 3) keeps the reserve but is not a free-balance policy; gas (kind 1) is', () => {
  const u = (n: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
  const name = (p: string, k: number) => hex(new Uint8Array([...new TextEncoder().encode(p), ...u(k)]));
  const kp = (kind: number) => { const v = new Uint8Array(160); v.set(u(kind), 0); return v; };
  const base = { app: 9, amount: 2_000_000, minBalance: 500_000, holdings: [], globals: { order_count: 1n } };
  const farmOnly = sw.walletStateFrom({ ...base, boxes: new Map([[name('kp', 2), kp(3)], [name('fm', 3626756314), new Uint8Array(0)]]) });
  assert.equal(farmOnly.policies?.size, 2);
  assert.equal(farmOnly.freePolicies?.size, 0);
  assert.equal(sw.idle(farmOnly), false);
  const both = sw.walletStateFrom({ ...base, boxes: new Map([[name('kp', 1), kp(1)], [name('kp', 2), kp(3)]]) });
  assert.deepEqual([...both.freePolicies!], [name('kp', 1)]);
  const short = sw.walletStateFrom({ ...base, boxes: new Map([[name('kp', 4), new Uint8Array(4)]]) });
  assert.equal(short.freePolicies?.size, 1, 'unreadable kind counts as able to spend free balance');
});

test('openStrategy writes the src marker next to the name, and only when given', async () => {
  const { strategy } = await import('../dist/index.js');
  const ctx = { ...C, passport: 777 };
  const marked = strategy.openStrategy(ctx, { sid: 1, type: 4, quoteAsset: 0, quoteAmount: 0, name: 'Smart Wallet · Limit buy USDC/ALGO', src: 'sw' });
  assert.equal(hex(marked.note), F.noteHex);
  const plain = strategy.openStrategy(ctx, { sid: 1, type: 4, quoteAsset: 0, quoteAmount: 0, name: 'Mine' });
  assert.equal(new TextDecoder().decode(plain.note), 'defi-passport:j{"t":"open_strategy","v":1,"n":"Mine"}');
});

// ── grids (reference 514fbc9) ──

const R = (x: [string, string]): sw.Ratio => ({ num: BigInt(x[0]), den: BigInt(x[1]) });
const sameRatio = (a: sw.Ratio | undefined, b: [string, string], at: string) => assert.equal(a!.num * BigInt(b[1]), BigInt(b[0]) * a!.den, at);
const PAIRS: Record<string, sw.Pair> = { USDC_ALGO, ODD };
const grid = (k: string) => { const g = F.gridIn[k]; return sw.gridBox(PAIRS[g.pair]!, sw.gridLevels(g.lo, g.hi, g.cells), g.size, g.now); };
const cellOut = (c: any) => ({ side: c.side, quoteIn: BigInt(c.quoteIn), baseAmt: BigInt(c.baseAmt), quoteOut: BigInt(c.quoteOut), ruleId: c.ruleId === null ? undefined : BigInt(c.ruleId) });

test('gridLevels match the reference, refusals too', () => {
  for (const c of F.gridLevels) {
    const lv = sw.gridLevels(c.lo, c.hi, c.cells);
    assert.equal(lv.length, c.levels.length, `${c.lo}-${c.hi}/${c.cells}`);
    lv.forEach((x, i) => sameRatio(x, c.levels[i], `${c.lo}-${c.hi}/${c.cells} level ${i}`));
  }
  const r = F.gridLevelRefusals;
  assert.throws(() => sw.gridLevels('1', '2', 1), { message: r.oneCell });
  assert.throws(() => sw.gridLevels('1', '2', 21), { message: r.tooMany });
  assert.throws(() => sw.gridLevels('2', '1', 6), { message: r.upsideDown });
  assert.throws(() => sw.gridLevels('1', '1.001', 12), { message: r.collapse });
});

for (const k of Object.keys(F.gridIn)) {
  test(`gridBox (${k}): cells, sides, rounding, totals, name and label match the reference`, () => {
    const o = grid(k), r = F.grids[k];
    assert.equal(o.cells.length, r.cells.length);
    o.cells.forEach((c, i) => {
      const x = r.cells[i];
      assert.deepEqual({ side: c.side, quoteIn: c.quoteIn, baseAmt: c.baseAmt, quoteOut: c.quoteOut }, { side: x.side, quoteIn: BigInt(x.quoteIn), baseAmt: BigInt(x.baseAmt), quoteOut: BigInt(x.quoteOut) }, `${k} cell ${i}`);
      sameRatio(c.low, x.low, `${k} cell ${i} low`); sameRatio(c.high, x.high, `${k} cell ${i} high`);
      assert.ok(c.quoteOut >= c.quoteIn);
    });
    assert.deepEqual([o.needQuote, o.needBase, o.fills, o.gas, o.cycleProfit, o.name, o.label],
      [BigInt(r.needQuote), BigInt(r.needBase), r.fills, BigInt(r.gas), BigInt(r.cycleProfit), r.name, r.label]);
  });
}

test('gridBox refusals match the reference; levels are taken verbatim (strings or exact prices)', () => {
  const r = F.gridRefusals;
  assert.throws(() => sw.gridBox({ base: 0, baseDecimals: 6, quote: 0, quoteDecimals: 6 }, sw.gridLevels('1', '2', 2), 1_000_000, '1.5'), { message: r.sameAsset });
  assert.throws(() => sw.gridBox(USDC_ALGO, sw.gridLevels('4.5', '5.5', 6), 5, '5'), { message: r.tooSmall });
  assert.throws(() => sw.gridBox(USDC_ALGO, ['5', '4', '6'], 1_000_000, '5'), { message: r.notIncreasing });
  const asText = F.grids.usdcAlgo6.levels.map((x: [string, string]) => sw.ratioText(R(x)));
  assert.deepEqual(sw.gridBox(USDC_ALGO, asText, 3_000_000, '5.0').cells.map((c) => c.baseAmt), grid('usdcAlgo6').cells.map((c) => c.baseAmt));
});

for (const key of ['placeGrid6', 'placeGrid12', 'placeGridNoProfit', 'placeGridMore', 'placeGrid20']) {
  test(`grid placement (${key}) matches the reference group for group`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    const out = sw.placeGridGroups(C, st, grid(c.order), {
      ownerOptin: c.ownerOptin, nextRule: c.nextRule, ...(c.existingSid === null ? {} : { existingSid: c.existingSid }),
    });
    assert.equal(out.groups.length, c.groups.length, `${key}: groups`);
    out.groups.forEach((g, i) => { sameGroup(g, c.groups[i], `${key} group ${i}`, { pooled: true }); assert.ok(g.length <= 16, `${key} group ${i} fits`); });
    assert.equal(Number(out.sid), c.sid);
    assert.deepEqual(out.ruleIds.map(Number), c.ruleIds);
    assert.deepEqual(stateOut(st), c.state);
  });
}

test('setupGridGroups: link, then the grid, match the reference', () => {
  const c = F.cases.setupGrid;
  const out = sw.setupGridGroups(C, { app: c.app, version: c.version, line: c.line, order: grid(c.order), ownerOptin: c.ownerOptin });
  assert.equal(out.groups.length, c.groups.length);
  sameGroup(out.groups[0]!, c.groups[0], 'setupGrid link');
  out.groups.slice(1).forEach((g, i) => sameGroup(g, c.groups[i + 1], `setupGrid grid ${i}`, { pooled: true }));
  assert.deepEqual(stateOut(out.state), c.state);
  assert.deepEqual(out.ruleIds.map(Number), c.ruleIds);
});

for (const key of ['cancelGrid', 'cancelGridIdle', 'cancelGridNoSweep', 'cancelGridFarmPolicy', 'cancelGridGasPolicy']) {
  test(`grid cancel-all (${key}) matches the reference`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    if (c.policies) { st.policies = new Set(c.policies); st.freePolicies = new Set(c.freePolicies); }
    const g = sw.cancelGridGroup(C, st, { sid: c.sid, pair: USDC_ALGO, cells: c.cells.map(cellOut), ...(c.sweepFree === null ? {} : { sweepFree: c.sweepFree }) });
    sameGroup(g, c.group, key, { pooled: true });
    assert.ok(g.length <= 16);
    assert.deepEqual(stateOut(st), c.state);
    assert.equal(calls(g, UNLOCK).length, key === 'cancelGridIdle' ? 1 : 0, 'gas comes back only when idle');
  });
}

test('gridProfit and collectGridProfit match the reference; nothing free → []; a keeper policy refuses', () => {
  const c = F.cases.collectGrid, st = stateFrom(c.before);
  assert.deepEqual(Object.fromEntries([...sw.gridProfit(st, USDC_ALGO)].map(([k, v]) => [String(k), Number(v)])), c.profit);
  sameGroup(sw.collectGridProfit(C, st, { pair: USDC_ALGO }), c.group, 'collectGrid', { pooled: true });
  assert.deepEqual(stateOut(st), c.state);
  const n = F.cases.collectNothing, st2 = stateFrom(n.before);
  assert.deepEqual(sw.collectGridProfit(C, st2, { pair: USDC_ALGO }), []);
  const st3 = stateFrom(F.cases.placeDca.before);
  st3.policies = new Set(['6b700000000000000000']);
  assert.throws(() => sw.collectGridProfit(C, st3, { pair: USDC_ALGO }), { message: F.cases.collectKeeperPolicy.refusal });
  assert.doesNotThrow(() => sw.collectGridProfit(C, st3, { pair: USDC_ALGO, force: true }));
  // a farm or loan (not a keeper policy) does not block collecting
  const st4 = stateFrom(c.before); st4.policies = new Set(['666d0000000000000001']);
  assert.ok(sw.collectGridProfit(C, st4, { pair: USDC_ALGO }).length > 0);
  // a farm keeper policy (kind 3) does not block either: same withdraws as with no policy (ce23a05)
  const f = F.cases.collectFarmPolicy, st5 = stateFrom(f.before);
  st5.policies = new Set(f.policies); st5.freePolicies = new Set(f.freePolicies);
  sameGroup(sw.collectGridProfit(C, st5, { pair: USDC_ALGO }), f.group, 'collectFarmPolicy', { pooled: true });
  assert.deepEqual(stateOut(st5), f.state);
  assert.equal(sw.idle(st5), false);
  // a gas top-up policy listed in freePolicies refuses
  const st6 = stateFrom(f.before); st6.policies = new Set(['6b700000000000000001']); st6.freePolicies = new Set(st6.policies);
  assert.throws(() => sw.collectGridProfit(C, st6, { pair: USDC_ALGO }), { message: F.cases.collectKeeperPolicy.refusal });
});

test('first-run costs of a grid match the reference', () => {
  for (const k of ['usdcAlgo6', 'odd12']) {
    const x = sw.onboardingCostGrid(grid(k)), r = F.onboardingGrid[k];
    assert.deepEqual(
      { creator_locked: Number(x.creatorLocked), registry_boxes: Number(x.registryBoxes), wallet_deposit: Number(x.walletDeposit), of_which_order: Number(x.ofWhichOrder), of_which_gas: Number(x.ofWhichGas), need_base: Number(x.needBase), need_quote: Number(x.needQuote) },
      r, k,
    );
  }
});

test('a sell box on a fresh-to-the-asset wallet matches the reference (B5)', () => {
  const c = F.cases.placeSellFresh, st = stateFrom(c.before);
  const { group, sid } = sw.placeBoxGroup(C, st, boxes[c.order]!);
  sameGroup(group, c.group, 'placeSellFresh');
  assert.equal(Number(sid), c.sid);
  assert.deepEqual(stateOut(st), c.state);
});

test('acceptsGridVersion: every build but restricted 1.0.0 / 1.0.1', () => {
  for (const v of [1_000_002, 1_001_000, 1_001_003, 2_000_000, 2_001_001]) assert.equal(sw.acceptsGridVersion(v), true, String(v));
  for (const v of [0, 1_000_000, 1_000_001]) assert.equal(sw.acceptsGridVersion(v), false, String(v));
});

test('readGridFrom decodes the rule boxes of one strategy, by rule id', () => {
  const u = (x: bigint) => x.toString(16).padStart(16, '0');
  const box = (sid: bigint, r: bigint, c: sw.GridCell) => [hex(new TextEncoder().encode('sr')) + u(sid) + u(r),
    new Uint8Array([...new Uint8Array(32), ...sw.gridCellTail(c)])] as [string, Uint8Array];
  const a: sw.GridCell = { side: 1, quoteIn: 333_333n, baseAmt: 70_000n, quoteOut: 340_000n }, b: sw.GridCell = { side: 0, quoteIn: 333_333n, baseAmt: 69_000n, quoteOut: 335_000n };
  const boxes = new Map([box(5n, 2n, a), box(5n, 0n, b), box(6n, 0n, a), ['7300000000000000005' + '0', new Uint8Array(64)] as [string, Uint8Array]]);
  assert.deepEqual(sw.readGridFrom(boxes, 5), [{ ...b, ruleId: 0n }, { ...a, ruleId: 2n }]);
});

test('a strategy without an sp box (opened elsewhere): a cancel frees no profit-box storage (0.13.1)', () => {
  const u = (x: bigint) => x.toString(16).padStart(16, '0'), h = (t: string) => hex(new TextEncoder().encode(t));
  const chain = () => sw.walletStateFrom({
    app: 777, amount: 10_000_000, minBalance: 1_000_000, holdings: [{ assetId: 31566704, amount: 0 }], globals: { order_count: 9n },
    boxes: new Map<string, Uint8Array>([[h('s') + u(6n), new Uint8Array(64)], [h('s') + u(8n), new Uint8Array(64)], [h('sp') + u(8n), new Uint8Array(40)]]),
  });
  assert.deepEqual([...chain().profitSids!], [8n]);
  const cells: sw.GridCell[] = [{ side: 0, quoteIn: 0n, baseAmt: 1n, quoteOut: 1n, ruleId: 0n }];
  const freed = (sid: number) => { const st = chain(), mb = st.minBalance; sw.cancelGridGroup(C, st, { sid, pair: USDC_ALGO, cells, sweepFree: false }); return mb - st.minBalance; };
  assert.equal(freed(8) - freed(6), 22_500n, 'only the strategy with an sp box frees its 22,500');
  // a placement records the sp box it creates
  const st = chain();
  const { sid } = sw.placeBoxGroup(C, st, boxes.limitBuy!);
  assert.ok(st.profitSids!.has(sid));
});

// ── grid resize (reference b352036) ──

const sameOrder = (o: sw.GridOrder, r: any, at: string) => {
  assert.equal(o.cells.length, r.cells.length, `${at} cells`);
  o.cells.forEach((c, i) => {
    const x = r.cells[i];
    assert.deepEqual([c.side, c.quoteIn, c.baseAmt, c.quoteOut], [x.side, BigInt(x.quoteIn), BigInt(x.baseAmt), BigInt(x.quoteOut)], `${at} cell ${i}`);
    sameRatio(c.low, x.low, `${at} cell ${i} low`); sameRatio(c.high, x.high, `${at} cell ${i} high`);
  });
  assert.deepEqual([o.needQuote, o.needBase, o.fills, o.gas, o.cycleProfit, o.name, o.label],
    [BigInt(r.needQuote), BigInt(r.needBase), r.fills, BigInt(r.gas), BigInt(r.cycleProfit), r.name, r.label], at);
};

test('extendLevels and extendGrid match the reference (up, down, one cell)', () => {
  const g6 = grid(F.extend.from), step = sw.gridStep(g6.levels);
  for (const [k, c] of Object.entries<any>(F.extend.cases)) {
    const lv = sw.extendLevels(R(c.edge), step, c.k, c.side);
    assert.equal(lv.length, c.levels.length, k);
    lv.forEach((x, i) => sameRatio(x, c.levels[i], `${k} level ${i}`));
    sameOrder(sw.extendGrid(USDC_ALGO, lv, F.extend.quoteIn, F.extend.now, 6), c.order, k);
  }
  const r = F.extendRefusals, top = g6.levels[g6.levels.length - 1]!;
  assert.throws(() => sw.extendLevels(top, step, 0, 'up'), { message: r.zero });
  assert.throws(() => sw.extendLevels(top, step, 1, 'sideways' as never), { message: r.badSide });
  assert.throws(() => sw.extendLevels(top, { ratio: { num: 1n, den: 1n }, n: 1 }, 1, 'up'), { message: r.flatStep });
  assert.throws(() => sw.extendGrid(USDC_ALGO, sw.extendLevels(top, step, 2, 'up'), F.extend.quoteIn, '5.0', 19), { message: r.overCap });
  assert.throws(() => sw.extendGrid(USDC_ALGO, sw.extendLevels(top, step, 1, 'up'), 0, '5.0'), { message: r.noQuote });
});

test('placing an extension into an open grid matches the reference (no open, no set_profit)', () => {
  const c = F.cases.placeGridExtend, st = stateFrom(c.before);
  const g6 = grid(F.extend.from), step = sw.gridStep(g6.levels);
  const ext = sw.extendGrid(USDC_ALGO, sw.extendLevels(g6.levels[g6.levels.length - 1]!, step, 2, 'up'), F.extend.quoteIn, F.extend.now, 6);
  const out = sw.placeGridGroups(C, st, ext, { existingSid: c.existingSid, nextRule: c.nextRule });
  assert.equal(out.groups.length, c.groups.length);
  out.groups.forEach((g, i) => sameGroup(g, c.groups[i], `extend group ${i}`, { pooled: true }));
  assert.deepEqual(out.ruleIds.map(Number), c.ruleIds);
  assert.deepEqual(stateOut(st), c.state);
  const flat = out.groups.flat();
  assert.equal(calls(flat, OPEN).length, 0);
  assert.equal(calls(flat, hex(abi.PASSPORT.set_profit.getSelector())).length, 0);
});

for (const key of ['removeTop2', 'removeBottom1', 'removeMiddle']) {
  test(`removing grid cells (${key}) matches the reference: one group, free balance and gas untouched`, () => {
    const c = F.cases[key], st = stateFrom(c.before);
    const g = sw.removeGridCells(C, st, { sid: c.sid, pair: USDC_ALGO, cells: c.cells.map(cellOut), grid: c.grid.map(cellOut) });
    sameGroup(g, c.group, key, { pooled: true });
    assert.deepEqual(stateOut(st), c.state);
    assert.equal(calls(g, UNLOCK).length, 0);
    assert.equal(st.gasLocked, BigInt(c.before.gasLocked));
  });
}

test('removeGridCells refusals match the reference', () => {
  const r = F.removeRefusals, m = r.messages, grid6 = r.grid.map(cellOut), st = stateFrom(F.cases.removeTop2.before);
  const go = (cells: sw.GridCell[], g = grid6, s = st, sid = r.sid) => () => sw.removeGridCells(C, s, { sid, pair: USDC_ALGO, cells, grid: g });
  assert.throws(go([]), { message: m.empty });
  assert.throws(go([grid6[0]!, grid6[0]!]), { message: m.duplicate });
  assert.throws(go([{ side: 0, quoteIn: 1n, baseAmt: 1n, quoteOut: 1n, ruleId: 99n }]), { message: m.foreign });
  assert.throws(go(grid6), { message: m.everyCell });
  const grid20 = r.grid20.map(cellOut);
  assert.throws(go(grid20.slice(0, 14), grid20, stateFrom(r.before20), r.sid20), { message: m.tooMany });
});

test('cellLevels recover the drawn levels from what the chain keeps', () => {
  for (const [k, rows] of Object.entries<any>(F.cellLevels)) {
    grid(k).cells.forEach((c, i) => {
      const [lo, hi] = sw.cellLevels(PAIRS[F.gridIn[k].pair]!, c);
      sameRatio(lo, rows[i][0], `${k} ${i} low`); sameRatio(hi, rows[i][1], `${k} ${i} high`);
    });
  }
});

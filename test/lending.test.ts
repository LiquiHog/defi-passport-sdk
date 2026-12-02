/**
 * v1.1.3 lending accounts (0.7.0): the builders' arguments and references, and the upgrade / link groups with
 * a directory adopted in the same signature.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { lending, abi, linkGroup, upgradeGroup, programs, FolksOp } from '../dist/index.js';
import { boxName } from '../dist/encode.js';
import { BOX } from '../dist/constants.js';
import { PARAMS, PASSPORT, OWNER, addr, ctx, hex } from './helpers.ts';

const ESCROW = addr(3);
const GENERAL = 971388781;
const LEND = 1n << 63n;
const u64hex = (n: bigint | number): string => BigInt(n).toString(16).padStart(16, '0');
const args = (t: algosdk.Transaction) => (t.applicationCall?.appArgs ?? []).map(hex);
const boxesOf = (t: algosdk.Transaction) => t.applicationCall?.boxes ?? [];
const realNames = (t: algosdk.Transaction) => boxesOf(t).filter((b) => b.name.length).map((b) => hex(b.name)).sort();
const refs = (t: algosdk.Transaction) => {
  const c = t.applicationCall!;
  return (c.boxes?.length ?? 0) + (c.foreignApps?.length ?? 0) + (c.foreignAssets?.length ?? 0) + (c.accounts?.length ?? 0);
};
const S = (sid: number | bigint) => hex(boxName(BOX.strategy, sid));
const SR = (sid: number | bigint, r: number | bigint) => hex(boxName(BOX.rule, sid, r));
const FL = (id: number | bigint) => hex(boxName(BOX.loan, id));
const CM = (a: number | bigint) => hex(boxName(BOX.committed, a));
const SP = (sid: number | bigint) => hex(boxName(BOX.profit, sid));

test('openLoan (1.1.3): escrow and loan app as arguments, no sid; fl+loanId and cm+0 named; fee 3000', () => {
  const t = lending.openLoan(ctx, { escrow: ESCROW, loanApp: GENERAL, loanId: 12 });
  const a = args(t);
  assert.equal(a[0], hex(abi.PASSPORT.open_loan.getSelector()));
  assert.notEqual(a[0], hex(abi.PASSPORT.open_loan_v112.getSelector()), 'the two open_loan selectors differ');
  assert.equal(a[1], hex(algosdk.decodeAddress(ESCROW).publicKey));
  assert.equal(a[2], u64hex(GENERAL));
  assert.deepEqual(realNames(t), [FL(12), CM(0)].sort());
  assert.deepEqual((t.applicationCall?.accounts ?? []).map(String), [ESCROW]);
  assert.equal(Number(t.fee), 3000);
  assert.throws(() => lending.openLoan(ctx, { escrow: ESCROW, loanApp: 1, loanId: 12 }), /not one the contract accepts/);
});

test('addLendRule: the id carries bit 63, and nine references split across add_lend_rule and a ping', () => {
  const USDC = 31566704, F_USDC = 1044267181;
  const { txns, ruleId } = lending.addLendRule(ctx, { sid: 7, nextRule: 3, loanId: 12, op: FolksOp.Deposit, pool: 971372237, batch: 1_000_000, underlying: USDC, fAsset: F_USDC, earmark: 5_000_000 });
  assert.equal(ruleId, LEND | 3n);
  assert.equal(txns.length, 2);
  const [add, ping] = txns;
  const a = args(add);
  assert.equal(a[0], hex(abi.PASSPORT.add_lend_rule.getSelector()));
  assert.deepEqual(a.slice(1, 7), [u64hex(7), u64hex(12), u64hex(USDC), u64hex(5_000_000), u64hex(F_USDC), u64hex(0)]);
  assert.deepEqual((add.applicationCall?.foreignApps ?? []).map(Number), [1], 'the registry, for the lending fee');
  assert.deepEqual(realNames(add), [S(7), SR(7, LEND | 3n), FL(12), CM(0)].sort());
  assert.deepEqual(realNames(ping), [CM(USDC), CM(F_USDC)].sort());
  assert.equal(args(ping)[0], hex(abi.PASSPORT.ping.getSelector()));
  for (const t of txns) assert.ok(refs(t) <= 8, `${refs(t)} references`);
  const boxes = txns.reduce((n, t) => n + boxesOf(t).length, 0);
  assert.ok(boxes * 2048 - boxes * 128 >= programs.MAX_PROGRAM_OVERFLOW, 'the group covers the read budget');
});

test('addLendRule refuses the shapes the contract refuses', () => {
  const base = { sid: 7, nextRule: 0, loanId: 12, pool: 971372237, batch: 1 };
  assert.throws(() => lending.addLendRule(ctx, { ...base, op: FolksOp.Borrow, underlying: 1, earmark: 5 }), /holds no funds/);
  assert.throws(() => lending.addLendRule(ctx, { ...base, op: FolksOp.Repay, underlying: 1 }), /needs an earmark/);
  assert.throws(() => lending.addLendRule(ctx, { ...base, op: FolksOp.Withdraw, underlying: 0 }), /must name it/);
});

test('moveRule: lending rules only, names both headers and both rule boxes', () => {
  const { txn, ruleId } = lending.moveRule(ctx, { sid: 7, ruleId: LEND | 3n, newSid: 9, newRule: 1 });
  assert.equal(ruleId, LEND | 1n);
  assert.deepEqual(args(txn).slice(1), [u64hex(7), u64hex(LEND | 3n), u64hex(9)]);
  assert.deepEqual(realNames(txn), [S(7), SR(7, LEND | 3n), S(9), SR(9, LEND | 1n), CM(0)].sort());
  assert.throws(() => lending.moveRule(ctx, { sid: 7, ruleId: 3, newSid: 9, newRule: 1 }), /only lending rules/);
});

test('setRuleRoute: into one rule names that rule and its asset; none clears', () => {
  const t = lending.setRuleRoute(ctx, { sid: 7, ruleId: LEND, kind: 'rule', mode: 'rate', value: 2500, destSid: 8, destRule: 2, destAsset: 31566704 });
  assert.deepEqual(args(t).slice(1), [u64hex(7), u64hex(LEND), u64hex(0), u64hex(2500), u64hex(4), u64hex(8), u64hex(2)]);
  assert.deepEqual(realNames(t), [S(7), SR(7, LEND), CM(0), SR(8, 2), CM(31566704)].sort());
  const off = lending.setRuleRoute(ctx, { sid: 7, ruleId: LEND, kind: 'none' });
  assert.deepEqual(args(off).slice(1), [u64hex(7), u64hex(LEND), u64hex(0), u64hex(0), u64hex(0), u64hex(0), u64hex(0)]);
  assert.throws(() => lending.setRuleRoute(ctx, { sid: 7, ruleId: LEND, kind: 'rule', mode: 'fixed', value: 1, destSid: 7, destRule: LEND, destAsset: 0 }), /itself/);
  assert.throws(() => lending.setRuleRoute(ctx, { sid: 7, ruleId: LEND, kind: 'owner', mode: 'rate', value: 10_001 }), /at most 10000/);
});

test('setProfitRule: the sp box, the target rule and its asset', () => {
  const t = lending.setProfitRule(ctx, { sid: 7, mode: 'fixed', value: 100, destSid: 8, destRule: LEND | 1n, destAsset: 31566704 });
  assert.equal(args(t)[0], hex(abi.PASSPORT.set_profit_rule.getSelector()));
  assert.deepEqual(args(t).slice(1), [u64hex(7), u64hex(1), u64hex(100), u64hex(8), u64hex(LEND | 1n)]);
  assert.deepEqual(realNames(t), [S(7), SP(7), SR(8, LEND | 1n), CM(31566704), CM(0)].sort());
});

test('folksDo: loan, op, pool, both assets, spend, blob; fl and cm boxes; escrow and loan app referenced', () => {
  const t = lending.folksDo(ctx, { loanId: 12, op: FolksOp.Repay, pool: 971372237, assetA: 31566704, assetB: 0, spend: 1_000_000, blob: new Uint8Array([1, 2, 3]), escrow: ESCROW, loanApp: GENERAL, fee: 6000 });
  assert.equal(args(t)[0], hex(abi.PASSPORT.folks_do.getSelector()));
  assert.deepEqual(args(t).slice(1, 7), [u64hex(12), u64hex(3), u64hex(971372237), u64hex(31566704), u64hex(0), u64hex(1_000_000)]);
  assert.deepEqual(realNames(t), [FL(12), CM(31566704), CM(0)].sort());
  assert.deepEqual((t.applicationCall?.foreignApps ?? []).map(Number), [971372237, GENERAL]);
  assert.equal(Number(t.fee), 6000);
});

// ── upgrade and link with the directory adopted (router brief items 1–2) ─────

const DIR = { directory: 3670912562, router: 3687031461, budget: 3544641019 };
const build = programs.BUILDS['full@1.1.3'];

test('upgradeGroup with a directory: [update, verify_update, set_directory, sync_contracts], one group id', () => {
  const g = upgradeGroup({ owner: OWNER, registry: 1, passport: PASSPORT, version: 1001003, line: 1001, approvalProgram: build.approval, clearProgram: build.clear, params: PARAMS, currentExtraPages: 5, directory: DIR });
  assert.equal(g.length, 4);
  assert.equal(g[0].applicationCall?.onComplete, algosdk.OnApplicationComplete.UpdateApplicationOC);
  assert.equal(hex(g[1].applicationCall!.appArgs[0]), hex(abi.REGISTRY.verify_update.getSelector()), 'verify_update right after the update');
  assert.equal(hex(g[2].applicationCall!.appArgs[0]), hex(abi.PASSPORT.set_directory.getSelector()));
  assert.equal(args(g[2])[1], u64hex(DIR.directory));
  assert.equal(hex(g[3].applicationCall!.appArgs[0]), hex(abi.PASSPORT.sync_contracts.getSelector()));
  assert.deepEqual((g[3].applicationCall?.foreignApps ?? []).map(Number), [DIR.directory, DIR.router, DIR.budget]);
  const gid = hex(g[0].group!);
  for (const t of g) assert.equal(hex(t.group!), gid);
  const plain = upgradeGroup({ owner: OWNER, registry: 1, passport: PASSPORT, version: 1001003, line: 1001, approvalProgram: build.approval, clearProgram: build.clear, params: PARAMS, currentExtraPages: 5 });
  assert.equal(plain.length, 2, 'no directory: the plain pair, as before');
});

test('linkGroup with a directory: [confirm_version, link_passport, set_directory, sync_contracts]', () => {
  const g = linkGroup({ owner: OWNER, registry: 1, passport: PASSPORT, version: 1001003, line: 1001, params: PARAMS, directory: DIR });
  assert.deepEqual(g.map((t) => hex(t.applicationCall!.appArgs[0])), [
    hex(abi.PASSPORT.confirm_version.getSelector()),
    hex(abi.REGISTRY.link_passport.getSelector()),
    hex(abi.PASSPORT.set_directory.getSelector()),
    hex(abi.PASSPORT.sync_contracts.getSelector()),
  ]);
  assert.equal(linkGroup({ owner: OWNER, registry: 1, passport: PASSPORT, version: 1001003, line: 1001, params: PARAMS }).length, 2);
});

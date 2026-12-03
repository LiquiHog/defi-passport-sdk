/** Owner-signed Folks unwinding (0.8.0): blob format and the folks_do group's resource layout. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { folksDo, abi, FolksOp } from '../dist/index.js';
import { PARAMS, PASSPORT, addr, ctx, hex } from './helpers.ts';

const ESCROW = addr(3), LOAN = 971388781n;
const USDC_POOL = { app: 971372237n, asset: 31566704n, fAsset: 971384592n, frAsset: 971384593n };
const ALGO_POOL = { app: 971368268n, asset: 0n, fAsset: 971381860n, frAsset: 971381861n };

/** Walk a blob the way the contract's _replay_folks / _replay_appl do, returning each record's type and app. */
function walk(blob: Uint8Array) {
  const out: { type: number; app?: bigint; nArgs?: number }[] = [];
  let pos = 0;
  const u64 = () => { const v = algosdk.bytesToBigInt(blob.slice(pos, pos + 8)); pos += 8; return v; };
  while (pos < blob.length) {
    const type = blob[pos++]!;
    if (type === 1) { pos += 32; u64(); out.push({ type }); }
    else if (type === 4) { pos += 32; u64(); u64(); out.push({ type }); }
    else if (type === 6) {
      const app = u64(); const n = blob[pos++]!;
      for (let i = 0; i < n; i++) { const len = (blob[pos]! << 8) | blob[pos + 1]!; pos += 2 + len; }
      for (const width of [32, 8, 8]) { const count = blob[pos]!; pos += 1 + width * count; }
      out.push({ type, app, nArgs: n });
    } else throw new Error(`bad type ${type} at ${pos - 1}`);
  }
  assert.equal(pos, blob.length, 'the blob parses exactly to its end');
  return out;
}

test('repay blob: an axfer of the underlying to the pool, then repay_with_txn on the loan app', () => {
  const blob = folksDo.repayBlob({ passport: PASSPORT, escrow: ESCROW, loanApp: LOAN, pool: USDC_POOL, amount: 60_000n, params: PARAMS });
  const recs = walk(blob);
  assert.deepEqual(recs.map((r) => r.type), [4, 6]);
  assert.equal(recs[1]!.app, LOAN);
  const algo = walk(folksDo.repayBlob({ passport: PASSPORT, escrow: ESCROW, loanApp: LOAN, pool: ALGO_POOL, amount: 1n, params: PARAMS }));
  assert.equal(algo[0]!.type, 1, 'an ALGO debt repays with a payment');
});

test('withdraw blob: refresh_prices on the adapter, reduce_collateral, then remove_collateral for a full exit', () => {
  const recs = walk(folksDo.withdrawBlob({ passport: PASSPORT, escrow: ESCROW, loanApp: LOAN, pool: ALGO_POOL, fAssetAmount: 1_000_000n, priceAssets: [0n, 31566704n], params: PARAMS }));
  assert.deepEqual(recs.map((r) => [r.type, r.app]), [[6, folksDo.FOLKS.ADAPTER], [6, LOAN], [6, LOAN]]);
  const partial = walk(folksDo.withdrawBlob({ passport: PASSPORT, escrow: ESCROW, loanApp: LOAN, pool: ALGO_POOL, fAssetAmount: 1n, priceAssets: [0n], clearSlot: false, params: PARAMS }));
  assert.equal(partial.length, 2);
});

test('folksDoGroup: pings repeat every account, chunk the apps and assets, and stay within the limits; folks_do last', () => {
  const blob = folksDo.repayBlob({ passport: PASSPORT, escrow: ESCROW, loanApp: LOAN, pool: USDC_POOL, amount: 60_000n, params: PARAMS });
  const g = folksDo.folksDoGroup(ctx, { loanId: 12, op: FolksOp.Repay, pool: USDC_POOL.app, assetA: USDC_POOL.asset, assetB: 0, spend: 60_000n, blob, escrow: ESCROW, loanApp: LOAN, fee: 6000, apps: [...folksDo.REPAY_APPS], assets: [USDC_POOL.frAsset], accounts: [folksDo.FOLKS.RESERVE] });
  const call = g[g.length - 1]!;
  assert.equal(hex(call.applicationCall!.appArgs[0]!), hex(abi.PASSPORT.folks_do.getSelector()));
  assert.equal(Number(call.fee), 6000);
  const pings = g.slice(0, -1);
  assert.ok(pings.length >= 1);
  const accounts = new Set<string>(), apps = new Set<bigint>(), assets = new Set<bigint>();
  for (const t of g) {
    const c = t.applicationCall!;
    const refs = c.accounts.length + c.foreignApps.length + c.foreignAssets.length + c.boxes.length;
    assert.ok(refs <= 8, `${refs} references`);
    assert.ok(c.accounts.length <= 4);
    c.accounts.forEach((a) => accounts.add(a.toString())); c.foreignApps.forEach((a) => apps.add(a)); c.foreignAssets.forEach((a) => assets.add(a));
  }
  for (const want of [ESCROW, folksDo.FOLKS.RESERVE, algosdk.getApplicationAddress(LOAN).toString(), algosdk.getApplicationAddress(USDC_POOL.app).toString(), algosdk.getApplicationAddress(folksDo.FOLKS.PM).toString()]) assert.ok(accounts.has(want), want);
  for (const want of [USDC_POOL.app, LOAN, folksDo.FOLKS.PM]) assert.ok(apps.has(want));
  for (const want of [USDC_POOL.asset, 0n, USDC_POOL.frAsset]) assert.ok(assets.has(want), String(want));
  assert.equal(g.length <= 16, true);
  assert.throws(() => folksDo.folksDoGroup(ctx, { loanId: 12, op: FolksOp.Repay, pool: 1, assetA: 1, assetB: 0, spend: 0, blob, escrow: ESCROW, loanApp: LOAN, fee: 1000 }), /positive/);
});

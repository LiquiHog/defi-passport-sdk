/**
 * Owner-signed Folks operations on 1.1.3+ (`folks_do`): unwinding a loan with no keeper. NEW IN 0.8.0.
 *
 * Owner exit is unconditional, so leaving must not depend on the keeper cranking a REPAY or WITHDRAW rule. `folks_do`
 * replays ONE Folks operation on the owner's own signature: no rule, no fee, no envelope; the owner pays the network
 * fee. The blob is the same one the keeper builds for a crank, with the PASSPORT as Folks' `u` and the loan's escrow.
 *
 * Ported from the keeper's measured builders (keeper/folks.py, deploy/passportkit.py `folks_do_group`, c8f95ca):
 *
 *   * repay: one `repay_with_txn` whose txn argument sends the underlying to the POOL; Folks refunds any excess.
 *   * withdraw: `reduce_collateral` (with a REAL `refresh_prices` as its appl argument, carrying the underlyings of
 *     every pool the loan holds) burning the escrow's whole fAsset, then `remove_collateral` for a full exit. Folks
 *     refuses reduce against outstanding debt, and `remove_loan` against remaining collateral: repay → withdraw → close.
 *   * resources: an asset HOLDING or an app LOCAL STATE is available only where both halves sit on the same
 *     transaction, and which pairs a Folks op needs isn't knowable from outside. So every account (the escrow and
 *     every referenced app's address) is repeated on each `ping`, and the apps and assets are chunked across them.
 *     Asset 0 is named, not filtered: an ALGO leg fails "unavailable Asset 0" without it.
 */
import {
  ABIMethod,
  AtomicTransactionComposer,
  getApplicationAddress,
  makeApplicationNoOpTxnFromObject,
  makeAssetTransferTxnWithSuggestedParamsFromObject,
  makeEmptyTransactionSigner,
  makePaymentTxnWithSuggestedParamsFromObject,
  type SuggestedParams,
  type Transaction,
} from 'algosdk';
import { PASSPORT } from './abi.js';
import { BOX, FolksOp } from './constants.js';
import { flat } from './create.js';
import { abiBytes, boxName, concat, u64 } from './encode.js';
import { arc2 } from './note.js';
import { boxRefsNeeded } from './pages.js';
import { MAX_PROGRAM_OVERFLOW } from './programs.js';
import type { Group, Num, PassportCtx } from './types.js';

/** Folks Finance V2 mainnet: pool manager, oracle adapter, the two oracles, and the reserve that takes repay interest. */
export const FOLKS = {
  PM: 971_350_278n,
  ADAPTER: 971_333_964n,
  O0: 1_040_271_396n,
  O1: 971_323_141n,
  RESERVE: 'Q5Q5FC5PTYQIUX5PGNTEW22UJHJHVVUEMMWV2LSG6MGT33YQ54ST7FEIGA',
} as const;

const M = {
  refresh_prices: ABIMethod.fromSignature('refresh_prices(uint64[],uint64[],application,application,application)void'),
  reduce_collateral: ABIMethod.fromSignature('reduce_collateral(appl,account,account,asset,asset,uint64,bool,application,application,application)void'),
  remove_collateral: ABIMethod.fromSignature('remove_collateral(account,asset,application)void'),
  repay_with_txn: ABIMethod.fromSignature('repay_with_txn(txn,account,account,account,asset,asset,bool,application,application)void'),
};

/** Pack session transactions into the passport's replay blob (asset 0 kept: Folks' ALGO legs need it). */
export function packFolksBlob(txns: readonly Transaction[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const b = (n: number) => Uint8Array.of(n);
  const u16 = (n: number) => Uint8Array.of((n >> 8) & 0xff, n & 0xff);
  for (const t of txns) {
    if (t.type === 'pay') {
      parts.push(b(1), t.payment!.receiver.publicKey, u64(t.payment!.amount));
    } else if (t.type === 'axfer') {
      parts.push(b(4), t.assetTransfer!.receiver.publicKey, u64(t.assetTransfer!.assetIndex), u64(t.assetTransfer!.amount));
    } else if (t.type === 'appl') {
      const c = t.applicationCall!;
      parts.push(b(6), u64(c.appIndex), b(c.appArgs.length), ...c.appArgs.flatMap((a) => [u16(a.length), a]));
      parts.push(b(c.accounts.length), ...c.accounts.map((a) => a.publicKey));
      parts.push(b(c.foreignApps.length), ...c.foreignApps.map((a) => u64(a)));
      parts.push(b(c.foreignAssets.length), ...c.foreignAssets.map((a) => u64(a)));
    } else {
      throw new Error(`a Folks session can't carry a ${t.type} transaction`);
    }
  }
  return concat(...parts);
}

/** Calls built with the PASSPORT's address as sender, as the ATC lays them out (txn/appl arguments placed before their call). */
function session(passport: Num, params: SuggestedParams, calls: { app: Num; method: ABIMethod; args: unknown[] }[]): Transaction[] {
  const atc = new AtomicTransactionComposer(), signer = makeEmptyTransactionSigner(), va = getApplicationAddress(BigInt(passport)).toString();
  for (const c of calls) {
    atc.addMethodCall({
      appID: BigInt(c.app), method: c.method, sender: va, suggestedParams: flat(params, 0), signer,
      methodArgs: c.args.map((a) => (a && typeof a === 'object' && 'type' in (a as object) ? { txn: a as Transaction, signer } : a)) as never,
      note: crypto.getRandomValues(new Uint8Array(4)),
    });
  }
  return atc.buildGroup().map((x) => { const t = x.txn; return t; });
}

export interface FolksPool { app: Num; asset: Num; fAsset: Num; frAsset: Num }

/** Repay `amount` of the pool's underlying (Folks refunds anything over the debt to the passport). */
export function repayBlob(a: { passport: Num; escrow: string; loanApp: Num; pool: FolksPool; amount: Num; params: SuggestedParams }): Uint8Array {
  const va = getApplicationAddress(BigInt(a.passport)).toString(), poolAddr = getApplicationAddress(BigInt(a.pool.app)).toString();
  const send = BigInt(a.pool.asset) === 0n
    ? makePaymentTxnWithSuggestedParamsFromObject({ sender: va, receiver: poolAddr, amount: BigInt(a.amount), suggestedParams: flat(a.params, 0) })
    : makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: va, receiver: poolAddr, amount: BigInt(a.amount), assetIndex: BigInt(a.pool.asset), suggestedParams: flat(a.params, 0) });
  return packFolksBlob(session(a.passport, a.params, [{ app: a.loanApp, method: M.repay_with_txn, args: [send, a.escrow, va, FOLKS.RESERVE, BigInt(a.pool.asset), BigInt(a.pool.frAsset), false, BigInt(a.pool.app), FOLKS.PM] }]));
}

/** Burn `fAssetAmount` of the escrow's fAsset for the underlying; `clearSlot` (a full exit) also removes the collateral slot. */
export function withdrawBlob(a: { passport: Num; escrow: string; loanApp: Num; pool: FolksPool; fAssetAmount: Num; priceAssets: Num[]; clearSlot?: boolean; params: SuggestedParams }): Uint8Array {
  const va = getApplicationAddress(BigInt(a.passport)).toString(), signer = makeEmptyTransactionSigner();
  // the refresh is the reduce's appl argument, never its own call (that duplicates it: loan pc=2902)
  const refreshAtc = new AtomicTransactionComposer();
  refreshAtc.addMethodCall({ appID: FOLKS.ADAPTER, method: M.refresh_prices, sender: va, suggestedParams: flat(a.params, 0), signer,
    methodArgs: [[], [...new Set(a.priceAssets.map(BigInt))].sort((x, y) => (x < y ? -1 : 1)), FOLKS.O0, FOLKS.O1, FOLKS.ADAPTER], note: crypto.getRandomValues(new Uint8Array(4)) });
  const refresh = refreshAtc.buildGroup()[0]!.txn;
  const calls: { app: Num; method: ABIMethod; args: unknown[] }[] = [
    { app: a.loanApp, method: M.reduce_collateral, args: [refresh, a.escrow, va, BigInt(a.pool.asset), BigInt(a.pool.fAsset), BigInt(a.fAssetAmount), true, BigInt(a.pool.app), FOLKS.PM, FOLKS.ADAPTER] },
  ];
  const txns = session(a.passport, a.params, calls);
  if (a.clearSlot !== false) txns.push(...session(a.passport, a.params, [{ app: a.loanApp, method: M.remove_collateral, args: [a.escrow, BigInt(a.pool.fAsset), BigInt(a.pool.app)] }]));
  return packFolksBlob(txns);
}

const MAX_REFS = 8, MAX_ACCOUNTS = 4;

/**
 * `[ping…, folks_do]`, one Folks operation on the owner's signature. `fee` pools the whole group's cost: every replayed
 * transaction runs with fee 0, so the call carries them all (a repay needs about 6,000 µALGO; a withdraw with its
 * refresh more). `spend` is the exact amount for deposit/borrow, the CEILING for a repay, the FLOOR for a withdraw.
 */
export function folksDoGroup(ctx: PassportCtx, a: {
  loanId: Num; op: FolksOp; pool: Num; assetA: Num; assetB: Num; spend: Num; blob: Uint8Array; escrow: string; loanApp: Num;
  fee: number; apps?: Num[]; assets?: Num[]; accounts?: string[]; pad?: number;
}): Group {
  if (BigInt(a.spend) <= 0n) throw new RangeError('spend must be positive');
  const p = BigInt(ctx.passport);
  const call = makeApplicationNoOpTxnFromObject({
    sender: ctx.owner, suggestedParams: flat(ctx.params, a.fee), appIndex: p, note: arc2('folks_do', { loan: a.loanId }),
    appArgs: [PASSPORT.folks_do.getSelector(), u64(a.loanId), u64(a.op), u64(a.pool), u64(a.assetA), u64(a.assetB), u64(a.spend), abiBytes(a.blob)],
    foreignApps: [BigInt(a.pool), BigInt(a.loanApp)],
    boxes: [{ appIndex: p, name: boxName(BOX.loan, a.loanId) }, { appIndex: p, name: boxName(BOX.committed, a.assetA) },
      // read budget for the largest bundled program, like every other builder (1.1.3 alone draws 4,089 B over the cap)
      ...Array.from({ length: Math.min(4, a.pad ?? Math.max(0, boxRefsNeeded(MAX_PROGRAM_OVERFLOW, 2) - 2)) }, () => ({ appIndex: 0n, name: new Uint8Array() }))],
  });
  const appIds = [...new Set([BigInt(a.pool), BigInt(a.loanApp), ...(a.apps ?? []).map(BigInt)])];
  const items: ['app' | 'asset', bigint][] = [...appIds.map((x) => ['app', x] as ['app', bigint]), ...[...new Set([BigInt(a.assetA), BigInt(a.assetB), ...(a.assets ?? []).map(BigInt)])].map((x) => ['asset', x] as ['asset', bigint])];
  // every referenced app's address is a potential asset holder; the passport's own account needs no reference
  const accts = [...new Set([a.escrow, ...appIds.map((x) => getApplicationAddress(x).toString()), ...(a.accounts ?? [])])];
  const pings: Transaction[] = [];
  for (let ai = 0; ai < accts.length; ai += MAX_ACCOUNTS) {
    const chunkA = accts.slice(ai, ai + MAX_ACCOUNTS), room = MAX_REFS - chunkA.length;
    for (let ii = 0; ii < items.length; ii += room) {
      const chunkI = items.slice(ii, ii + room);
      const apps = chunkI.filter(([k]) => k === 'app').map(([, v]) => v), assets = chunkI.filter(([k]) => k === 'asset').map(([, v]) => v);
      pings.push(makeApplicationNoOpTxnFromObject({
        sender: ctx.owner, suggestedParams: flat(ctx.params, 1000), appIndex: p, appArgs: [PASSPORT.ping.getSelector()], note: Uint8Array.of(ai, ii),
        accounts: chunkA, ...(apps.length ? { foreignApps: apps } : {}), ...(assets.length ? { foreignAssets: assets } : {}),
      }));
    }
  }
  return [...pings, call];
}

/**
 * Pooled fees `folks_do` needs, measured on chain (1.1.3, 3 Dec): a repay 12,000 µALGO (8,000 was refused "group fee
 * too small" inside the loan app), a full withdraw with its price refresh 16,000.
 */
export const FOLKS_DO_FEE = { repay: 12_000, withdraw: 16_000 } as const;

/** The apps a repay / withdraw blob touches besides the pool and loan app (for `folksDoGroup`'s `apps`). */
export const REPAY_APPS: readonly bigint[] = [FOLKS.PM];
export const WITHDRAW_APPS: readonly bigint[] = [FOLKS.PM, FOLKS.ADAPTER, FOLKS.O0, FOLKS.O1];

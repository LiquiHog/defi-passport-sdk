/**
 * Lending ACCOUNTS — the v1.1.3 shape. NEW IN 0.7.0.
 *
 * In 1.1.2 a loan was a `Folks` strategy and its rules were the operations. From 1.1.3:
 *
 * - A LOAN is its own record, `fl`+loan_id, opened with no strategy and no asset (`openLoan`). Its id comes
 *   from `order_count`, the counter strategy ids come from, so it never collides with a sid — and an old loan's
 *   id IS its old strategy id, which is why every 1.1.2 `fl` box is already a valid 1.1.3 loan.
 * - A LENDING RULE (deposit / withdraw / borrow / repay) sits in ANY strategy and names its loan
 *   (`addLendRule`). Its id has bit 63 set (`LEND_BIT`), which is the whole of what makes it lending. The
 *   strategy lends it gas, profit routing (unless the rule has its own, `setRuleRoute`) and, for a repay in its
 *   quote asset, its reserve.
 * - `folksDo` is one Folks operation on the owner's own signature, with no rule.
 *
 * PICK BY BUILD. A 1.1.2 passport keeps `folks.openLoanV112` and `restore_strategy` until its owner upgrades;
 * none of these methods exist there. Check `build.label` from `programs.buildForVersion` (or the passport's
 * version) before offering any of them.
 */
import { decodeAddress, makeApplicationNoOpTxnFromObject, type BoxReference, type Transaction } from 'algosdk';
import { PASSPORT } from './abi.js';
import { BOX, FOLKS_LOAN_APPS, FolksOp } from './constants.js';
import { flat } from './create.js';
import { abiBytes, boxName, folksTail, u64 } from './encode.js';
import { arc2 } from './note.js';
import { boxRefsNeeded, padBoxes } from './pages.js';
import { MAX_PROGRAM_OVERFLOW } from './programs.js';
import type { FolksTailSpec, Group, Num, PassportCtx } from './types.js';

/** Bit 63 of a rule id marks a lending rule (`sr` box of 120 B, or 160 B with its own routing). */
export const LEND_BIT = 1n << 63n;
/** `fl`+loan_id: escrow (32 B) then loan app (u64). */
export const FL_LEN = 40;
/** A lending rule's box: prelude 32 + Folks tail 72 + loan id at 104 + fee bps at 112. */
export const LEND_RULE_LEN = 120;
/** With its own routing (`set_rule_route`): + 40 B in the `sp` layout. */
export const LEND_RULE_ROUTED_LEN = 160;

export const isLendRule = (ruleId: Num): boolean => (BigInt(ruleId) & LEND_BIT) !== 0n;

const cm = (p: bigint, asset: Num): BoxReference => ({ appIndex: p, name: boxName(BOX.committed, asset) });
const s = (p: bigint, sid: Num): BoxReference => ({ appIndex: p, name: boxName(BOX.strategy, sid) });
const sr = (p: bigint, sid: Num, rule: Num): BoxReference => ({ appIndex: p, name: boxName(BOX.rule, sid, rule) });
const fl = (p: bigint, loan: Num): BoxReference => ({ appIndex: p, name: boxName(BOX.loan, loan) });
const sp = (p: bigint, sid: Num): BoxReference => ({ appIndex: p, name: boxName(BOX.profit, sid) });
const uniq = (boxes: BoxReference[]): BoxReference[] => {
  const seen = new Set<string>();
  return boxes.filter((b) => {
    const k = `${b.appIndex}:${Array.from(b.name).join(',')}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
};
const assetRefs = (...assets: Num[]): number[] => [...new Set(assets.map(Number).filter((a) => a !== 0))];

function call(
  ctx: PassportCtx,
  method: { name: string; getSelector(): Uint8Array },
  args: Uint8Array[],
  o: { boxes?: BoxReference[]; apps?: Num[]; assets?: Num[]; accounts?: string[]; fee?: number; pad?: boolean; note?: Record<string, Num | string> } = {},
): Transaction {
  const boxes = uniq(o.boxes ?? []);
  const padded = o.pad === false ? boxes : padBoxes(boxes, MAX_PROGRAM_OVERFLOW);
  return makeApplicationNoOpTxnFromObject({
    sender: ctx.owner,
    suggestedParams: flat(ctx.params, o.fee ?? 1000),
    appIndex: BigInt(ctx.passport),
    appArgs: [method.getSelector(), ...args],
    note: arc2(method.name, o.note ?? {}),
    ...(padded.length ? { boxes: padded } : {}),
    ...(o.apps?.length ? { foreignApps: o.apps.map(Number) } : {}),
    ...(o.assets?.length ? { foreignAssets: o.assets.map(Number) } : {}),
    ...(o.accounts?.length ? { accounts: o.accounts } : {}),
  });
}

function assertLoanApp(loanApp: Num): void {
  if (!FOLKS_LOAN_APPS.includes(BigInt(loanApp))) {
    throw new RangeError(`loan app ${loanApp} is not one the contract accepts: ${FOLKS_LOAN_APPS.join(', ')}`);
  }
}

/**
 * Open a Folks loan as a passport account. Fee 3,000 (two inner transactions, as in 1.1.2). The escrow must
 * already be funded and rekeyed to the passport (`folks.fundEscrow`, `folks.rekeyEscrow`).
 *
 * `loanId` is the id the contract will return: `order_count + 1`, from `read.nextSid` (the same counter). It
 * names the `fl` box the call creates; if anything opens a strategy or loan first, the box reference is wrong
 * and the call fails cleanly, so read it right before signing.
 */
export function openLoan(ctx: PassportCtx, a: { escrow: string; loanApp: Num; loanId: Num }): Transaction {
  assertLoanApp(a.loanApp);
  const p = BigInt(ctx.passport);
  return call(ctx, PASSPORT.open_loan, [decodeAddress(a.escrow).publicKey, u64(a.loanApp)], {
    accounts: [a.escrow],
    apps: [a.loanApp],
    boxes: [fl(p, a.loanId), cm(p, 0)],
    fee: 3000,
    note: { loan: a.loanId },
  });
}

/** What a lending rule does and draws. The same four proven shapes as `folks.folksRule`. */
export interface LendRuleSpec extends FolksTailSpec {
  sid: Num;
  /** `read.nextRuleId` for `sid` — the header's counter, WITHOUT the lending bit; the builder adds it. */
  nextRule: Num;
  loanId: Num;
  /** 0 for ALGO on a deposit or withdrawal of an ALGO pool; the borrow asset on a borrow or repay. */
  underlying: Num;
  /** The pool's fAsset. Required for deposit and withdraw; must be absent otherwise. */
  fAsset?: Num;
  /** What the rule may draw. Required for deposit and repay; refused otherwise. */
  earmark?: Num;
}

/** The prelude a Folks op needs, refusing what the contract refuses (shared with `folks.folksRule`). */
export function lendPrelude(r: { op: FolksOp; underlying: Num; fAsset?: Num | undefined; earmark?: Num | undefined }) {
  const drawing = r.op === FolksOp.Deposit || r.op === FolksOp.Repay;
  const movesFAsset = r.op === FolksOp.Deposit || r.op === FolksOp.Withdraw;
  const earmark = BigInt(r.earmark ?? 0);
  const fAsset = BigInt(r.fAsset ?? 0);
  if (drawing && earmark <= 0n) throw new RangeError(`a ${FolksOp[r.op]} rule needs an earmark — the amount it may draw`);
  if (!drawing && earmark !== 0n) throw new RangeError(`a ${FolksOp[r.op]} rule holds no funds — its proceeds arrive free; the contract refuses an earmark`);
  if (movesFAsset && fAsset === 0n) throw new RangeError(`a ${FolksOp[r.op]} rule moves the pool's fAsset and must name it`);
  if (!movesFAsset && fAsset !== 0n) throw new RangeError(`a ${FolksOp[r.op]} rule moves no fAsset; leave it unset`);
  return { assetA: BigInt(r.underlying), committedA: earmark, assetB: fAsset, committedB: 0n };
}

/**
 * Add a lending rule on loan `loanId` to strategy `sid` (any type). Returns `[add_lend_rule, ping]` and the
 * rule's id (`nextRule | LEND_BIT`).
 *
 * TWO TRANSACTIONS because of references: the registry (the lending fee is read from it and locked into the
 * rule), both assets, and six boxes — `s`+sid, `sr`+sid+rule, `fl`+loan, `cm`+a, `cm`+b, `cm`+0 — are more
 * than one transaction's eight. A box named anywhere in a group serves every member, so the committed-ledger
 * boxes ride on an owner `ping`.
 */
export function addLendRule(ctx: PassportCtx, r: LendRuleSpec): { txns: Group; ruleId: bigint } {
  const p = BigInt(ctx.passport);
  const pre = lendPrelude(r);
  const ruleId = BigInt(r.nextRule) | LEND_BIT;
  const own = [s(p, r.sid), sr(p, r.sid, ruleId), fl(p, r.loanId), cm(p, 0)];
  const ledger = uniq([cm(p, pre.assetA), cm(p, pre.assetB)]).filter((b) => !own.some((o) => Array.from(o.name).join() === Array.from(b.name).join()));
  const add = call(
    ctx,
    PASSPORT.add_lend_rule,
    [u64(r.sid), u64(r.loanId), u64(pre.assetA), u64(pre.committedA), u64(pre.assetB), u64(pre.committedB), abiBytes(folksTail(r))],
    { apps: [ctx.registry], assets: assetRefs(pre.assetA, pre.assetB), boxes: own, pad: false, note: { sid: r.sid, loan: r.loanId } },
  );
  // The group's read budget: a repay in ALGO names only the four own boxes, which 2.1.1's draw outgrows. The ping has
  // the slot room, so it carries any empties the pair still needs.
  const empties = Math.max(0, boxRefsNeeded(MAX_PROGRAM_OVERFLOW, own.length + ledger.length) - own.length - ledger.length);
  const ping = call(ctx, PASSPORT.ping, [], { boxes: [...ledger, ...Array.from({ length: empties }, () => ({ appIndex: 0n, name: new Uint8Array(0) }))], pad: false });
  return { txns: [add, ping], ruleId };
}

/**
 * Re-attach a lending rule to another strategy, keeping its prelude, envelope and runtime (so a borrow cap's
 * `done` is not reset). `newRule` is `read.nextRuleId(newSid)`, without the bit. Returns the new id.
 */
export function moveRule(ctx: PassportCtx, a: { sid: Num; ruleId: Num; newSid: Num; newRule: Num }): { txn: Transaction; ruleId: bigint } {
  if (!isLendRule(a.ruleId)) throw new RangeError('only lending rules move');
  if (BigInt(a.sid) === BigInt(a.newSid)) throw new RangeError('the rule is already in that strategy');
  const p = BigInt(ctx.passport);
  const ruleId = BigInt(a.newRule) | LEND_BIT;
  const txn = call(ctx, PASSPORT.move_rule, [u64(a.sid), u64(a.ruleId), u64(a.newSid)], {
    boxes: [s(p, a.sid), sr(p, a.sid, a.ruleId), s(p, a.newSid), sr(p, a.newSid, ruleId), cm(p, 0)],
    note: { sid: a.sid },
  });
  return { txn, ruleId };
}

const ROUTE_KIND = { none: 0, owner: 1, reserve: 2, gas: 3, rule: 4 } as const;
export type RuleRoute =
  | { kind: 'none' }
  | { kind: 'owner' | 'gas'; mode: 'rate' | 'fixed'; value: Num }
  /** Into another strategy's quote pool; `destAsset` is that strategy's quote asset. */
  | { kind: 'reserve'; mode: 'rate' | 'fixed'; value: Num; destSid: Num; destAsset: Num }
  /** Into one rule's funding; `destAsset` is the asset that rule spends (its prelude's asset A). */
  | { kind: 'rule'; mode: 'rate' | 'fixed'; value: Num; destSid: Num; destRule: Num; destAsset: Num };

function checkSkim(mode: 'rate' | 'fixed', value: Num): bigint {
  const v = BigInt(value);
  if (v <= 0n) throw new RangeError('skim value must be positive');
  if (mode === 'rate' && v > 10_000n) throw new RangeError(`a rate is basis points, so at most 10000 (got ${v})`);
  return v;
}

/** A lending rule's own routing for its borrow or withdraw proceeds; `none` falls back to the strategy's. */
export function setRuleRoute(ctx: PassportCtx, a: { sid: Num; ruleId: Num } & RuleRoute): Transaction {
  if (!isLendRule(a.ruleId)) throw new RangeError('lending rules only');
  const p = BigInt(ctx.passport);
  const boxes = [s(p, a.sid), sr(p, a.sid, a.ruleId), cm(p, 0)];
  if (a.kind === 'none') {
    return call(ctx, PASSPORT.set_rule_route, [u64(a.sid), u64(a.ruleId), u64(0), u64(0), u64(0), u64(0), u64(0)], { boxes, note: { sid: a.sid } });
  }
  const value = checkSkim(a.mode, a.value);
  let destSid = 0n, destRule = 0n;
  if (a.kind === 'reserve') {
    destSid = BigInt(a.destSid);
    boxes.push(s(p, destSid), cm(p, a.destAsset));
  } else if (a.kind === 'rule') {
    destSid = BigInt(a.destSid); destRule = BigInt(a.destRule);
    if (destSid === BigInt(a.sid) && destRule === BigInt(a.ruleId)) throw new RangeError('a rule cannot route into itself');
    boxes.push(sr(p, destSid, destRule), cm(p, a.destAsset));
  }
  return call(
    ctx,
    PASSPORT.set_rule_route,
    [u64(a.sid), u64(a.ruleId), u64(a.mode === 'rate' ? 0 : 1), u64(value), u64(ROUTE_KIND[a.kind]), u64(destSid), u64(destRule)],
    { boxes, note: { sid: a.sid } },
  );
}

/**
 * Route a strategy's profits into ONE rule's funding (`set_profit_rule`) — for a loan owing two assets, which
 * one shared quote pool cannot serve. Clearing is `strategy.setProfit({ kind: 'none' })`.
 */
export function setProfitRule(ctx: PassportCtx, a: { sid: Num; mode: 'rate' | 'fixed'; value: Num; destSid: Num; destRule: Num; destAsset: Num }): Transaction {
  const value = checkSkim(a.mode, a.value);
  if (BigInt(a.destSid) === BigInt(a.sid)) throw new RangeError('a strategy cannot route into itself');
  const p = BigInt(ctx.passport);
  return call(ctx, PASSPORT.set_profit_rule, [u64(a.sid), u64(a.mode === 'rate' ? 0 : 1), u64(value), u64(a.destSid), u64(a.destRule)], {
    boxes: [s(p, a.sid), sp(p, a.sid), sr(p, a.destSid, a.destRule), cm(p, a.destAsset), cm(p, 0)],
    note: { sid: a.sid },
  });
}

/**
 * One Folks operation on the owner's signature (`folks_do`). `blob` is the Folks session the passport replays;
 * the inner calls it makes need their own references (pool, oracle, loan app, escrow and assets), so pass the
 * ones the blob was built with in `apps`/`assets`, and the fee that covers its inner transactions.
 * `spend` is the exact amount for a deposit or borrow, the ceiling for a repay, and the floor for a withdraw.
 */
export function folksDo(
  ctx: PassportCtx,
  a: { loanId: Num; op: FolksOp; pool: Num; assetA: Num; assetB: Num; spend: Num; blob: Uint8Array; escrow: string; loanApp: Num; fee: number; apps?: Num[]; assets?: Num[] },
): Transaction {
  if (BigInt(a.spend) <= 0n) throw new RangeError('spend must be positive');
  const p = BigInt(ctx.passport);
  const apps = [...new Set([BigInt(a.pool), BigInt(a.loanApp), ...(a.apps ?? []).map(BigInt)])];
  return call(ctx, PASSPORT.folks_do, [u64(a.loanId), u64(a.op), u64(a.pool), u64(a.assetA), u64(a.assetB), u64(a.spend), abiBytes(a.blob)], {
    accounts: [a.escrow],
    apps,
    assets: assetRefs(a.assetA, a.assetB, ...(a.assets ?? [])),
    boxes: [fl(p, a.loanId), cm(p, a.assetA), cm(p, 0)],
    fee: a.fee,
    note: { loan: a.loanId },
  });
}

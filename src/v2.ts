/**
 * Passport v2.0: creation on the v2 registry. NEW IN 0.8.0.
 *
 * WHAT IS DIFFERENT FROM 1.x
 *
 * - A separate registry. v2 passports are created on the v2 registry, which is itself off the Ed25519 curve. v1
 *   passports stay on the v1 registry, so a client carries two registry ids (keep the v2 one a single config value).
 * - A bigger creation shape: 24 global uints, 8 byte slices and 7 extra pages. The v2 registry refuses less ("passport
 *   needs spare global uint slots" / "… byte slots" / "passport needs the full program pages").
 * - `create_entry` costs 24,000 µALGO: itself, its inner `passport_of` on the v1 registry, and up to 22 OpUps for
 *   the curve check. It names the v1 registry, plus the owner's indexed v1 passport if one exists, and the
 *   `e`+owner box ON THE V1 REGISTRY, so it can refuse an owner who still has a live v1 passport ("tear down your v1
 *   passport first").
 * - A fourth transaction carries read budget: `passport_of(zero address)` on the v2 registry, with `e`+zero and three
 *   empty references.
 *
 * EVERY V2 PASSPORT IS OFF THE CURVE, AND THAT IS DECIDED AT RANDOM
 *
 * An application's id is the ledger's transaction counter where its create executes, and its address follows from
 * the id. The registry refuses the whole group, at no cost, when that address is on the Ed25519 curve: "passport
 * address is on the Ed25519 curve". About half of all ids are refused. So a client:
 *
 * 1. has the owner sign `createVariantsV2` in ONE approval: the group, and the same group behind a zero-ALGO
 *    self-payment, which moves the create one place along the block and gives a second, independent draw;
 * 2. submits them round after round, WAITING FOR A NEW ROUND between tries (same-round retries land at the same
 *    position and are refused identically: 12 in a row were seen), for up to about 40 tries;
 * 3. TREATS EVERY SUBMIT ERROR AS UNKNOWN, NOT AS A REFUSAL. A node can refuse a group at its own pool and still have
 *    relayed it, so it lands one round later at another position (seen on 2026-12-03, round 67,540,057). Before every
 *    retry, call `landedPassport`: when the owner's `e` box names a new app, the create landed. Link that id and
 *    never create again. At most one can land: the registry refuses a second live passport.
 *
 * A simulate pre-check is only a guess, because its id is not the id the block will assign.
 */
import {
  assignGroupID,
  encodeAddress,
  encodeUnsignedTransaction,
  getApplicationAddress,
  makeApplicationCreateTxnFromObject,
  makeApplicationNoOpTxnFromObject,
  makePaymentTxnWithSuggestedParamsFromObject,
  OnApplicationComplete,
  type Algodv2,
  type SuggestedParams,
  type Transaction,
} from 'algosdk';
import { PASSPORT, REGISTRY } from './abi.js';
import { INDEX_BOX_MBR, REG_BOX } from './constants.js';
import { flat } from './create.js';
import { addrBox, boxName, u64 } from './encode.js';
import { arc2 } from './note.js';
import { padBoxes, programBytes, programFee } from './pages.js';
import { MAX_PROGRAM_OVERFLOW } from './programs.js';
import { findPassport } from './read.js';
import type { Group, Num } from './types.js';

/** The v2 creation shape. The v2 registry refuses less. */
export const V2_GLOBAL_UINTS = 24;
export const V2_GLOBAL_BYTES = 8;
export const V2_EXTRA_PAGES = 7;
/** `create_entry` on the v2 registry: itself, the inner `passport_of`, and up to 22 OpUps for the curve check. */
export const V2_CREATE_ENTRY_FEE = 24_000;
/** Each round's draw: about half of all ids are refused for being on the curve. Allow this many tries. */
export const V2_CREATE_TRIES = 40;
/** Plain signatures add about this much to each transaction's encoded size (sig field + key). */
const SIG_BYTES = 71;
const ZERO_ADDRESS = new Uint8Array(32);

/** Min-balance a v2 passport's creator pays for the app: base, schema, and its pages. */
export const V2_APP_MIN_BALANCE = 100_000 + 28_500 * V2_GLOBAL_UINTS + 50_000 * V2_GLOBAL_BYTES + 100_000 * V2_EXTRA_PAGES;

export interface CreateV2Args {
  owner: string;
  /** The v2 registry. */
  registry: Num;
  /** The v1 registry the v2 registry is linked to (`set_v1_registry`). */
  v1Registry: Num;
  /** The owner's indexed v1 passport, if their `e` box on the v1 registry names one (`read.findPassport`). */
  v1Passport?: Num | undefined;
  params: SuggestedParams;
  /** The 2.x bytes this owner is entitled to (`programs.buildForVersion` on the v2 registry). */
  approvalProgram: Uint8Array;
  clearProgram: Uint8Array;
  /** From `read.entitled` on the v2 registry: the LINE and VERSION, to name `h`+line and `v`+version. */
  entitledLine: Num;
  entitledVersion: Num;
  /**
   * The pool's minimum fee per byte (`params.fee` from `getTransactionParams`, when the node reports congestion).
   * The group is about 17.7 KB signed, so even 2 µALGO/B is about 35,400 µALGO. Zero or absent: no surcharge.
   */
  feePerByte?: Num | undefined;
}

/**
 * `[payment, passport create, create_entry, read-budget carrier]` on the v2 registry. Signed as is, it is ONE draw per
 * round. Prefer `createVariantsV2`, which gives two.
 */
export function createGroupV2(a: CreateV2Args): Group {
  const g = buildV2(a);
  surcharge(g, a.feePerByte, 1);
  return assignGroupID(g);
}

function buildV2(a: CreateV2Args): Transaction[] {
  const registry = BigInt(a.registry);
  const v1 = BigInt(a.v1Registry);
  // `testing` is always 0, for the reason createGroup gives: the gates it turns off protect the owner.
  const pay = makePaymentTxnWithSuggestedParamsFromObject({
    note: arc2('index_mbr'),
    sender: a.owner,
    receiver: getApplicationAddress(registry).toString(),
    amount: INDEX_BOX_MBR,
    suggestedParams: flat(a.params, 1000),
  });
  const create = makeApplicationCreateTxnFromObject({
    note: arc2('create'),
    sender: a.owner,
    suggestedParams: flat(a.params, programFee(programBytes({ approval: a.approvalProgram, clear: a.clearProgram }))),
    onComplete: OnApplicationComplete.NoOpOC,
    approvalProgram: a.approvalProgram,
    clearProgram: a.clearProgram,
    numGlobalInts: V2_GLOBAL_UINTS,
    numGlobalByteSlices: V2_GLOBAL_BYTES,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    extraPages: V2_EXTRA_PAGES,
    appArgs: [PASSPORT.create.getSelector(), u64(registry), u64(0)],
  });
  const own = [
    { appIndex: registry, name: addrBox(REG_BOX.owner, a.owner) },
    { appIndex: registry, name: boxName(REG_BOX.version, a.entitledVersion) },
    { appIndex: registry, name: addrBox(REG_BOX.beta, a.owner) },
    { appIndex: registry, name: boxName(REG_BOX.head, a.entitledLine) },
    // the owner's forward index ON THE V1 REGISTRY: create_entry asks it whether a v1 passport is still live
    { appIndex: v1, name: addrBox(REG_BOX.owner, a.owner) },
  ];
  const entry = makeApplicationNoOpTxnFromObject({
    note: arc2('create_entry'),
    sender: a.owner,
    suggestedParams: flat(a.params, V2_CREATE_ENTRY_FEE),
    appIndex: registry,
    appArgs: [REGISTRY.create_entry.getSelector()],
    foreignApps: [v1, ...(a.v1Passport ? [BigInt(a.v1Passport)] : [])].map(Number),
    boxes: padBoxes(own, MAX_PROGRAM_OVERFLOW),
  });
  const carrier = makeApplicationNoOpTxnFromObject({
    note: arc2('read_budget'),
    sender: a.owner,
    suggestedParams: flat(a.params, 1000),
    appIndex: registry,
    appArgs: [REGISTRY.passport_of.getSelector(), ZERO_ADDRESS],
    boxes: [
      { appIndex: registry, name: addrBox(REG_BOX.owner, encodeAddress(ZERO_ADDRESS)) },
      { appIndex: 0n, name: new Uint8Array() },
      { appIndex: 0n, name: new Uint8Array() },
      { appIndex: 0n, name: new Uint8Array() },
    ],
  });
  return [pay, create, entry, carrier];
}

/**
 * The two groups the owner signs in ONE approval: the plain group, and the same group behind a zero-ALGO self-payment
 * (fee 1,000), which shifts the create one place along the block for an independent draw. Each is its own atomic
 * group with its own id. Submit both every round; at most one can land.
 */
export function createVariantsV2(a: CreateV2Args): [Group, Group] {
  const plain = createGroupV2(a);
  const nudged = buildV2(a);
  const self = makePaymentTxnWithSuggestedParamsFromObject({
    note: arc2('create_position'),
    sender: a.owner,
    receiver: a.owner,
    amount: 0n,
    suggestedParams: flat(a.params, 1000),
  });
  const second = [self, ...nudged];
  surcharge(second, a.feePerByte, 2);
  return [plain, assignGroupID(second)];
}

/**
 * Raise the create's fee so the group pays the pool's per-byte minimum: each transaction must carry
 * max(min fee, feePerByte × its signed size), and fees pool across a group, so the shortfall goes on one transaction.
 */
function surcharge(group: Transaction[], feePerByte: Num | undefined, createAt: number): void {
  const fpb = BigInt(feePerByte ?? 0);
  if (fpb <= 0n) return;
  let short = 0n;
  for (const t of group) {
    const size = BigInt(encodeUnsignedTransaction(t).length + SIG_BYTES);
    const need = fpb * size > 1000n ? fpb * size : 1000n;
    if (need > t.fee) short += need - t.fee;
  }
  if (short > 0n) group[createAt]!.fee += short;
}

/** The fee the group will carry in all, for the review screen. */
export const groupFee = (group: readonly Transaction[]): bigint => group.reduce((n, t) => n + t.fee, 0n);

/**
 * DID A CREATE LAND? Call before the first attempt (to get `before`) and before EVERY retry. A new id in the owner's
 * `e` box on the v2 registry means a create landed, possibly one whose submit errored. Link it; don't create again.
 */
export async function landedPassport(algod: Algodv2, registry: Num, owner: string, before: bigint | null | undefined): Promise<bigint | undefined> {
  const now = await findPassport(algod, registry, owner);
  return now && now !== (before ?? 0n) ? now : undefined;
}

/** The refusal an on-curve id gets, as the registry's source map spells it. */
export const ON_CURVE = 'passport address is on the Ed25519 curve';

/**
 * Where the v2 registry build asserts it (registry_pq_out, 3,672 B, page hash 6fc06dbd…2370). A node reports a
 * registry refusal as a bare `assert failed pc=N … app=<registry>`; the message lives only in the source map.
 */
export const ON_CURVE_PCS: readonly number[] = [2597];

/** Is this simulate or submit failure the registry's on-curve refusal (expected about half the time, free, retry)? */
export function isOnCurve(failure: string, registry?: Num): boolean {
  if (failure.includes(ON_CURVE)) return true;
  const pc = /pc=(\d+)/.exec(failure)?.[1], app = /app=(\d+)/.exec(failure)?.[1];
  return pc !== undefined && ON_CURVE_PCS.includes(Number(pc)) && (registry === undefined || app === undefined || BigInt(app) === BigInt(registry));
}

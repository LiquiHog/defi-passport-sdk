/** v2.0 creation (0.8.0): the four-transaction group, its two signed variants, the per-byte fee, landed detection. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import algosdk from 'algosdk';
import { v2, abi, programs } from '../dist/index.js';
import { addrBox, boxName } from '../dist/encode.js';
import { REG_BOX } from '../dist/constants.js';
import { PARAMS, OWNER, hex } from './helpers.ts';

const R2 = 3795139299, R1 = 3795138807, V1P = 3700031891;
const build = programs.BUILDS['stable@2.0.0'];
const base = { owner: OWNER, registry: R2, v1Registry: R1, params: PARAMS, approvalProgram: build.approval, clearProgram: build.clear, entitledLine: 2000, entitledVersion: 2000000 };
const names = (t: algosdk.Transaction) => (t.applicationCall?.boxes ?? []).map((b) => `${b.appIndex}:${hex(b.name)}`);
const sel = (t: algosdk.Transaction) => hex(t.applicationCall!.appArgs[0]!);

test('createGroupV2: [payment, create, create_entry, carrier] with the v2 shape', () => {
  const g = v2.createGroupV2(base);
  assert.equal(g.length, 4);
  const [pay, create, entry, carrier] = g;
  assert.equal(pay!.payment?.receiver.toString(), algosdk.getApplicationAddress(R2).toString());
  const c = create!.applicationCall!;
  assert.equal(c.numGlobalInts, 24);
  assert.equal(c.numGlobalByteSlices, 8);
  assert.equal(c.extraPages, 7);
  assert.equal(hex(c.appArgs[0]!), hex(abi.PASSPORT.create.getSelector()));
  assert.equal(hex(c.appArgs[2]!), '0000000000000000', 'testing is always 0');
  assert.equal(sel(entry!), hex(abi.REGISTRY.create_entry.getSelector()));
  assert.equal(Number(entry!.fee), 24_000);
  assert.equal(sel(carrier!), hex(abi.REGISTRY.passport_of.getSelector()));
  assert.equal(hex(carrier!.applicationCall!.appArgs[1]!), '00'.repeat(32), 'passport_of(zero address)');
  const gid = hex(g[0]!.group!);
  for (const t of g) assert.equal(hex(t.group!), gid);
});

test('create_entry names the v1 registry, the owner\'s v1 passport, and e+owner ON THE V1 REGISTRY', () => {
  const entry = v2.createGroupV2({ ...base, v1Passport: V1P })[2]!;
  assert.deepEqual((entry.applicationCall?.foreignApps ?? []).map(Number), [R1, V1P]);
  const n = names(entry);
  assert.ok(n.includes(`${R1}:${hex(addrBox(REG_BOX.owner, OWNER))}`), 'e+owner on the v1 registry');
  for (const box of [addrBox(REG_BOX.owner, OWNER), boxName(REG_BOX.version, 2000000), addrBox(REG_BOX.beta, OWNER), boxName(REG_BOX.head, 2000)]) {
    assert.ok(n.includes(`${R2}:${hex(box)}`), hex(box));
  }
  assert.deepEqual((v2.createGroupV2(base)[2]!.applicationCall?.foreignApps ?? []).map(Number), [R1], 'no v1 passport: the registry alone');
});

test('the carrier names e+zero and three empty references, and every member fits the reference limit', () => {
  const g = v2.createGroupV2({ ...base, v1Passport: V1P });
  const carrier = g[3]!;
  const n = names(carrier);
  assert.equal(n.length, 4);
  assert.equal(n.filter((x) => x.endsWith(':')).length, 3);
  for (const t of g) {
    const c = t.applicationCall;
    if (!c) continue;
    const refs = (c.boxes?.length ?? 0) + (c.foreignApps?.length ?? 0) + (c.foreignAssets?.length ?? 0) + (c.accounts?.length ?? 0);
    assert.ok(refs <= 8, `${refs} references`);
    assert.doesNotThrow(() => algosdk.encodeUnsignedTransaction(t));
  }
});

test('createVariantsV2: the second group is the first behind a zero self-payment, with its own group id', () => {
  const [a, b] = v2.createVariantsV2(base);
  assert.equal(a.length, 4);
  assert.equal(b.length, 5);
  assert.equal(b[0]!.payment?.receiver.toString(), OWNER);
  assert.equal(b[0]!.payment?.amount, 0n);
  assert.notEqual(hex(a[0]!.group!), hex(b[0]!.group!));
  assert.ok(b[2]!.applicationCall?.approvalProgram?.length, 'the create sits one place later');
  assert.notEqual(a[1]!.txID(), b[2]!.txID(), 'different transactions, so either can land');
});

test('per-byte fees: no congestion, no surcharge; congestion puts the shortfall on the create', () => {
  const calm = v2.createGroupV2(base);
  const busy = v2.createGroupV2({ ...base, feePerByte: 2 });
  assert.equal(v2.groupFee(calm), 1000n + 2000n + 24_000n + 1000n);
  const size = busy.reduce((n, t) => n + algosdk.encodeUnsignedTransaction(t).length + 71, 0);
  assert.ok(v2.groupFee(busy) >= BigInt(2 * size), `fee ${v2.groupFee(busy)} covers ${size} B at 2 µALGO/B`);
  assert.ok(busy[1]!.fee > calm[1]!.fee);
  assert.equal(busy[2]!.fee, calm[2]!.fee);
});

test('landedPassport: only a NEW id in the e box counts as landed', async () => {
  const fake = (id: bigint | null) => ({ getApplicationBoxByName: () => ({ do: async () => { if (id === null) throw Object.assign(new Error('box not found'), { status: 404 }); return { value: algosdk.bigIntToBytes(id, 8) }; } }) }) as unknown as algosdk.Algodv2;
  assert.equal(await v2.landedPassport(fake(7n), R2, OWNER, 7n), undefined, 'the same id as before: nothing landed');
  assert.equal(await v2.landedPassport(fake(9n), R2, OWNER, 7n), 9n);
  assert.equal(await v2.landedPassport(fake(9n), R2, OWNER, null), 9n);
});

test('the v2 min-balance for the app: base, 24/8 schema and 7 pages', () => {
  assert.equal(v2.V2_APP_MIN_BALANCE, 100_000 + 28_500 * 24 + 50_000 * 8 + 700_000);
});

test("isOnCurve: the registry's bare pc, or the message, but not another app's pc 2597", () => {
  const raw = 'transaction X: logic eval error: assert failed pc=2597. Details: app=3796966132, pc=2597, opcodes=intc_1 // 1; label83:; !; assert';
  assert.equal(v2.isOnCurve(raw, 3796966132), true);
  assert.equal(v2.isOnCurve(raw), true);
  assert.equal(v2.isOnCurve(raw, 3797000000), false, 'pc 2597 in some other app is something else');
  assert.equal(v2.isOnCurve('... passport address is on the Ed25519 curve ...'), true);
  assert.equal(v2.isOnCurve('assert failed pc=1200. Details: app=3796966132'), false);
});

/**
 * READS ONLY. Find passports on a registry that run a given bundled build (default full@1.1.2), and simulate the
 * 1.1.3 upgrade group an owner would sign: [update, verify_update, set_directory, sync_contracts].
 *
 *   node scripts/scan-113-rehearsal.mjs [registry=3683706562] [from=full@1.1.2]
 */
import algosdk from 'algosdk';
import { read, programs, simulate, upgradeGroup, directory, version as V } from '../dist/index.js';

const registry = BigInt(process.argv[2] ?? '3683706562');
const fromLabel = process.argv[3] ?? 'full@1.1.2';
const DIRECTORY = 3670912562n;
const algod = new algosdk.Algodv2('', 'https://mainnet-api.algonode.cloud', '');
const from = programs.BUILDS[fromLabel], to = programs.BUILDS['full@1.1.3'];
const eq = (a, b) => a && a.length === b.length && a.every((x, i) => x === b[i]);

const boxes = (await algod.getApplicationBoxes(registry).max(10000).do()).boxes;
const ids = boxes.map((b) => b.name).filter((n) => n.length === 9 && n[0] === 0x61).map((n) => algosdk.bytesToBigInt(n.slice(1)));
console.log(`registry ${registry}: ${ids.length} indexed passports; looking for ${fromLabel}`);
const pub = await directory.resolve(algod, DIRECTORY);
console.log(`directory ${DIRECTORY} publishes router ${pub.router} budget ${pub.budget}`);

const hits = [];
for (const id of ids) {
  let app;
  try { app = await algod.getApplicationByID(id).do(); } catch { continue; }
  if (!eq(app.params.approvalProgram, from.approval)) continue;
  const st = await read.passportState(algod, id);
  hits.push({ id, st });
  console.log(`  #${id} runs ${V.format(st.version)} owner ${st.owner.slice(0, 8)}… testing=${st.testing} router ${st.routerAppId} directory ${st.directory}`);
}
if (!hits.length) { console.log('no passport runs that build'); process.exit(0); }

for (const { id, st } of hits.slice(0, 5)) {
  const e = await read.entitled(algod, registry, st.owner);
  const build = e.version ? await programs.buildForVersion(algod, registry, e.version).catch(() => undefined) : undefined;
  console.log(`\n#${id}: owner entitled to ${V.format(e.version)} on line ${e.line} -> ${build?.label ?? 'no bundled build'}`);
  if (build?.label !== 'full@1.1.3') { console.log('  not entitled to 1.1.3; skipped'); continue; }
  const params = await read.appParams(algod, id);
  const sp = await algod.getTransactionParams().do();
  for (const withDir of [false, true]) {
    const group = upgradeGroup({ owner: st.owner, registry, passport: id, version: e.version, line: e.line, approvalProgram: to.approval, clearProgram: to.clear, params: sp, currentExtraPages: params.extraPages, schema: params.schema, ...(withDir ? { directory: { directory: DIRECTORY, router: pub.router, budget: pub.budget } } : {}) });
    const res = await simulate.simulate(algod, group, { passportAppId: Number(id), build: from });
    console.log(`  ${withDir ? '4-txn (with directory)' : '2-txn (plain)        '}: ${res.ok ? 'SIMULATION PASSED' : `failed: ${res.failure.slice(0, 220)}`}`);
  }
}

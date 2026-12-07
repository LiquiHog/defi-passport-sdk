/**
 * Method signatures, verbatim. These strings ARE the ABI: a selector is
 * `sha512_256("name(type,type)ret")[0..4]`, so a typo here is a silent
 * "unknown method" at submit time rather than a compile error.
 *
 * Argument NAMES are deliberately absent — they are not part of a selector.
 */
import { ABIMethod } from 'algosdk';

const m = (sig: string) => ABIMethod.fromSignature(sig);

export const PASSPORT = {
  // lifecycle
  create: m('create(uint64,uint64)void'),
  confirm_version: m('confirm_version(uint64)void'),
  destroy: m('destroy(byte[],byte[])void'),
  // wiring
  set_oracle: m('set_oracle(uint64)void'),
  set_directory: m('set_directory(uint64)void'),
  sync_contracts: m('sync_contracts()void'),
  // custody
  optin: m('optin(uint64)void'),
  optout: m('optout(uint64)void'),
  withdraw: m('withdraw(uint64,uint64)void'),
  lock: m('lock(uint64,uint64)void'),
  unlock: m('unlock(uint64,uint64)void'),
  set_position: m('set_position(uint64,uint64,uint64,uint64,uint64,uint64,byte[])void'),
  clear_position: m('clear_position(uint64)void'),
  // strategies and rules
  open_strategy: m('open_strategy(uint64,uint64,uint64,uint64)uint64'),
  close_strategy: m('close_strategy(uint64,byte[])void'),
  add_rule: m('add_rule(uint64,uint64,uint64,uint64,uint64,byte[])uint64'),
  update_rule: m('update_rule(uint64,uint64,byte[])void'),
  fund_rule: m('fund_rule(uint64,uint64,uint64,uint64,uint64)void'),
  remove_rule: m('remove_rule(uint64,uint64)void'),
  add_reserve: m('add_reserve(uint64,uint64)void'),
  remove_reserve: m('remove_reserve(uint64,uint64)void'),
  set_refund_budget: m('set_refund_budget(uint64,uint64)void'),
  // the passport-wide ceiling on what one crank may refund
  set_gas_cap: m('set_gas_cap(uint64)void'),
  // v1.1.2 — owner-facing
  set_gas_asset: m('set_gas_asset(uint64,uint64,uint64,uint64)void'),
  set_profit: m('set_profit(uint64,uint64,uint64,uint64,uint64)void'),
  // v1.1.2 — ABI only. Folks strategies do not ship at launch; verify_fill is
  // issued inside a fill group by the keeper or counterparty; restore_strategy
  // is an operator recovery path. None has an owner builder here yet.
  // `folks_close` keeps its selector; from 1.1.3 its argument is a LOAN id (equal to the sid for a 1.1.2 loan).
  folks_close: m('folks_close(uint64)void'),
  verify_fill: m('verify_fill(uint64,uint64)void'),
  // v1.1.2 ONLY — removed in 1.1.3. Choose by build (`programs.buildForVersion`), never globally: a 1.1.2
  // passport keeps these until its owner upgrades.
  open_loan_v112: m('open_loan(uint64,address,uint64)void'),
  restore_strategy: m('restore_strategy(uint64)void'),
  // v1.1.3 — lending accounts. A loan is its own record (`fl`+loan_id, id from `order_count`), and lending
  // rules (rule id ≥ 2^63) live in any strategy.
  open_loan: m('open_loan(address,uint64)uint64'),
  add_lend_rule: m('add_lend_rule(uint64,uint64,uint64,uint64,uint64,uint64,byte[])uint64'),
  move_rule: m('move_rule(uint64,uint64,uint64)uint64'),
  set_rule_route: m('set_rule_route(uint64,uint64,uint64,uint64,uint64,uint64,uint64)void'),
  folks_do: m('folks_do(uint64,uint64,uint64,uint64,uint64,uint64,byte[])uint64'),
  set_profit_rule: m('set_profit_rule(uint64,uint64,uint64,uint64,uint64)void'),
  // v2.0 — owner-written keeper permissions, the HOG fee-discount stake, and router auto-update.
  set_keeper_policy: m('set_keeper_policy(uint64,byte[])void'),
  clear_keeper_policy: m('clear_keeper_policy(uint64)void'),
  set_router_auto: m('set_router_auto(uint64)void'),
  stake_hog: m('stake_hog(uint64)void'),
  unstake_hog: m('unstake_hog(uint64)void'),
  // v2.0 — keeper only; listed so `explain` and event readers recognise them.
  keeper_fund: m('keeper_fund(uint64,uint64,uint64,byte[])uint64'),
  keeper_sync_router: m('keeper_sync_router()void'),
  // owner-driven swap, and the keeper's entry point
  swap: m('swap(uint64,uint64,uint64,uint64,byte[])uint64'),
  ping: m('ping()void'),
  // v2.1 beta (2.1.0, line 2001) — owner-only local-state farms (Alpha Arcade, Pact).
  farm: m('farm(uint64,uint64,uint64,uint64)void'),
  // 2.1.1 beta, keeper-only: claim (and compound) a farm under a KP_FARM policy. The site never calls it.
  farm_keep: m('farm_keep(uint64,uint64,byte[])uint64'),
} as const;

export const REGISTRY = {
  create_entry: m('create_entry()void'),
  link_passport: m('link_passport(uint64,uint64)void'),
  remove_entry: m('remove_entry(uint64)void'),
  verify_update: m('verify_update(uint64)void'),
  // The v2 registry (and the v1 registry since its December 2026 in-place update): the passport an owner has
  // live, read-only. A v2 create names the v1 registry so `create_entry` can refuse a live v1 passport.
  passport_of: m('passport_of(address)uint64'),
  // governor only — listed for recognition, never built for an owner
  set_creation_closed: m('set_creation_closed(uint64)void'),
  set_router: m('set_router(uint64,uint64)void'),
  set_v1_registry: m('set_v1_registry(uint64)void'),
} as const;

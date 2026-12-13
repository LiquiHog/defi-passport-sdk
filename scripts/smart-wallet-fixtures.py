"""Fixtures for test/smart-wallet.test.ts, produced by the contracts team's reference, smartwallet.py.

    python scripts/smart-wallet-fixtures.py <path to trading-strategies/deploy>

Writes test/fixtures/smart-wallet.json: boxes (tails, names, notes), groups (each transaction's fields), wallet state
after each builder, and the first-run costs, for fixed inputs. Offline: no node is read.
"""
import json
import sys
from decimal import Decimal
from fractions import Fraction
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import smartwallet as sw  # noqa: E402
from algosdk import encoding, transaction  # noqa: E402

OWNER = encoding.encode_address(bytes([9]) * 32)
SP = transaction.SuggestedParams(1000, 1, 1001, bytes(32), "testnet-v1.0", flat_fee=True)
NOW, END = 1_799_900_000, 1_800_000_000
USDC_ALGO = sw.Pair(31566704, 6, 0, 6, "USDC", "ALGO")
ODD = sw.Pair(1234567, 8, 31566704, 6, "", "USDC")


def txn(t):
    d = {"type": t.type, "sender": t.sender, "fee": t.fee, "note": (t.note or b"").hex()}
    if isinstance(t, transaction.PaymentTxn):
        d.update(receiver=t.receiver, amount=t.amt)
    elif isinstance(t, transaction.AssetTransferTxn):
        d.update(receiver=t.receiver, amount=t.amount, asset=t.index)
    elif isinstance(t, transaction.ApplicationCallTxn):
        d.update(app=t.index, args=[bytes(a).hex() for a in t.app_args],
                 boxes=[[b.app_index, bytes(b.name).hex()] for b in (t.boxes or [])],
                 apps=list(t.foreign_apps or []), assets=list(t.foreign_assets or []))
    return d


def state(st):
    s = lambda xs: sorted(int(x) for x in xs)
    return {"app": st.app, "algo": st.algo, "minBalance": st.min_balance,
            "committed": {str(k): v for k, v in sorted(st.committed.items())}, "cmBoxes": s(st.cm_boxes),
            "opted": s(st.opted), "assets": {str(k): v for k, v in sorted(st.assets.items())},
            "gasLocked": st.gas_locked, "hasGasBox": st.has_gas_box, "nextSid": st.next_sid,
            "routerAuto": st.router_auto, "isNew": st.new, "openSids": s(st.open_sids),
            "profitRouting": st.profit_routing, "profitSids": s(st.profit_sids)}


def box(o):
    return {"stype": o.stype, "side": o.side, "assetIn": o.asset_in, "assetOut": o.asset_out,
            "committed": o.committed, "tail": o.tail.hex(), "fills": o.fills, "label": o.label,
            "endsAt": o.ends_at, "name": o.name}


def existing(**kw):
    st = sw.WalletState(app=777, algo=5_000_000, min_balance=600_000,
                        committed={0: 100_000, 31566704: 0}, cm_boxes={0, 31566704}, opted={31566704},
                        assets={31566704: 10}, gas_locked=100_000, has_gas_box=True, next_sid=3,
                        router_auto=False, new=False, open_sids={1, 2})
    for k, v in kw.items():
        setattr(st, k, v)
    if "profit_sids" not in kw:      # a Smart Wallet's strategies carry an sp box wherever set_profit exists
        st.profit_sids = set(st.open_sids) if st.profit_routing else set()
    return st


out = {"owner": OWNER, "now": NOW, "end": END, "snap": [], "boxes": {}, "cases": {}}

for p in ["5.123456", "0.012345678", "123456789", "9.99951", "0.000123449", "1e-7", "42", "1.00005", "99995"]:
    f = sw.snap_price(p)
    out["snap"].append({"in": p, "num": str(f.numerator), "den": str(f.denominator)})
out["snapTime"] = [[ts, c, sw.snap_time(ts, c)] for ts, c in [(1_799_900_029, 60), (1_799_900_030, 60), (1_799_901_799, 3600)]]

boxes = {
    "limitBuy": sw.limit_box(USDC_ALGO, "buy", 300_000, "5.123456", END, NOW),
    "limitSell": sw.limit_box(ODD, "sell", 12_345_678, "0.012345678", END, NOW),
    "limitWhole": sw.limit_box(USDC_ALGO, "buy", 1_000_003, "4.7", END, NOW, partial=False),
    "dcaBuy": sw.dca_box(USDC_ALGO, "buy", 600_000, "5.25", NOW + 12 * 3600 + 59, NOW, far_price="4.9"),
    "dcaSell": sw.dca_box(ODD, "sell", 9_999_999, "0.0125", NOW + 5 * 600, NOW, buys=5),
    "limitSellUsdc": sw.limit_box(USDC_ALGO, "sell", 5_000_000, "5.5", END, NOW),
}
out["boxes"] = {k: box(v) for k, v in boxes.items()}
out["noteHex"] = sw.sw_note(boxes["limitBuy"].name).hex()

refusals = {}
for key, fn in {
    "pastExpiry": lambda: sw.limit_box(USDC_ALGO, "buy", 1, "5", NOW, NOW),
    "zeroAmount": lambda: sw.limit_box(USDC_ALGO, "buy", 0, "5", END, NOW),
    "shortSpacing": lambda: sw.dca_box(USDC_ALGO, "buy", 600_000, "5", NOW + 12 * 59, NOW),
    "farWrongSide": lambda: sw.dca_box(USDC_ALGO, "buy", 600_000, "5", END, NOW, far_price="5.1"),
    "narrowBand": lambda: sw.dca_box(ODD, "sell", 12, "0.0125", END, NOW, buys=12, far_price="0.01251"),
}.items():
    try:
        fn()
        refusals[key] = None
    except ValueError as e:
        refusals[key] = str(e)
out["refusals"] = refusals

cases = out["cases"]
groups, st, sid = sw.setup_groups(SP, OWNER, 777, 2_000_000, boxes["limitBuy"], owner_optin=True)
cases["setup"] = {"order": "limitBuy", "app": 777, "version": 2_000_000, "line": 2_000, "ownerOptin": True,
                  "groups": [[txn(t) for t in g] for g in groups], "sid": sid, "state": state(st)}

# placeNoProfit: a 1.0.x / 1.1.0 passport (no set_profit, walkthrough W1)
# placeFull: the shared gas reserve is already at target, so the box locks nothing
for key, order, kw in [("placeDca", "dcaBuy", {}), ("placeSellUsdc", "limitSellUsdc", {}),
                       ("placeNoProfit", "limitBuy", {"profit_routing": False}),
                       ("placeFull", "limitBuy", {"committed": {0: sw.GAS_RESERVE, 31566704: 0},
                                                  "gas_locked": sw.GAS_RESERVE})]:
    st0 = existing(**kw)
    before = state(st0)
    g, sid = sw.place_box_group(SP, OWNER, st0, boxes[order])
    cases[key] = {"order": order, "before": before, "group": [txn(t) for t in g], "sid": sid, "state": state(st0)}

# cancel with another strategy open: only this box's unused share of gas comes back
st0 = existing(committed={0: 400_000, 31566704: 0}, gas_locked=400_000)
before = state(st0)
g = sw.cancel_box_group(SP, OWNER, st0, 1, [0], boxes["limitBuy"], 150_000)
cases["cancelShared"] = {"order": "limitBuy", "sid": 1, "ruleIds": [0], "heldIn": 150_000, "before": before,
                         "group": [txn(t) for t in g], "state": state(st0)}
# cancel the last strategy: the whole reserve and its box come back; then tidy
st0 = existing(committed={0: 400_000 + 300_000, 31566704: 0}, gas_locked=400_000, open_sids={3})
before = state(st0)
g = sw.cancel_box_group(SP, OWNER, st0, 3, [0], boxes["dcaBuy"], 300_000)
cases["cancelLast"] = {"order": "dcaBuy", "sid": 3, "ruleIds": [0], "heldIn": 300_000, "before": before,
                       "group": [txn(t) for t in g], "state": state(st0)}
# the same on a 1.0.x / 1.1.0 passport: no sp box to give back
st0 = existing(committed={0: 400_000 + 300_000, 31566704: 0}, gas_locked=400_000, open_sids={3}, profit_routing=False)
before = state(st0)
g = sw.cancel_box_group(SP, OWNER, st0, 3, [0], boxes["dcaBuy"], 300_000)
cases["cancelNoProfit"] = {"order": "dcaBuy", "sid": 3, "ruleIds": [0], "heldIn": 300_000, "before": before,
                           "group": [txn(t) for t in g], "state": state(st0)}
for key, optouts, assets in [("tidy", False, {31566704: 0}), ("tidyOptOuts", True, {31566704: 0}),
                             ("tidyHeld", True, {31566704: 5})]:
    st1 = existing(committed={0: 0, 31566704: 0}, cm_boxes={31566704}, gas_locked=0, has_gas_box=False,
                   open_sids=set(), assets=dict(assets))
    before = state(st1)
    g = sw.tidy_group(SP, OWNER, st1, {31566704}, optouts=optouts)
    cases[key] = {"optOuts": optouts, "ownerAssets": [31566704], "before": before,
                  "group": [txn(t) for t in g], "state": state(st1)}

# top-ups of the shared reserve: from a drained reserve (needs a payment), from a nearly full one (balance covers
# it), and a full one ([])
for key, kw in [("topupRefill", {"algo": 800_000}), ("topupFromBalance", {"gas_locked": 200_000,
                 "committed": {0: 200_000, 31566704: 0}}), ("topupFull", {"gas_locked": sw.GAS_RESERVE,
                 "committed": {0: sw.GAS_RESERVE, 31566704: 0}})]:
    st1 = existing(**kw)
    before = state(st1)
    g = sw.topup_gas_group(SP, OWNER, st1)
    cases[key] = {"before": before, "group": [txn(t) for t in g], "state": state(st1)}
out["gasReserve"], out["gasLow"] = sw.GAS_RESERVE, sw.GAS_LOW

out["onboarding"] = {k: sw.onboarding_cost(boxes[k]) for k in ("limitBuy", "dcaBuy")}

# a SELL box on a wallet not yet opted into the asset: the opt-in comes before the deposit (B5, 514fbc9)
st0 = existing(opted=set(), assets={}, committed={0: 100_000}, cm_boxes={0})
before = state(st0)
g, sid = sw.place_box_group(SP, OWNER, st0, boxes["limitSellUsdc"])
cases["placeSellFresh"] = {"order": "limitSellUsdc", "before": before, "group": [txn(t) for t in g], "sid": sid,
                           "state": state(st0)}

# ── grids (W10, reference 514fbc9) ──
fr = lambda f: [str(f.numerator), str(f.denominator)]


def refuse(fn):
    try:
        fn()
        return None
    except ValueError as e:
        return str(e)


out["gridLevels"] = [{"lo": lo, "hi": hi, "cells": n, "levels": [fr(x) for x in sw.grid_levels(lo, hi, n)]}
                     for lo, hi, n in [("4.5", "5.5", 6), ("0.1234", "0.2468", 12), ("1", "4", 2),
                                       ("0.00012345", "0.00023456", 5), ("100", "100.5", 3), ("0.01", "0.02", 12),
                                       ("1", "2", 20), ("4", "6", 20)]]
out["gridLevelRefusals"] = {k: refuse(f) for k, f in {
    "oneCell": lambda: sw.grid_levels("1", "2", 1), "tooMany": lambda: sw.grid_levels("1", "2", 21),
    "upsideDown": lambda: sw.grid_levels("2", "1", 6), "collapse": lambda: sw.grid_levels("1", "1.001", 12)}.items()}


def gcell(c):
    return {"side": c.side, "quoteIn": c.quote_in, "baseAmt": c.base_amt, "quoteOut": c.quote_out,
            "low": fr(c.low), "high": fr(c.high), "ruleId": c.rule_id}


def gorder(o):
    return {"levels": [fr(x) for x in o.levels], "cells": [gcell(c) for c in o.cells], "name": o.name,
            "label": o.label, "needQuote": o.need_quote, "needBase": o.need_base, "fills": o.fills,
            "gas": o.gas, "cycleProfit": o.cycle_profit}


GRID_IN = {
    "usdcAlgo6": ("USDC_ALGO", ("4.5", "5.5", 6), 3_000_000, "5.0"),
    "usdcAlgo2": ("USDC_ALGO", ("4.8", "5.2", 2), 1_000_000, "5"),
    "odd12": ("ODD", ("0.01", "0.02", 12), 12_000_000, "0.015"),
    "allBuy": ("USDC_ALGO", ("4.5", "5.5", 4), 2_000_000, "6"),
    "allSell": ("USDC_ALGO", ("4.5", "5.5", 4), 2_000_000, "4.4"),
    "onTheLine": ("USDC_ALGO", ("4", "6", 4), 2_000_000, "5"),
    "usdcAlgo20": ("USDC_ALGO", ("4", "6", 20), 20_000_000, "5"),
}
PAIRS = {"USDC_ALGO": USDC_ALGO, "ODD": ODD}


def grid(key):
    pk_, (lo, hi, n), size, now = GRID_IN[key]
    return sw.grid_box(PAIRS[pk_], sw.grid_levels(lo, hi, n), size, now)


out["gridIn"] = {k: {"pair": v[0], "lo": v[1][0], "hi": v[1][1], "cells": v[1][2], "size": v[2], "now": v[3]}
                 for k, v in GRID_IN.items()}
out["grids"] = {k: gorder(grid(k)) for k in GRID_IN}
out["gridRefusals"] = {k: refuse(f) for k, f in {
    "sameAsset": lambda: sw.grid_box(sw.Pair(0, 6, 0, 6), sw.grid_levels("1", "2", 2), 1_000_000, "1.5"),
    "tooSmall": lambda: sw.grid_box(USDC_ALGO, sw.grid_levels("4.5", "5.5", 6), 5, "5"),
    "notIncreasing": lambda: sw.grid_box(USDC_ALGO, [Fraction(5), Fraction(4), Fraction(6)], 1_000_000, "5"),
}.items()}


def place(key, order_key, st0, **kw):
    order = grid(order_key)
    before = state(st0)
    groups, sid, rules = sw.place_grid_groups(SP, OWNER, st0, order, **kw)
    cases[key] = {"order": order_key, "before": before, "groups": [[txn(t) for t in g] for g in groups],
                  "sid": sid, "ruleIds": rules, "state": state(st0),
                  "ownerOptin": list(kw.get("owner_optin", [])), "existingSid": kw.get("existing_sid"),
                  "nextRule": kw.get("next_rule", 0)}
    return order, st0, sid


place("placeGrid6", "usdcAlgo6", existing())
place("placeGrid12", "odd12", existing(), owner_optin=[1234567])
place("placeGridNoProfit", "usdcAlgo6", existing(profit_routing=False))
place("placeGridMore", "usdcAlgo2", existing(open_sids={1, 2, 3}), existing_sid=3, next_rule=4)

groups, st1, sid, rules = sw.setup_grid_groups(SP, OWNER, 777, 2_000_000, grid("usdcAlgo2"), owner_optin=[31566704])
cases["setupGrid"] = {"order": "usdcAlgo2", "app": 777, "version": 2_000_000, "line": 2_000, "ownerOptin": [31566704],
                      "groups": [[txn(t) for t in g] for g in groups], "sid": sid, "ruleIds": rules, "state": state(st1)}

# cancel all, from the state right after placing: another strategy open (gas stays), idle (gas back), no sweep
# ce23a05: a farm policy (kind 3) keeps the gas reserve but still sweeps; a gas top-up policy (kind 1) does not sweep
KP1, KP2, FM = b"kp" + (1).to_bytes(8, "big"), b"kp" + (2).to_bytes(8, "big"), b"fm" + (3626756314).to_bytes(8, "big")
hexes = lambda xs: sorted(x.hex() for x in xs)
for key, kw, sweep, pol in [("cancelGrid", {}, None, None), ("cancelGridIdle", {"open_sids": set()}, None, None),
                            ("cancelGridNoSweep", {}, False, None),
                            ("cancelGridFarmPolicy", {"open_sids": set()}, None, ({KP2, FM}, set())),
                            ("cancelGridGasPolicy", {"open_sids": set()}, None, ({KP1}, {KP1}))]:
    order, st0, sid = place("_tmp", "usdcAlgo6", existing(**kw))
    del cases["_tmp"]
    if pol:
        st0.busy, st0.free_policies = set(pol[0]), set(pol[1])
    st0.assets[31566704] = st0.assets.get(31566704, 0) + 4_321      # earned spread: free USDC
    st0.algo += 12_345                                                # and free ALGO
    before = state(st0)
    g = sw.cancel_grid_group(SP, OWNER, st0, sid, USDC_ALGO, order.cells, sweep_free=sweep)
    cases[key] = {"order": "usdcAlgo6", "sid": sid, "cells": [gcell(c) for c in order.cells], "sweepFree": sweep,
                  "before": before, "group": [txn(t) for t in g], "state": state(st0)}
    if pol:
        cases[key].update(policies=hexes(pol[0]), freePolicies=hexes(pol[1]))

# collect: free spread waiting in the wallet
st0 = existing(algo=5_000_000 + 123_456, assets={31566704: 10 + 7_890})
before = state(st0)
profit = sw.grid_profit(st0, USDC_ALGO)
g = sw.collect_grid_profit(SP, OWNER, st0, USDC_ALGO)
cases["collectGrid"] = {"before": before, "profit": {str(k): v for k, v in profit.items()},
                        "group": [txn(t) for t in g], "state": state(st0)}
st0 = existing(algo=700_000, assets={31566704: 0})
before = state(st0)
cases["collectNothing"] = {"before": before, "group": [txn(t) for t in sw.collect_grid_profit(SP, OWNER, st0, USDC_ALGO)],
                           "state": state(st0)}
st0 = existing()
st0.busy = st0.free_policies = {b"kp" + bytes(8)}
cases["collectKeeperPolicy"] = {"refusal": refuse(lambda: sw.collect_grid_profit(SP, OWNER, st0, USDC_ALGO))}
st0 = existing(algo=5_000_000 + 123_456, assets={31566704: 10 + 7_890})
st0.busy, st0.free_policies = {KP2, FM}, set()          # farm policy + joined farm only: Collect goes ahead
before = state(st0)
cases["collectFarmPolicy"] = {"before": before, "policies": hexes(st0.busy), "freePolicies": [],
                              "group": [txn(t) for t in sw.collect_grid_profit(SP, OWNER, st0, USDC_ALGO)], "state": state(st0)}

place("placeGrid20", "usdcAlgo20", existing())

# ── resize by an edge (b352036): extend, place the extension, remove cells ──
g6 = grid("usdcAlgo6")
step = sw.grid_step(g6.levels)
qin = g6.cells[0].quote_in
ext_in = {"up2": (g6.levels[-1], 2, "up"), "down3": (g6.levels[0], 3, "down"), "up1": (g6.levels[-1], 1, "up")}
out["extend"] = {"from": "usdcAlgo6", "step": str(step), "quoteIn": qin, "now": "5.0", "cases": {}}
for k, (edge, n, side) in ext_in.items():
    lv = sw.extend_levels(edge, step, n, side)
    o = sw.extend_grid(USDC_ALGO, lv, qin, "5.0", existing=6)
    out["extend"]["cases"][k] = {"edge": fr(edge), "k": n, "side": side, "levels": [fr(x) for x in lv], "order": gorder(o)}
out["extendRefusals"] = {k: refuse(f) for k, f in {
    "zero": lambda: sw.extend_levels(g6.levels[-1], step, 0, "up"),
    "badSide": lambda: sw.extend_levels(g6.levels[-1], step, 1, "sideways"),
    "flatStep": lambda: sw.extend_levels(g6.levels[-1], Decimal(1), 1, "up"),
    "overCap": lambda: sw.extend_grid(USDC_ALGO, sw.extend_levels(g6.levels[-1], step, 2, "up"), qin, "5.0", existing=19),
    "noQuote": lambda: sw.extend_grid(USDC_ALGO, sw.extend_levels(g6.levels[-1], step, 1, "up"), 0, "5.0"),
}.items()}

order0, st0, sid0 = place("_tmp", "usdcAlgo6", existing())
del cases["_tmp"]
before = state(st0)
ext = sw.extend_grid(USDC_ALGO, sw.extend_levels(g6.levels[-1], step, 2, "up"), qin, "5.0", existing=6)
groups, sid, rules = sw.place_grid_groups(SP, OWNER, st0, ext, existing_sid=sid0, next_rule=6)
cases["placeGridExtend"] = {"extend": "up2", "before": before, "groups": [[txn(t) for t in g] for g in groups],
                            "sid": sid, "ruleIds": rules, "state": state(st0), "existingSid": sid0, "nextRule": 6}

for key, pick in [("removeTop2", lambda cs: cs[-2:]), ("removeBottom1", lambda cs: cs[:1]),
                  ("removeMiddle", lambda cs: cs[2:4])]:
    order, st0, sid = place("_tmp", "usdcAlgo6", existing())
    del cases["_tmp"]
    before = state(st0)
    picked = pick(order.cells)
    g = sw.remove_grid_cells(SP, OWNER, st0, sid, USDC_ALGO, picked, order.cells)
    cases[key] = {"order": "usdcAlgo6", "sid": sid, "grid": [gcell(c) for c in order.cells],
                  "cells": [gcell(c) for c in picked], "before": before, "group": [txn(t) for t in g], "state": state(st0)}
order, st0, sid = place("_tmp", "usdcAlgo6", existing())
del cases["_tmp"]
o20, st20, sid20 = place("_tmp", "usdcAlgo20", existing())
del cases["_tmp"]
foreign = sw.GridCell(0, 1, 1, 1, rule_id=99)
out["removeRefusals"] = {"sid": sid, "grid": [gcell(c) for c in order.cells], "sid20": sid20,
                         "grid20": [gcell(c) for c in o20.cells], "before20": state(st20), "messages": {k: refuse(f) for k, f in {
    "empty": lambda: sw.remove_grid_cells(SP, OWNER, st0, sid, USDC_ALGO, [], order.cells),
    "duplicate": lambda: sw.remove_grid_cells(SP, OWNER, st0, sid, USDC_ALGO, [order.cells[0], order.cells[0]], order.cells),
    "foreign": lambda: sw.remove_grid_cells(SP, OWNER, st0, sid, USDC_ALGO, [foreign], order.cells),
    "everyCell": lambda: sw.remove_grid_cells(SP, OWNER, st0, sid, USDC_ALGO, order.cells, order.cells),
    "tooMany": lambda: sw.remove_grid_cells(SP, OWNER, st20, sid20, USDC_ALGO, o20.cells[:14], o20.cells),
}.items()}}

out["cellLevels"] = {k: [[fr(x) for x in sw.cell_levels(PAIRS[GRID_IN[k][0]], c)] for c in grid(k).cells]
                     for k in ("usdcAlgo6", "odd12", "usdcAlgo20")}

out["onboardingGrid"] = {k: sw.onboarding_cost_grid(grid(k)) for k in ("usdcAlgo6", "odd12")}

dest = Path(__file__).resolve().parent.parent / "test" / "fixtures" / "smart-wallet.json"
dest.write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
print("wrote", dest)

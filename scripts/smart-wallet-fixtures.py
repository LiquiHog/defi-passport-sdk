"""Fixtures for test/smart-wallet.test.ts, produced by the contracts team's reference, smartwallet.py.

    python scripts/smart-wallet-fixtures.py <path to trading-strategies/deploy>

Writes test/fixtures/smart-wallet.json: boxes (tails, names, notes), groups (each transaction's fields), wallet state
after each builder, and the first-run costs, for fixed inputs. Offline: no node is read.
"""
import json
import sys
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
            "profitRouting": st.profit_routing}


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

dest = Path(__file__).resolve().parent.parent / "test" / "fixtures" / "smart-wallet.json"
dest.write_text(json.dumps(out, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
print("wrote", dest)

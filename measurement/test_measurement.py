#!/usr/bin/env python3
"""Measurement V1 tests: immutability, scoring maths, buckets, no-leakage."""
import json, os, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import calibration_buckets, summary, brier
from snapshot import take_snapshot
from score import score_matches, score_players, actual_components
from walk_forward import walk_forward, candidate_pass

passed = failed = 0
def ok(name, cond):
    global passed, failed
    passed, failed = passed + bool(cond), failed + (not cond)
    print(("PASS " if cond else "FAIL ") + name)

# Snapshot immutability with a fake fetcher
fake = lambda url: {"gw": 17, "deadline": "2026-12-26T11:00:00Z", "model": "dixon-coles",
                    "modelVersion": "baseline-v1-measurement",
                    "fixtures": [{"id": 1}], "allPlayers": [{"id": 1, "name": "A"}],
                    "captains": [{"id": 1, "name": "A"}]}
with tempfile.TemporaryDirectory() as td:
    r = take_snapshot(out_root=td, fetcher=fake)
    ok("snapshot written with hash", os.path.exists(r["path"]) and len(r["contentHash"]) == 64)
    try:
        take_snapshot(out_root=td, fetcher=fake)
        ok("snapshot refuses overwrite", False)
    except FileExistsError:
        ok("snapshot refuses overwrite", True)
    r2 = take_snapshot(label="late", out_root=td, fetcher=fake)
    ok("later snapshot separate file", r2["path"] != r["path"] and os.path.exists(r2["path"]))

# Scoring maths on synthetic actuals
pred_fx = [{"id": 1, "homeProb": 0.6, "draw": 0.25, "awayProb": 0.15,
            "xgH": 2.0, "xgA": 1.0, "btts": 0.5, "over25": 0.5, "csH": 0.3, "csA": 0.1}]
act_fx = [{"id": 1, "team_h_score": 2, "team_a_score": 1}]
m = score_matches(pred_fx, act_fx)
ok("match logloss", abs(m["logLoss"] - 0.5108) < 0.001)
ok("match goalMae zero", m["goalMae"] == 0)
ok("match outcome acc", m["outcomeAccuracy"] == 1.0)

comp = actual_components({"minutes": 90, "goals_scored": 1, "assists": 1,
                          "clean_sheets": 1, "bonus": 2, "defensive_contribution": 12,
                          "saves": 0, "total_points": 2 + 5 + 3 + 1 + 2 + 2}, 3)
ok("components MID goal+assist+cs+defcon", comp["goals"] == 5 and comp["assists"] == 3
   and comp["cleanSheet"] == 1 and comp["defcon"] == 2 and comp["other"] == 0)

pred_players = [
    {"id": 1, "element_type": 4, "price": 14.0, "ownership": 50, "start": 0.95,
     "xp": 6.0, "mins": 89, "pPlay": 0.99, "p60": 0.9, "goal": 0.5, "assist": 0.1,
     "breakdown": {"appearance": 1.9, "goals": 2.2, "assists": 0.3, "cleanSheet": 0,
                   "defcon": 0.1, "saves": 0, "bonus": 0.8, "setPieces": 0.2, "other": -0.5}},
    {"id": 2, "element_type": 2, "price": 5.0, "ownership": 3, "start": 0.8,
     "xp": 4.0, "mins": 80, "pPlay": 0.9, "p60": 0.75, "goal": 0.1, "assist": 0.1,
     "breakdown": {"appearance": 1.65, "goals": 0.6, "assists": 0.3, "cleanSheet": 1.2,
                   "defcon": 0.5, "saves": 0, "bonus": 0.3, "setPieces": 0, "other": -0.55}},
]
live = [{"id": 1, "stats": {"minutes": 90, "goals_scored": 1, "assists": 0,
                            "clean_sheets": 0, "bonus": 3, "defensive_contribution": 4,
                            "saves": 0, "total_points": 9}},
        {"id": 2, "stats": {"minutes": 90, "goals_scored": 0, "assists": 0,
                            "clean_sheets": 1, "bonus": 1, "defensive_contribution": 11,
                            "saves": 0, "total_points": 9}}]
ps = score_players(pred_players, live)
ok("player xp mae/bias", ps["xp"]["mae"] == 4.0 and ps["xp"]["bias"] == -4.0)
ok("player segments present", set(ps["xpByPosition"]) == {"FWD", "DEF"})
ok("component errors present", ps["componentErrors"]["goals"]["n"] == 2)
ok("goal brier", abs(ps["goalProbBrier"] - ((0.5-1)**2 + (0.1-0)**2) / 2) < 0.001)

buckets = calibration_buckets([0.05, 0.15, 0.55, 0.55], [0, 0, 1, 0])
ok("calibration buckets counts", buckets[0]["n"] == 1 and buckets[5]["n"] == 2
   and buckets[5]["observedRate"] == 0.5 and buckets[9]["n"] == 0)

# Walk-forward no leakage: changing GW10 results must not change selections
# for GW10 (selection uses GWs < 10 only), and candidate pass for early GWs
# must be unaffected by later results.
def make_fixtures(last_gw_home_goals=2):
    fx, fid = [], 0
    for gw in range(1, 13):
        for h, a in [(1, 2), (3, 4), (2, 3), (4, 1)]:
            fid += 1
            hs = last_gw_home_goals if gw == 12 else (gw + h) % 3
            fx.append({"id": fid, "event": gw, "team_h": h, "team_a": a,
                       "team_h_score": hs, "team_a_score": (gw + a) % 2})
    return fx

wf1 = walk_forward(make_fixtures(2), min_eval_gw=8)
wf2 = walk_forward(make_fixtures(9), min_eval_gw=8)
ok("walk-forward same eval matches both models",
   wf1["results"]["poisson"]["matches"] == wf1["results"]["dixonColes"]["matches"] > 0)
ok("selection for GW12 unaffected by GW12 results (no leakage)",
   wf1["results"]["dixonColes"]["selectionsByGw"][12] ==
   wf2["results"]["dixonColes"]["selectionsByGw"][12])
p1 = candidate_pass(make_fixtures(2), 6, 1.12, 0.94, -0.1)
p2 = candidate_pass(make_fixtures(9), 6, 1.12, 0.94, -0.1)
ok("candidate predictions before GW12 unaffected by GW12",
   all(p1[gw] == p2[gw] for gw in p1 if gw < 12))

print(f"\n{passed} passed, {failed} failed")
sys.exit(1 if failed else 0)

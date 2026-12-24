#!/usr/bin/env python3
"""Score a prediction snapshot against official FPL actuals for a finished GW.

Usage: python3 score.py snapshots/gw17/pre-deadline.json [--out reports/gw17.json]
Actuals: /api/fixtures/ (scores) + /api/event/{gw}/live/ (element stats).
Component notes (approximations, stated in the report too):
- appearance/goals/assists/clean-sheet/bonus/saves derive exactly from live stats
  (clean-sheet points use the official clean_sheets count x position value).
- defcon: live data aggregates defensive_contribution across the GW, so for a
  double GW the per-match threshold hits cannot be derived exactly; we award
  2 pts per threshold multiple reached in aggregate (approximation).
- other: residual = total points - derived components (cards, penalty
  saves/misses, own goals, goals-conceded deductions). Predicted set-piece
  premium is folded into predicted goals, since actual set-piece goals/assists
  are already inside actual goals/assists.
"""
import argparse, json, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import fetch_json, summary, brier, calibration_buckets, segment_summary

FPL = "https://fantasy.premierleague.com/api"
GOAL_PTS = {1: 10, 2: 6, 3: 5, 4: 4}
CS_PTS = {1: 4, 2: 4, 3: 1, 4: 0}
POS = {1: "GK", 2: "DEF", 3: "MID", 4: "FWD"}

def actual_components(stats, element_type):
    mins = stats.get("minutes", 0)
    thr = 10 if element_type == 2 else 12
    defcon = 0
    if element_type > 1 and mins > 0:
        defcon = 2 * int(stats.get("defensive_contribution", 0) // thr) if thr else 0
        defcon = min(defcon, 4)  # cap DGW aggregate approximation
    comp = {
        "appearance": (1 if mins > 0 else 0) + (1 if mins >= 60 else 0),
        "goals": stats.get("goals_scored", 0) * GOAL_PTS[element_type],
        "assists": stats.get("assists", 0) * 3,
        "cleanSheet": stats.get("clean_sheets", 0) * CS_PTS[element_type],
        "defcon": defcon,
        "saves": stats.get("saves", 0) // 3 if element_type == 1 else 0,
        "bonus": stats.get("bonus", 0),
    }
    comp["other"] = stats.get("total_points", 0) - sum(comp.values())
    return comp

def score_matches(pred_fixtures, actual_fixtures):
    by_id = {f["id"]: f for f in actual_fixtures}
    rows, ll, rps = [], 0.0, 0.0
    for pf in pred_fixtures:
        af = by_id.get(pf["id"])
        if not af or af.get("team_h_score") is None:
            continue
        hs, as_ = af["team_h_score"], af["team_a_score"]
        outcome = "h" if hs > as_ else ("a" if as_ > hs else "d")
        probs = {"h": pf["homeProb"], "d": pf["draw"], "a": pf["awayProb"]}
        ll += -math.log(max(0.01, probs[outcome]))
        cum_p = [probs["h"], probs["h"] + probs["d"]]
        cum_a = [1 if outcome == "h" else 0, 0 if outcome == "a" else 1]
        rps += 0.5 * sum((p - a) ** 2 for p, a in zip(cum_p, cum_a))
        rows.append((pf, hs, as_, outcome))
    n = len(rows)
    if not n:
        return {"matches": 0}
    return {
        "matches": n,
        "logLoss": round(ll / n, 4), "rps": round(rps / n, 4),
        "goalMae": round(sum(abs(pf["xgH"] - hs) + abs(pf["xgA"] - as_)
                              for pf, hs, as_, _ in rows) / (2 * n), 4),
        "outcomeAccuracy": round(sum(
            1 for pf, _, _, o in rows
            if max(("h", pf["homeProb"]), ("d", pf["draw"]), ("a", pf["awayProb"]),
                   key=lambda t: t[1])[0] == o) / n, 4),
        "bttsBrier": brier([pf["btts"] for pf, *_ in rows],
                           [1 if hs > 0 and as_ > 0 else 0 for _, hs, as_, _ in rows]),
        "over25Brier": brier([pf["over25"] for pf, *_ in rows],
                             [1 if hs + as_ >= 3 else 0 for _, hs, as_, _ in rows]),
        "cleanSheetBrier": brier(
            [pf["csH"] for pf, *_ in rows] + [pf["csA"] for pf, *_ in rows],
            [1 if as_ == 0 else 0 for _, _, as_, _ in rows] +
            [1 if hs == 0 else 0 for _, hs, _, _ in rows]),
    }

def score_players(pred_players, live_elements):
    actual = {e["id"]: e["stats"] for e in live_elements}
    joined = []
    for p in pred_players:
        st = actual.get(p["id"])
        if st is None:
            continue
        joined.append((p, st, actual_components(st, p["element_type"])))
    if not joined:
        return {"players": 0}
    xp_p = [p["xp"] for p, _, _ in joined]
    xp_a = [st.get("total_points", 0) for _, st, _ in joined]
    price_band = lambda v: "<5.0" if v < 5 else ("5.0-7.9" if v < 8 else "8.0+")
    own_band = lambda v: "<5%" if v < 5 else ("5-20%" if v < 20 else "20%+")
    start_band = lambda v: "<30%" if v < 0.3 else ("30-70%" if v < 0.7 else "70%+")
    comps = {}
    for comp in ["appearance", "goals", "assists", "cleanSheet", "defcon",
                 "saves", "bonus", "other"]:
        pred = []
        for p, _, _ in joined:
            bd = p.get("breakdown") or {}
            v = bd.get(comp, 0)
            if comp == "goals":
                v += bd.get("setPieces", 0)  # see module docstring
            pred.append(v)
        comps[comp] = summary(pred, [c[comp] for _, _, c in joined])
    return {
        "players": len(joined),
        "xp": summary(xp_p, xp_a),
        "xpByPosition": segment_summary(
            [(p["xp"], st.get("total_points", 0), p["element_type"]) for p, st, _ in joined],
            lambda t: POS[t]),
        "xpByPriceBand": segment_summary(
            [(p["xp"], st.get("total_points", 0), p["price"]) for p, st, _ in joined], price_band),
        "xpByOwnershipBand": segment_summary(
            [(p["xp"], st.get("total_points", 0), p["ownership"]) for p, st, _ in joined], own_band),
        "xpByStartBand": segment_summary(
            [(p["xp"], st.get("total_points", 0), p["start"]) for p, st, _ in joined], start_band),
        "minutes": summary([p["mins"] for p, _, _ in joined],
                           [st.get("minutes", 0) for _, st, _ in joined]),
        "pPlayBrier": brier([p.get("pPlay") for p, _, _ in joined],
                            [1 if st.get("minutes", 0) > 0 else 0 for _, st, _ in joined]),
        "p60Brier": brier([p.get("p60") for p, _, _ in joined],
                          [1 if st.get("minutes", 0) >= 60 else 0 for _, st, _ in joined]),
        "goalProbBrier": brier([p["goal"] for p, _, _ in joined],
                               [1 if st.get("goals_scored", 0) > 0 else 0 for _, st, _ in joined]),
        "assistProbBrier": brier([p["assist"] for p, _, _ in joined],
                                 [1 if st.get("assists", 0) > 0 else 0 for _, st, _ in joined]),
        "goalCalibration": calibration_buckets(
            [p["goal"] for p, _, _ in joined],
            [1 if st.get("goals_scored", 0) > 0 else 0 for _, st, _ in joined]),
        "assistCalibration": calibration_buckets(
            [p["assist"] for p, _, _ in joined],
            [1 if st.get("assists", 0) > 0 else 0 for _, st, _ in joined]),
        "componentErrors": comps,
        "_joined": joined,
    }

def score_snapshot(snap, fetcher=fetch_json):
    gw = snap["gw"]
    fixtures = fetcher(f"{FPL}/fixtures/")
    live = fetcher(f"{FPL}/event/{gw}/live/")
    payloads = snap["payloads"]
    players = payloads["players"].get("allPlayers") or payloads["players"]["players"]
    pscore = score_players(players, live.get("elements", []))
    joined = pscore.pop("_joined", [])
    actual_pts = {p["id"]: st.get("total_points", 0) for p, st, _ in joined}
    captains = payloads["captains"].get("captains", [])
    cap_actual = [actual_pts.get(c["id"]) for c in captains if c["id"] in actual_pts]
    best_actual = max(actual_pts.values()) if actual_pts else None
    diffs = payloads["differentials"].get("differentials", [])
    diff_actual = [actual_pts[d["id"]] for d in diffs if d["id"] in actual_pts]
    return {
        "gw": gw, "modelVersion": snap.get("modelVersion"),
        "snapshotHash": snap.get("contentHash"), "snapshotTakenAt": snap.get("takenAt"),
        "matches": score_matches(payloads["fixtures"]["fixtures"],
                                 [f for f in fixtures if f.get("event") == gw]),
        "players": pscore,
        "captains": {
            "topPick": captains[0]["name"] if captains else None,
            "topPickActualPoints": cap_actual[0] if cap_actual else None,
            "top10AverageActual": round(sum(cap_actual) / len(cap_actual), 2) if cap_actual else None,
            "bestActualPoints": best_actual,
            "regretVsBest": (best_actual - cap_actual[0]) if cap_actual and best_actual is not None else None,
        },
        "differentials": {
            "count": len(diff_actual),
            "averageActualPoints": round(sum(diff_actual) / len(diff_actual), 2) if diff_actual else None,
            "note": "Plain actuals in V1; ownership-matched expectation not yet modelled.",
        },
        "componentApproximations": [
            "defcon: aggregate defensive_contribution across the GW; DGW per-match hits approximated, capped at 4 pts",
            "other: residual (cards, penalties, own goals, goals-conceded) = total - derived components",
            "predicted set-piece premium folded into predicted goals component",
        ],
    }

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("snapshot")
    ap.add_argument("--out")
    a = ap.parse_args()
    snap = json.load(open(a.snapshot))
    report = score_snapshot(snap)
    text = json.dumps(report, indent=1, ensure_ascii=False)
    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        open(a.out, "w").write(text)
    print(text)

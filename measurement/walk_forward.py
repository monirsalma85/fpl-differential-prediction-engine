#!/usr/bin/env python3
"""Honest walk-forward evaluation: Poisson vs Dixon-Coles, out of sample.

Method (fixes the in-sample grid-search bias in the live backtest):
- One chronological pass per hyperparameter candidate. For each GW, strengths
  are built only from earlier GWs (recency decay applied as in the live model).
- For evaluation GW t, hyperparameters are selected by cumulative log loss on
  evaluated GWs strictly before t only. GW t is then predicted once with the
  selected parameters. Selection never sees GW t or later.
- Poisson candidates have rho=0; Dixon-Coles candidates rho<0. Both are
  evaluated on exactly the same matches.
- Team strengths here are goals-based, like the existing backtest. An xG-blend
  variant is NOT run: official bootstrap data only carries season-total player
  xG, and reconstructing per-GW team xG would need ~700 element-history
  requests with transfer-attribution problems. We say so instead of faking it.

Usage: python3 walk_forward.py [--min-eval-gw 8] [--out reports/walk-forward.json]
"""
import argparse, json, math, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import fetch_json

LEAGUE_XG = 1.35
GRID = [(s, h, d, r) for s in (2, 4, 6, 10) for h in (1.0, 1.06, 1.12, 1.18)
        for d in (1.0, 0.94, 0.88) for r in (-0.16, -0.10, -0.05, 0.0)]
FACT = [math.factorial(k) for k in range(9)]

def clamp(v, a, b):
    return max(a, min(b, v))

def match_probs(lh, la, rho):
    ph = [math.exp(-lh) * lh ** k / FACT[k] for k in range(9)]
    pa = [math.exp(-la) * la ** k / FACT[k] for k in range(9)]
    def tau(h, a):
        if h == 0 and a == 0: return 1 - lh * la * rho
        if h == 0 and a == 1: return 1 + lh * rho
        if h == 1 and a == 0: return 1 + la * rho
        if h == 1 and a == 1: return 1 - rho
        return 1.0
    norm = sum(max(0.0, tau(h, a)) * ph[h] * pa[a] for h in range(9) for a in range(9))
    home = draw = away = 0.0
    for h in range(9):
        for a in range(9):
            p = max(0.0, tau(h, a)) * ph[h] * pa[a] / (norm or 1)
            if h > a: home += p
            elif h == a: draw += p
            else: away += p
    return home, draw, away

def candidate_pass(fixtures, shrink, home_adv, decay, rho):
    """Predict every GW from earlier GWs only. Returns {gw: [match rows]}.
    Row: (logloss, rps, goal_abs_err, cs_brier_sum, outcome_correct)."""
    gf, ga, played = {}, {}, {}
    by_gw = {}
    for f in fixtures:
        by_gw.setdefault(f["event"], []).append(f)
    out = {}
    for gw in sorted(by_gw):
        rows = []
        for f in by_gw[gw]:
            if played.get(f["team_h"], 0) < 2.5 or played.get(f["team_a"], 0) < 2.5:
                continue
            att = lambda t: clamp(((gf.get(t, 0) + LEAGUE_XG * shrink) /
                                   (played.get(t, 0) + shrink)) / LEAGUE_XG, 0.45, 1.9)
            weak = lambda t: clamp(((ga.get(t, 0) + LEAGUE_XG * shrink) /
                                    (played.get(t, 0) + shrink)) / LEAGUE_XG, 0.45, 1.9)
            lh = clamp(LEAGUE_XG * att(f["team_h"]) * weak(f["team_a"]) * home_adv, 0.15, 4.5)
            la = clamp(LEAGUE_XG * att(f["team_a"]) * weak(f["team_h"]) / home_adv, 0.15, 4.5)
            ph, pd, pa = match_probs(lh, la, rho)
            hs, as_ = f["team_h_score"], f["team_a_score"]
            outcome = "h" if hs > as_ else ("a" if as_ > hs else "d")
            probs = {"h": ph, "d": pd, "a": pa}
            ll = -math.log(max(0.01, probs[outcome]))
            cum_p = [ph, ph + pd]
            cum_a = [1 if outcome == "h" else 0, 0 if outcome == "a" else 1]
            rps = 0.5 * sum((p - a) ** 2 for p, a in zip(cum_p, cum_a))
            cs = (math.exp(-la) - (1 if as_ == 0 else 0)) ** 2 + \
                 (math.exp(-lh) - (1 if hs == 0 else 0)) ** 2
            pick = max(probs, key=probs.get)
            rows.append((ll, rps, abs(lh - hs) + abs(la - as_), cs,
                         1 if pick == outcome else 0))
        if rows:
            out[gw] = rows
        for t in list(played):
            gf[t] *= decay; ga[t] *= decay; played[t] *= decay
        for f in by_gw[gw]:
            gf[f["team_h"]] = gf.get(f["team_h"], 0) + f["team_h_score"]
            ga[f["team_h"]] = ga.get(f["team_h"], 0) + f["team_a_score"]
            played[f["team_h"]] = played.get(f["team_h"], 0) + 1
            gf[f["team_a"]] = gf.get(f["team_a"], 0) + f["team_a_score"]
            ga[f["team_a"]] = ga.get(f["team_a"], 0) + f["team_h_score"]
            played[f["team_a"]] = played.get(f["team_a"], 0) + 1
    return out

def walk_forward(fixtures, min_eval_gw=8):
    finished = [f for f in fixtures if f.get("event") and f.get("team_h_score") is not None]
    finished.sort(key=lambda f: (f["event"], f["id"]))
    passes = {cand: candidate_pass(finished, *cand) for cand in GRID}
    eval_gws = sorted({gw for p in passes.values() for gw in p if gw >= min_eval_gw})
    results = {}
    for label, cand_filter in [("poisson", lambda c: c[3] == 0),
                               ("dixonColes", lambda c: c[3] < 0)]:
        totals = [0.0] * 5
        n = 0
        selections = {}
        for t in eval_gws:
            best, best_ll = None, None
            for cand in GRID:
                if not cand_filter(cand):
                    continue
                rows = [r for gw, rs in passes[cand].items() if gw < t for r in rs]
                if not rows:
                    continue
                mean_ll = sum(r[0] for r in rows) / len(rows)
                if best_ll is None or mean_ll < best_ll:
                    best, best_ll = cand, mean_ll
            selections[t] = {"shrink": best[0], "homeAdv": best[1],
                             "decay": best[2], "rho": best[3],
                             "selectionMatches": sum(len(rs) for gw, rs in
                                                     passes[best].items() if gw < t)}
            for r in passes[best].get(t, []):
                for i in range(5):
                    totals[i] += r[i]
                n += 1
        results[label] = {
            "matches": n,
            "logLoss": round(totals[0] / n, 4) if n else None,
            "rps": round(totals[1] / n, 4) if n else None,
            "goalMae": round(totals[2] / (2 * n), 4) if n else None,
            "csBrier": round(totals[3] / (2 * n), 4) if n else None,
            "outcomeAccuracy": round(totals[4] / n, 4) if n else None,
            "selectionsByGw": selections,
        }
    return {"minEvalGw": min_eval_gw, "evalGws": eval_gws, "results": results,
            "note": "Hyperparameters selected only on GWs before each evaluation GW. "
                    "Goals-based strengths; xG-blend variant not run (see module docstring)."}

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--min-eval-gw", type=int, default=8)
    ap.add_argument("--out")
    a = ap.parse_args()
    fixtures = fetch_json("https://fantasy.premierleague.com/api/fixtures/")
    report = walk_forward(fixtures, a.min_eval_gw)
    text = json.dumps(report, indent=1)
    if a.out:
        os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
        open(a.out, "w").write(text)
    print(text)

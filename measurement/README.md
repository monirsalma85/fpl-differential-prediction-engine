# Measurement V1 — FPL Differential prediction engine

Purpose: make every future accuracy claim testable **before** any accuracy
change. Baseline model maths is unchanged by this system (except the two
consistency fixes noted below). H2H stays display-only.

## Layout

- `snapshot.py` — immutable pre-deadline snapshot from the experimental APIs
- `score.py` — score a snapshot against official FPL actuals after the GW
- `walk_forward.py` — honest out-of-sample Poisson vs Dixon-Coles evaluation
- `common.py` — fetching, metrics, calibration buckets
- `test_measurement.py` — `python3 test_measurement.py`
- `snapshots/gw<N>/pre-deadline.json` — frozen predictions (never overwritten;
  a later snapshot must use a different `--label`, e.g. `--label late`)
- `reports/` — scoring / walk-forward reports

## Workflow each gameweek

```bash
# Before the deadline (once; refuses to overwrite):
python3 measurement/snapshot.py

# After the gameweek finishes:
python3 measurement/score.py measurement/snapshots/gw17/pre-deadline.json \
  --out measurement/reports/gw17-score.json

# Any time (match model, out of sample):
python3 measurement/walk_forward.py --out measurement/reports/walk-forward.json
```

Scheduling is deliberately not set up here; the parent decides crons.

## What a snapshot contains

All six prediction API payloads (fixtures, players incl. `allPlayers` with
xP breakdown, pPlay/p60/pSub, goal/assist probabilities, ownership, price,
position, fixture; captains; differentials; clean sheets; accuracy),
plus GW, deadline, timestamp, model name, `modelVersion`
(`baseline-v1-measurement`) and a SHA-256 content hash of the payloads.

First snapshot: GW17, taken 2026-12-24T23:17Z, deadline 2026-12-26 11:00 GMT,
10 fixtures, 580 players, top captain Haaland (6.19 xP),
hash `c3f8303e7fad5c9ded442eeb18420d4db44076dc865a9d4b36b80725e7992ec5`.

## Metrics

Matches: log loss, RPS, goal MAE, outcome accuracy, BTTS / Over 2.5 /
clean-sheet Brier.
Players: xP MAE/RMSE/**bias** (predicted − actual; MAE alone hides systematic
over/under-prediction), split by position, price band, ownership band and
start-probability band; minutes MAE; pPlay/p60 Brier; goal/assist probability
Brier + calibration buckets (0–10%, …, 90–100% with counts, mean predicted vs
observed rate).
Captains: top pick actual points, top-10 average, regret vs best actual.
Differentials: plain actual average in V1 (ownership-matched expectation not
yet modelled).
Component decomposition: predicted breakdown vs actual component points
(appearance, goals, assists, clean sheet, DefCon, saves, bonus, other) with
MAE + bias each — this is what tells us *where* xP error comes from.

### Component approximations (honest limits)

- Appearance/goals/assists/clean-sheet/bonus/saves derive exactly from
  official live stats.
- DefCon: live data aggregates `defensive_contribution` across the GW, so
  double-GW per-match threshold hits are approximated (2 pts per threshold
  multiple in aggregate, capped at 4).
- Other: residual = total points − derived components (cards, penalty
  saves/misses, own goals, goals-conceded deductions).
- Predicted set-piece premium is folded into the predicted goals component,
  because actual set-piece goals/assists already sit inside actual
  goals/assists.

## Walk-forward harness

Chronological GW batches; strengths rebuilt from earlier GWs only;
hyperparameters for evaluation GW *t* selected by cumulative log loss on
evaluated GWs **strictly before** *t*; Poisson (rho=0) and Dixon-Coles
(rho<0) evaluated on identical matches. This removes the selection bias in
the live backtest, where the grid search and the reported score share the
same 130 matches.

First honest run (GW8–16, 90 matches, goals-based strengths):
Poisson log loss 1.0542 / RPS 0.2128 / goal MAE 0.9013 / CS Brier 0.1948;
Dixon-Coles log loss 1.0507 / RPS 0.2126 / goal MAE 0.9010 / CS Brier 0.1953;
outcome accuracy 50% both. Dixon-Coles still edges log loss out of sample,
but by less than the in-sample 1.041 vs 1.046 suggested, and its clean-sheet
Brier is slightly worse. 90 matches is a small sample — treat as directional.

xG-blend strengths variant: **not run**. Official bootstrap data carries only
season-total player xG; reconstructing per-GW team xG would need ~700
element-history requests with transfer-attribution problems. Not faked.

## Consistency fixes shipped with Measurement V1 (experimental worker only)

1. Calibration memo fingerprint now includes every finished fixture id+score
   (aggregate counts could collide and serve stale calibration).
2. Expected minutes unified: goal/assist probabilities previously assumed a
   fixed 82 minutes per start; they now use the same expected-minutes
   calculation as xP (player's own minutes-per-start). Effect example,
   GW17 live: Haaland goal probability 55% → 59% (89 expected minutes),
   Calvert-Lewin 42% → 44%; xP values unchanged (Haaland still 6.19).

Not changed (accuracy experiments for after measurement): recent-5 history
wiring, decay/team-strengths maths, set-piece premiums, differential formula.

## Integrity fixes (2026-12-25, both sites; model `baseline-v2-integrity`)

Antigravity review findings, verified in code and fixed in experimental +
main workers: only `finished===true` fixtures feed strengths/calibration/
backtest/gf-ga; rejected Dixon-Coles no longer leaks its params/metrics;
raw full-precision probabilities feed log loss/RPS/selection (rounding is
display-only); xP cap scales with fixtures in the GW (DGW); unified xpFor
return shape; exact Poisson E[floor(GC/2)] goals-conceded deduction scaled
by minutes factor; saves rate shrunk (prior 4x90 @ 2.8/90, no opponent
adjustment yet) with exact E[floor(saves/3)]; minutes factor and expected
minutes capped at 1 / 90. Experimental only: `fetch(request,env,ctx)`
signature so edge-cache waitUntil works; stale-data retry ~45s not 5 min.

GW17 snapshots: `pre-deadline.json` (baseline-v1-measurement, untouched)
and `post-integrity-fix.json` (baseline-v2-integrity, taken
2026-12-24T23:28Z, still pre-deadline) — score both after GW17 to compare.
Effect example: De Cuyper xP 5.34 -> 5.08, Tzolakis 4.45 -> 3.84
(goals-conceded + saves corrections); Haaland unchanged 6.19 experimental
/ 5.92 main (press-news impact), goal probability 59% experimental.

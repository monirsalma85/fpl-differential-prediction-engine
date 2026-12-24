# FPL Differential Prediction Engine — external review

Experimental site: https://predict.fpldiff.workers.dev (separate from main site https://app.fpldiff.workers.dev)
Model version: baseline-v2-integrity

## Agreed decisions (do not relitigate)
- H2H history is display-only, never in model equations, with a Historical Sample Reliability indicator.
- No Machine Learning, no Elo. Dixon-Coles/Poisson stays the match model; existing xP stays the baseline.
- Measurement before accuracy: no model change is adopted unless it beats the baseline out-of-sample in walk-forward evaluation.
- Official FPL data backbone; H2H from Premier League public endpoint, display only.

## What changed since the first review round
Measurement V1 is built (see measurement/):
- Immutable pre-deadline snapshots (GW17 taken, original + post-fix, neither overwritten).
- Scoring with xP error decomposition by component, calibration buckets, segment breakdowns.
- Clean walk-forward harness: hyperparameters selected only on earlier gameweeks.
  Out-of-sample GW8-16 (90 matches): Dixon-Coles log loss 1.0507 vs Poisson 1.0542,
  RPS 0.2126 vs 0.2128, outcome accuracy 50% both. Small sample, direction not verdict.
  The older in-sample figure was 1.041 vs 1.046 on 130 matches (selection bias, now superseded).

Integrity fixes applied in BOTH experimental and main sites:
1. In-progress matches no longer counted as finished (finished===true required for strengths/calibration/backtest).
2. adopted=false now returns Poisson params/metrics, not the rejected Dixon-Coles ones.
3. Raw full-precision probabilities feed log loss/RPS; rounding only at display. Raw W+D+L sums to 1.
4. xP cap is 14 x fixtures in gameweek (DGW no longer clipped).
5. xpFor return shape unified on all paths.
6. Goals-conceded deduction exact E[floor(GC/2)] scaled by minutes factor.
7. Saves: shrinkage prior (2.8/90 over 4x90) + exact E[floor(saves/3)].
8. Minutes factor capped at 1, expected minutes capped at 90.
Experimental only: fetch(request,env,ctx) signature fixed (edge cache works), stale-data retry ~45s,
calibration memo fingerprint, unified expected-minutes between xpFor and goal/assist probabilities.

Known deferred experiments (not yet applied, by design): dynamic league average instead of fixed 1.35,
decay/team-strengths maths, set-piece/penalty premium double-count test, formAdj, recent-5-minutes wiring,
clean-sheet lambda blend, absence-aware player shares.

## Review ask
Review the CURRENT code in this repo. We want only NEW findings:
- Bugs or inconsistencies not listed above, especially any introduced by the integrity fixes.
- Security or operational risks (this worker is public; the main site shares the xP equations).
- Critique of the measurement design in measurement/ (snapshot, scoring, walk-forward): leakage,
  bias, missing metrics, statistical validity of the acceptance rule.
- Mathematical correctness of Dixon-Coles and xP equations as now written.
For each finding: evidence from code, impact, proposed fix, how to test it.

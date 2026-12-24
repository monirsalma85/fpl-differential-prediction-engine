# FPL Differential Predictions (experimental)

Separate experimental site: https://predict.fpldiff.workers.dev
Worker `predict` on the neutral `fpldiff` Cloudflare account. Not linked from
the main site, noindex/nofollow, labelled تجريبي / Experimental.

Model logic adapted from `~/workspace/projects/moafpl/worker.js` (minutes,
xP, Dixon-Coles/Poisson match model, walk-forward backtest) so numbers stay
consistent with the main engine. Official FPL data for the model; no ML/Elo yet.
Note: press-conference news impact from the main site is not included here.

Head-to-head history per fixture comes from the Premier League public data
endpoint (footballapi.pulselive.com), cached ~1h, DISPLAY ONLY — it never
changes Dixon-Coles/xP numbers. Each block shows the last 5 PL meetings,
a W/D/L + goals + BTTS/Over 2.5 summary, and a Historical Sample
Reliability indicator (capped at medium; small sample, not a probability).
Failures degrade to an empty state; the page/API keep working.

- `worker.js` — page + JSON API (`/api/predictions/*`, `/health`)
- `tests.mjs` — `node tests.mjs`
- `deploy-predict.py` — verifies subdomain `fpldiff`, uploads worker `predict` only

Measurement V1 lives in `measurement/` (snapshots, scoring, walk-forward
harness) — see `measurement/README.md`. Model version `baseline-v1-measurement`;
players API also returns `allPlayers` with xP breakdown and pPlay/p60.

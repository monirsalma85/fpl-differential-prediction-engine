#!/usr/bin/env python3
"""Take an immutable pre-deadline prediction snapshot from the experimental site.

Usage: python3 snapshot.py [--label pre-deadline] [--base https://predict.fpldiff.workers.dev]
Refuses to overwrite an existing snapshot file for the same GW+label.
"""
import argparse, json, os, sys
from datetime import datetime, timezone
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import fetch_json, content_hash

ENDPOINTS = ["fixtures", "players", "captains", "differentials", "clean-sheets", "accuracy"]
HERE = os.path.dirname(os.path.abspath(__file__))

def take_snapshot(base="https://predict.fpldiff.workers.dev", label="pre-deadline",
                  out_root=None, fetcher=fetch_json, now=None):
    payloads = {ep: fetcher(f"{base}/api/predictions/{ep}") for ep in ENDPOINTS}
    gw = payloads["fixtures"]["gw"]
    taken = (now or datetime.now(timezone.utc)).isoformat()
    snap = {
        "kind": "prediction-snapshot", "label": label, "gw": gw,
        "deadline": payloads["fixtures"].get("deadline"),
        "takenAt": taken,
        "model": payloads["fixtures"].get("model"),
        "modelVersion": payloads["fixtures"].get("modelVersion"),
        "source": base, "payloads": payloads,
    }
    snap["contentHash"] = content_hash(payloads)
    out_dir = os.path.join(out_root or os.path.join(HERE, "snapshots"), f"gw{gw}")
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, f"{label}.json")
    if os.path.exists(path):
        raise FileExistsError(
            f"snapshot already exists and is immutable: {path} "
            f"(use a different --label for a later snapshot)")
    with open(path, "x") as f:
        json.dump(snap, f, ensure_ascii=False, indent=1)
    players = payloads["players"].get("allPlayers") or payloads["players"].get("players") or []
    return {"path": path, "gw": gw, "takenAt": taken, "deadline": snap["deadline"],
            "modelVersion": snap["modelVersion"], "contentHash": snap["contentHash"],
            "fixtures": len(payloads["fixtures"].get("fixtures", [])),
            "players": len(players),
            "topCaptain": (payloads["captains"].get("captains") or [{}])[0].get("name")}

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="pre-deadline")
    ap.add_argument("--base", default="https://predict.fpldiff.workers.dev")
    a = ap.parse_args()
    print(json.dumps(take_snapshot(a.base, a.label), indent=1, ensure_ascii=False))

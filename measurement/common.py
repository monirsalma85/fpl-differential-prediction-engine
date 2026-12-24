"""Shared helpers for Measurement V1: fetching, metrics, calibration."""
import gzip, hashlib, json, math, subprocess, time, urllib.request

UA = {"User-Agent": "Mozilla/5.0", "Accept-Encoding": "gzip"}

def fetch_json(url, retries=4, timeout=60):
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
                if r.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                return json.loads(raw)
        except Exception as e:  # IncompleteRead etc. seen live; retry
            last = e
            time.sleep(1.5 * (i + 1))
    # urllib intermittently gets IncompleteRead on large worker payloads;
    # curl handles them reliably.
    for i in range(retries):
        try:
            out = subprocess.run(
                ["curl", "-sS", "--compressed", "-A", "Mozilla/5.0",
                 "--max-time", str(timeout), url],
                capture_output=True, timeout=timeout + 10)
            if out.returncode == 0 and out.stdout:
                return json.loads(out.stdout)
            last = out.stderr.decode(errors="replace")[:200]
        except Exception as e:
            last = e
        time.sleep(1.5 * (i + 1))
    raise RuntimeError(f"fetch failed {url}: {last}")

def content_hash(obj):
    canon = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canon.encode()).hexdigest()

def _pairs(pred, actual):
    return [(float(p), float(a)) for p, a in zip(pred, actual) if p is not None and a is not None]

def mae(pred, actual):
    ps = _pairs(pred, actual)
    return round(sum(abs(p - a) for p, a in ps) / len(ps), 4) if ps else None

def rmse(pred, actual):
    ps = _pairs(pred, actual)
    return round(math.sqrt(sum((p - a) ** 2 for p, a in ps) / len(ps)), 4) if ps else None

def bias(pred, actual):
    """Mean signed error (predicted - actual). Positive = over-prediction."""
    ps = _pairs(pred, actual)
    return round(sum(p - a for p, a in ps) / len(ps), 4) if ps else None

def brier(probs, outcomes):
    ps = _pairs(probs, outcomes)
    return round(sum((p - o) ** 2 for p, o in ps) / len(ps), 4) if ps else None

def summary(pred, actual):
    ps = _pairs(pred, actual)
    return {"n": len(ps), "mae": mae(pred, actual), "rmse": rmse(pred, actual),
            "bias": bias(pred, actual)}

def calibration_buckets(probs, outcomes, width=0.1):
    """Predicted-probability buckets vs observed frequency, with counts."""
    buckets = []
    n_b = int(round(1 / width))
    for i in range(n_b):
        lo, hi = i * width, (i + 1) * width
        sel = [(p, o) for p, o in _pairs(probs, outcomes)
               if lo <= p < hi or (i == n_b - 1 and p == 1.0)]
        buckets.append({
            "bucket": f"{int(lo*100)}-{int(hi*100)}%", "n": len(sel),
            "meanPredicted": round(sum(p for p, _ in sel) / len(sel), 4) if sel else None,
            "observedRate": round(sum(o for _, o in sel) / len(sel), 4) if sel else None,
        })
    return buckets

def segment_summary(rows, key_fn):
    """rows: list of (predicted, actual, segment_value) -> per-segment summary."""
    groups = {}
    for p, a, seg in rows:
        groups.setdefault(key_fn(seg), []).append((p, a))
    return {k: summary([p for p, _ in v], [a for _, a in v])
            for k, v in sorted(groups.items(), key=lambda kv: str(kv[0]))}

#!/usr/bin/env python3
"""Bucket bridge2 pass@1 results vs the official grader.

Usage: python3 analyze_b2.py <job_dir>
Categories (the verifier-strength signal):
  TRUE_PASS    bridge ok=True,  official=1  -> verifier+solver worked
  FALSE_ACCEPT bridge ok=True,  official=0  -> *** the genericity weakness: verifier blessed a wrong answer
  TRUE_REJECT  bridge ok=False, official=0  -> verifier knew it failed (couldn't fix in rounds) = honest miss
  FALSE_REJECT bridge ok=False, official=1  -> verifier too strict (rare; would lower score)
  ERROR        no result / bridge error / timeout
Also reports, per failing task, what the contract had (stated check? properties? existence-only?).
"""
import json, os, sys, glob
from collections import defaultdict

job = sys.argv[1] if len(sys.argv) > 1 else max(glob.glob("omega/jobs/*/"), key=os.path.getmtime)
job = job.rstrip("/")

def official_reward(td):
    f = os.path.join(td, "verifier", "reward.txt")
    if os.path.isfile(f):
        try: return float(open(f).read().strip())
        except: return None
    return None

def bridge_result(td):
    for f in glob.glob(os.path.join(td, "agent", "*omega-tb-result.json")):
        # the main result, not the .progress/.trace/.code-worker variants
        if f.endswith("result.json"):
            try: return json.load(open(f))
            except: return None
    return None

buckets = defaultdict(list)
detail = []
for td in sorted(glob.glob(os.path.join(job, "*", ""))):
    name = os.path.basename(td.rstrip("/")).rsplit("__", 1)[0]
    rew = official_reward(td)
    br = bridge_result(td)
    if rew is None and br is None:
        continue  # not finished
    ok = bool(br.get("ok")) if br else False
    bv = (br or {}).get("bridge_verification", {}) or {}
    contract = bv.get("contract", {}) or {}
    has_cmd = bool(contract.get("statedCheck"))
    n_props = len(contract.get("properties", []) or [])
    n_size = len(contract.get("sizeLimits", []) or [])
    strength = "cmd" if has_cmd else (f"prop:{n_props}" if n_props else (f"size:{n_size}" if n_size else "EXISTENCE-ONLY"))
    rounds = bv.get("rounds")
    reason = ((bv.get("lastVerdict") or {}).get("reason") or "")[:90]
    n_integrity = len((br or {}).get("integrity_violations", []) or [])
    if rew is None:
        cat = "ERROR(integrity)" if n_integrity > 0 else "ERROR"
    elif ok and rew >= 1.0: cat = "TRUE_PASS"
    elif ok and rew < 1.0:  cat = "FALSE_ACCEPT"
    elif (not ok) and rew < 1.0: cat = "TRUE_REJECT"
    else: cat = "FALSE_REJECT"
    buckets[cat].append(name)
    detail.append((cat, name, rew, ok, strength, rounds, reason))

total = sum(len(v) for v in buckets.values())
print(f"=== {job}  ({total} finished) ===\n")
for c in ["TRUE_PASS", "FALSE_ACCEPT", "TRUE_REJECT", "FALSE_REJECT", "ERROR(integrity)", "ERROR"]:
    print(f"  {c:16} {len(buckets[c]):3}   {', '.join(buckets[c][:12])}{' ...' if len(buckets[c])>12 else ''}")
pass_rate = len(buckets['TRUE_PASS']) / total if total else 0
print(f"\n  pass@1 (official=1): {len(buckets['TRUE_PASS'])}/{total} = {pass_rate:.1%}")
print(f"  FALSE_ACCEPTs (verifier blessed a wrong answer): {len(buckets['FALSE_ACCEPT'])}")
print("\n=== per-task (cat | task | reward | bridge_ok | verifier_strength | rounds | reason) ===")
for cat, name, rew, ok, strength, rounds, reason in sorted(detail):
    print(f"  {cat:13} {name:34} r={rew} ok={ok} [{strength}] rounds={rounds} {reason}")

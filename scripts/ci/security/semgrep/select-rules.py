"""Select the Semgrep registry rules the kit runs, from a pinned semgrep-rules checkout.

    python -I select-rules.py <semgrep-rules dir> <out.yaml> <receipt.json>

Policy (scanners.lock.json rules.semgrep-rules.selection): rule files under
javascript/, typescript/, python/ and dockerfile/ whose rules say
metadata.category: security and whose metadata.subcategory includes "vuln" or
whose metadata.confidence is MEDIUM or HIGH. Low-confidence "audit" rules are
code-review hints, not findings, and are left out on purpose; the receipt lists
how many rules each part of the policy kept and dropped.

Rule files only: a YAML file next to a rule that is a test target (Semgrep's own
test layout) has no top-level `rules:` list and is skipped. Every kept rule is
written into one config file, so a scanned tree can never add its own rules.
Run with the kit's venv Python (PyYAML is in python-requirements.lock).
"""
import json
import os
import sys

import yaml

LANG_DIRS = ("javascript", "typescript", "python", "dockerfile")


def keep(rule):
    meta = rule.get("metadata") or {}
    if str(meta.get("category", "")).lower() != "security":
        return False, "not-security"
    sub = meta.get("subcategory") or []
    if isinstance(sub, str):
        sub = [sub]
    if "vuln" in [str(s).lower() for s in sub]:
        return True, "vuln"
    if str(meta.get("confidence", "")).upper() in ("MEDIUM", "HIGH"):
        return True, "confidence"
    return False, "low-confidence-audit"


def main(root, out_file, receipt_file):
    kept, counts, seen = [], {}, set()
    for lang in LANG_DIRS:
        base = os.path.join(root, lang)
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames.sort()
            for name in sorted(filenames):
                if not name.endswith((".yaml", ".yml")) or ".test." in name or name.endswith(".fixed.yaml"):
                    continue
                path = os.path.join(dirpath, name)
                try:
                    with open(path, encoding="utf-8") as fh:
                        doc = yaml.safe_load(fh)
                except Exception:  # a test target that is not valid YAML on its own
                    counts["unparseable"] = counts.get("unparseable", 0) + 1
                    continue
                if not isinstance(doc, dict) or not isinstance(doc.get("rules"), list):
                    continue
                rel = os.path.relpath(path, root)
                for rule in doc["rules"]:
                    if not isinstance(rule, dict) or "id" not in rule:
                        continue
                    ok, why = keep(rule)
                    counts[why] = counts.get(why, 0) + 1
                    if not ok:
                        continue
                    # Registry ids are path-qualified (javascript.express....); keep that form so
                    # findings name the exact rule file.
                    qualified = rel[: -len(os.path.splitext(rel)[1])].replace(os.sep, ".") + "." + rule["id"]
                    if qualified in seen:
                        continue
                    seen.add(qualified)
                    rule = dict(rule)
                    rule["id"] = qualified
                    kept.append(rule)
    with open(out_file, "w", encoding="utf-8") as fh:
        yaml.safe_dump({"rules": kept}, fh, sort_keys=False)
    with open(receipt_file, "w", encoding="utf-8") as fh:
        json.dump({"languages": list(LANG_DIRS), "kept": len(kept), "counts": counts}, fh, indent=2)
    print(f"semgrep rules kept={len(kept)} {json.dumps(counts, sort_keys=True)}")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    main(*sys.argv[1:])

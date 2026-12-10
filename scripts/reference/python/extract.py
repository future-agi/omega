"""Griffe runner. Usage: python -I extract.py <config.json> <result.json>

The config is written by extract.mjs: {"distributions": [{...}], "repoRoot": "..."}. Output is
{"shards": [shard, ...]}. Source code is read statically (allow_inspection=False); nothing is imported.
"""
import json
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
logging.getLogger("griffe").setLevel(logging.CRITICAL)  # docstring-style warnings are not part of the model

from normalize import build_shard  # noqa: E402


def main(argv: list[str]) -> int:
    config = json.loads(Path(argv[1]).read_text(encoding="utf-8"))
    shards = []
    for dist in config["distributions"]:
        dist["_repoRoot"] = config["repoRoot"]
        shards.append(build_shard(dist))
    shards.sort(key=lambda s: s["package"]["id"])
    Path(argv[2]).write_text(json.dumps({"shards": shards}, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

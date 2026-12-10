# Made-up content only. This file holds no benchmark task, no benchmark task id, no benchmark dialogue and no file path.
"""Research's check of the hand-over folder: a text search for content of research's task split. It prints counts only.

    python3 -I -B check_no_tau2_content.py --split <split file> [--folder <folder>] [--tasks <task file>]

It reads the split file for two things: the task ids in it, and file paths (the path given here and every path the
file names). It never prints an id, a path or a line of a file. The folder is this file's own folder unless --folder
names another. Exit status: nothing found, anything else.

What it can prove, and what it cannot:
  ids     The split's ids are short numerals. A search for them as bare text cannot tell an id from a seed or a cap.
          So the check proves the positions: no quoted numeral is in the folder, nothing in a task-id position is a
          numeral, and the fake adapter's own ids are words with no digit. It also counts the bare numerals that
          equal an id as text; that count is stated and is not required to be zero.
  paths   No needle taken from the split file's path or from a path it names is in the folder, and the folder holds
          no absolute path at all.
  text    Scenario text is searched BY PATTERN only: order-like tokens, long digit runs, name_name_digits tokens and
          mail addresses. The task file is not read, unless --tasks names it. With --tasks, every passage of WINDOW
          characters of every string in that file is searched for in the folder, case and white space folded.
"""
import argparse
import hashlib
import json
import os
import re
import sys

EXPECTED = ("README.md", "check_no_tau2_content.py", "fake_adapter.py", "test_fake_adapter.py")
WINDOW = 50
ID_LISTS = ("FRESH", "IMPROVE", "FRESH_prior", "FRESH_unseen", "D_pareto", "D_feedback", "canaryIds")
QUOTED_NUMERAL = re.compile(r"""(["'])\s*\d+\s*\1""")
ID_POSITION = re.compile(r"task[ _]?id\W{0,6}\d", re.I)
BARE_NUMERAL = re.compile(r"(?<![\w.])\d+(?![\w]|\.\d)")
ABSOLUTE_PATH = re.compile(r"(?<![\w.:/\\<-])/(?:[\w.-]+/)+[\w.-]*")
CATALOGUE_ROW = re.compile(r"""^\s*\(\s*["']([^"']*)["']\s*,""", re.M)
IDENTIFIER_LIKE = (
    re.compile(r"#W\d{4,}"),
    re.compile(r"\b\d{7,}\b"),
    re.compile(r"\b[a-z]+(?:_[a-z]+)+_\d{3,}\b"),
    re.compile(r"\b[\w.+-]+@[\w-]+\.[\w.]+\b"),
)
PATH_PART_MIN = 6


def fold(text):
    return " ".join(text.lower().split())


def windows(text):
    return set(hashlib.sha256(text[k:k + WINDOW].encode("utf-8")).digest()[:10] for k in range(max(0, len(text) - WINDOW + 1)))


def strings_of(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for v in value.values():
            for s in strings_of(v):
                yield s
    elif isinstance(value, list):
        for v in value:
            for s in strings_of(v):
                yield s


def path_needles(split_path, split):
    """Needles for the path search: the given path, every path-like string of the split file, and of each of them the
    file name, the name without its ending, and every folder name of PATH_PART_MIN characters or more that is not a
    plain word (it holds a digit, a hyphen, an underscore or a dot)."""
    paths = [os.path.abspath(split_path)] + [s for s in strings_of(split) if os.sep in s and not s.count(" ")]
    needles = set()
    for p in paths:
        needles.add(p)
        name = os.path.basename(p)
        needles.update((name, os.path.splitext(name)[0]))
        needles.update(part for part in p.split(os.sep) if len(part) >= PATH_PART_MIN and not part.isalpha())
    return sorted(n.lower() for n in needles if len(n) >= PATH_PART_MIN)


def search(folder, split_path, tasks_path=None):
    """-> (list of (label, count, must_be_zero), notes). Reads; prints nothing."""
    with open(split_path, encoding="utf-8") as f:
        split = json.load(f)
    ids = set()
    for key in ID_LISTS:
        ids.update(str(x).strip() for x in (split.get(key) or []))
    names = sorted(os.listdir(folder))
    texts = {}
    for name in names:
        full = os.path.join(folder, name)
        if os.path.isfile(full):
            with open(full, "rb") as f:
                texts[name] = f.read().decode("utf-8", "replace")
    all_text = "\n".join(texts[n] for n in sorted(texts))
    needles = path_needles(split_path, split)
    low = all_text.lower()
    catalogue = CATALOGUE_ROW.findall(texts.get("fake_adapter.py", ""))
    bare = BARE_NUMERAL.findall(all_text)
    rows = [
        ("entries in the folder that are not one of the four expected files", len([n for n in names if n not in EXPECTED]), True),
        ("expected files that are missing", len([n for n in EXPECTED if n not in texts]), True),
        ("quoted numerals in the folder", len(QUOTED_NUMERAL.findall(all_text)), True),
        ("quoted strings equal to an id of the split", sum(all_text.count(q + i + q) for i in ids for q in ('"', "'")), True),
        ("numerals in a task-id position", len(ID_POSITION.findall(all_text)), True),
        ("ids of the fake adapter's task table with a digit", len([c for c in catalogue if re.search(r"\d", c)]), True),
        ("ids of the fake adapter's task table equal to an id of the split", len([c for c in catalogue if c.strip() in ids]), True),
        ("hits of a path needle from the split file", sum(low.count(n) for n in needles), True),
        ("absolute paths in the folder", len(ABSOLUTE_PATH.findall(all_text)), True),
        ("identifier-like tokens (order-like, long digit run, name_name_digits, mail)", sum(len(p.findall(all_text)) for p in IDENTIFIER_LIKE), True),
        ("bare numerals in the folder that equal an id of the split as text", len([b for b in bare if b in ids or str(int(b)) in ids]), False),
    ]
    notes = ["files searched: %d" % len(texts), "ids read from the split: %d (none is printed)" % len(ids),
             "path needles taken from the split file: %d (none is printed)" % len(needles),
             "ids in the fake adapter's task table: %d" % len(catalogue), "bare numerals in the folder: %d" % len(bare)]
    if not catalogue:
        rows.append(("the fake adapter's task table was not found", 1, True))
    if not ids:
        rows.append(("the split file gave no id", 1, True))
    if tasks_path:
        with open(tasks_path, encoding="utf-8") as f:
            wanted = set()
            for s in strings_of(json.load(f)):
                wanted |= windows(fold(s))
        hits = sum(len(windows(fold(t)) & wanted) for t in texts.values())
        notes.append("passages read from the task file: %d (none is printed)" % len(wanted))
        rows.append(("passages of the task file found in the folder", hits, True))
        notes.append("scenario text: searched by pattern AND against the task file")
    else:
        notes.append("scenario text: searched by pattern only; the task file was not read")
    return rows, notes


def main(argv=None):
    parser = argparse.ArgumentParser(description="Text search of the hand-over folder. Prints counts only.")
    parser.add_argument("--split", required=True)
    parser.add_argument("--folder", default=os.path.dirname(os.path.abspath(__file__)))
    parser.add_argument("--tasks", default=None)
    args = parser.parse_args(argv)
    rows, notes = search(args.folder, args.split, args.tasks)
    for note in notes:
        print(note)
    bad = 0
    for label, count, must_be_zero in rows:
        print("%s: %d%s" % (label, count, "" if must_be_zero else "  (stated, not required to be zero)"))
        if must_be_zero and count:
            bad += 1
    print("limit: the split's ids are short numerals, so a bare numeral in the folder (a seed, a cap, an index) can equal one as text. "
          "The lines above prove the positions an id can sit in, not the bare numerals.")
    print("RESULT: %s" % ("PASS" if not bad else "FAIL (%d lines that must be zero are not)" % bad))
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())

# Made-up content only. This file holds no benchmark task, no benchmark task id and no benchmark dialogue.
"""Serves the hand-over fake adapter on the G1 line channel, with chosen caps and a chosen chat function.

    python3 -I -B serve-handover-fake.py --dir <folder holding fake_adapter.py> [--caps '<json object>'] [--chat default|not-done-to-edit]

It checks the sha256 of fake_adapter.py before importing it, serves one generation on standard input and standard
output, and prints FakeAdapter.summary() as one JSON line on standard error, as the fake's own main() does. The
folder is not changed (-B writes no bytecode). The chat function not-done-to-edit calls no model: it turns every
action an evaluation marks NOT done into one ADD line, so the cases that need a promotion are deterministic.
"""
import argparse
import hashlib
import importlib.util
import json
import os
import re
import sys

FAKE_ADAPTER_SHA256 = "3aab4aec95c9bb8d2527063f29c346281b438596b20297ae9af4ba134a7041bd"
NOT_DONE = re.compile(r"expected action ([a-z_]+)\(.*\): NOT done")


def load(folder):
    path = os.path.join(folder, "fake_adapter.py")
    with open(path, "rb") as handle:
        data = handle.read()
    if hashlib.sha256(data).hexdigest() != FAKE_ADAPTER_SHA256:
        raise SystemExit("fake_adapter.py in --dir is not the hand-over file")
    spec = importlib.util.spec_from_file_location("fake_adapter", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def not_done_to_edit(messages, max_tokens):
    actions = []
    for message in messages:
        for name in NOT_DONE.findall(message.get("content") or ""):
            if name not in actions:
                actions.append(name)
    if not actions:
        return "No edits."
    return "\n".join("ADD: Before you finish, do the step %s." % name for name in actions[:3])


CHAT = {"default": None, "not-done-to-edit": not_done_to_edit}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Serve the hand-over fake adapter on the G1 line channel.")
    parser.add_argument("--dir", required=True)
    parser.add_argument("--caps", default="{}")
    parser.add_argument("--chat", default="default", choices=sorted(CHAT))
    args = parser.parse_args(argv)
    fake = load(args.dir)
    caps = json.loads(args.caps)
    if not isinstance(caps, dict):
        raise SystemExit("--caps must be a JSON object")
    adapter = fake.FakeAdapter(caps=caps, chat_fn=CHAT[args.chat])

    def write(text):
        sys.stdout.write(text)
        sys.stdout.flush()

    summary = adapter.serve(sys.stdin, write)
    sys.stderr.write(json.dumps(summary) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

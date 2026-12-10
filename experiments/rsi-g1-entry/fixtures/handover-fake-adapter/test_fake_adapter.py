# Made-up content only. This file holds no benchmark task, no benchmark task id, no benchmark dialogue and no file path.
"""Offline test of the hand-over fake adapter and of the folder check. No model, no network, no install.

    python3 -I -B test_fake_adapter.py
"""
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


A = load("fake_adapter")
C = load("check_no_tau2_content")
KETTLE = A.TASK_IDS[0]
SEED = A.SEEDS[0]
QUOTE = chr(34)


class Trial(unittest.TestCase):
    def test_ids_are_made_up_words(self):
        self.assertEqual(len(A.TASK_IDS), len(set(A.TASK_IDS)))
        for task_id in A.TASK_IDS:
            self.assertTrue(re.match(r"^fake-task-[a-z]+$", task_id), task_id)

    def test_result_has_the_ten_fields_and_the_marker_line(self):
        out = A.FakeAdapter().trial(KETTLE, SEED, "")
        self.assertEqual(tuple(out), A.RESULT_FIELDS)
        self.assertEqual((out["taskId"], out["repeat"], out["usageKnown"]), (KETTLE, SEED, True))
        self.assertIn(out["recorded"], ("pass", "fail"))
        self.assertEqual(out["transcript"].split("\n")[0], "task_id=%s;" % KETTLE)
        self.assertTrue(out["feedback"].startswith("reward="))

    def test_same_request_same_answer(self):
        for task_id in A.TASK_IDS:
            for seed in A.SEEDS:
                self.assertEqual(A.FakeAdapter().trial(task_id, seed, "a block"), A.FakeAdapter().trial(task_id, seed, "a block"))

    def test_the_word_of_a_task_makes_it_pass_and_the_feedback_names_the_missed_action(self):
        for task_id, _boat, word, action in A.TASKS:
            for seed in A.SEEDS:
                with_word = A.FakeAdapter().trial(task_id, seed, "Always mind the %s." % word)
                self.assertEqual(with_word["recorded"], "pass")
                plain = A.FakeAdapter().trial(task_id, seed, "")
                if plain["recorded"] == "fail":
                    self.assertIn("expected action %s(" % action, plain["feedback"])
                    self.assertIn("NOT done", plain["feedback"])
        outcomes = set(A.FakeAdapter().trial(t, s, "")["recorded"] for t in A.TASK_IDS for s in A.SEEDS)
        self.assertEqual(outcomes, {"pass", "fail"})  # without the word both outcomes occur

    def test_charge_of_a_trial(self):
        fake = A.FakeAdapter()
        out = fake.trial(KETTLE, SEED, None)
        self.assertEqual((out["costUsd"], out["requests"]), A.TRIAL_CHARGE)
        self.assertEqual((fake.summary()["usd"], fake.summary()["requests"], fake.summary()["trials"]), A.TRIAL_CHARGE + (1,))


class Refusals(unittest.TestCase):
    def refused(self, fake, *args):
        with self.assertRaises(A.Refused):
            fake.trial(*args)

    def test_unknown_task_is_refused_before_any_charge_and_nothing_more_is_answered(self):
        fake = A.FakeAdapter()
        for bad in ("fake-task-unknown", "", None, len(A.TASK_IDS), list(A.TASK_IDS)):
            fresh = A.FakeAdapter()
            self.refused(fresh, bad, SEED, "")
            self.assertEqual((fresh.usd, fresh.requests, fresh.trials), (0.0, 0, 0))
        self.refused(fake, "fake-task-unknown", SEED, "")
        self.refused(fake, KETTLE, SEED, "")  # latched
        with self.assertRaises(A.Refused):
            fake.chat([{"role": "user", "content": "hello"}])
        self.assertIsNotNone(fake.summary()["void"])

    def test_only_the_improvement_seeds(self):
        for bad in (min(A.SEEDS) - 1, max(A.SEEDS) + 1, float(SEED), str(SEED), True, None):
            self.refused(A.FakeAdapter(), KETTLE, bad, "")

    def test_a_block_must_be_exactly_a_str(self):
        class Sub(str):
            pass
        for bad in (b"bytes", ["a"], {"a": "b"}, len(KETTLE), Sub("x")):
            self.refused(A.FakeAdapter(), KETTLE, SEED, bad)

    def test_a_long_block_is_cut_at_a_line_end_before_the_trial(self):
        line = "x" * (A.BLOCK_MAX_CHARS // len(A.SEEDS) - 1)
        block = "\n".join([line] * (len(A.SEEDS) + 1))
        self.assertGreater(len(block), A.BLOCK_MAX_CHARS)
        cut = A.cut_block(block)
        self.assertLessEqual(len(cut), A.BLOCK_MAX_CHARS)
        self.assertEqual(cut, "\n".join([line] * len(A.SEEDS)))
        self.assertEqual(A.cut_block("  short  "), "short")
        fake = A.FakeAdapter()
        fake.trial(KETTLE, SEED, block)
        self.assertEqual(fake.summary()["blocksCut"], 1)

    def test_a_block_the_adapter_cannot_read_is_an_infra_row_without_charge(self):
        for bad in ("a" + chr(0) + "b", "a" + chr(0xD800) + "b"):
            fake = A.FakeAdapter()
            out = fake.trial(KETTLE, SEED, bad)
            self.assertEqual((out["recorded"], out["costUsd"], out["requests"]), ("infra", 0.0, 0))
            self.assertEqual((fake.usd, fake.requests), (0.0, 0))


class Caps(unittest.TestCase):
    def test_cap_error_ends_the_generation_and_the_end_line_is_still_taken(self):
        fake = A.FakeAdapter(caps={"perGenerationUsd": A.CAPS["perTaskUsd"]})
        fake.trial(KETTLE, SEED, "")  # fits: the whole per-task amount was free
        with self.assertRaises(A.CapReached):
            fake.trial(KETTLE, SEED, "")
        with self.assertRaises(A.CapReached):
            fake.chat([{"role": "user", "content": "hello"}])
        self.assertTrue(fake.summary()["capReached"])
        self.assertIsNone(fake.summary()["void"])  # a cap error is not a refusal
        fake.finish()
        self.assertTrue(fake.summary()["closed"])

    def test_request_cap(self):
        fake = A.FakeAdapter(caps={"perGenerationRequests": A.CHAT_CHARGE[1]})
        fake.chat([])
        with self.assertRaises(A.CapReached):
            fake.chat([])

    def test_default_caps_are_the_numbers_of_the_contract(self):
        self.assertEqual(A.CAPS, {"perGenerationUsd": 1.5, "perGenerationRequests": 1800, "perTaskUsd": 0.2, "perTaskRequests": 100})
        self.assertEqual((A.SEEDS, A.BLOCK_MAX_CHARS, A.CHAT_MAX_TOKENS), ((5, 6, 7, 8), 6000, 2000))


class Chat(unittest.TestCase):
    def test_default_reply_calls_no_model(self):
        fake = A.FakeAdapter()
        out = fake.chat([{"role": "system", "content": "s"}, {"role": "user", "content": "u"}])
        self.assertEqual(out["status"], 200)
        self.assertIn("No model was called", out["text"])
        self.assertEqual((fake.summary()["usd"], fake.summary()["requests"], fake.summary()["chats"]), A.CHAT_CHARGE + (1,))

    def test_your_own_function_is_used_and_the_token_limit_is_capped(self):
        seen = []

        def mine(messages, max_tokens):
            seen.append((len(messages), max_tokens))
            return "mine"
        fake = A.FakeAdapter(chat_fn=mine)
        self.assertEqual(fake.chat([{"role": "user", "content": "u"}], A.CHAT_MAX_TOKENS * len(A.SEEDS))["text"], "mine")
        self.assertEqual(seen, [(1, A.CHAT_MAX_TOKENS)])

    def test_an_empty_answer_is_null(self):
        for empty in ("", "   ", None, len(KETTLE)):
            self.assertIsNone(A.FakeAdapter(chat_fn=lambda m, t: empty).chat([])["text"])

    def test_a_message_that_names_another_task_is_refused(self):
        fake = A.FakeAdapter()
        fake.chat([{"role": "user", "content": "about task_id=%s; only" % KETTLE}])
        with self.assertRaises(A.Refused):
            fake.chat([{"role": "user", "content": "about task_id=fake-task-unknown; too"}])
        for bad in ("text", [["role", "user"]], [{"role": "user", "content": ["a"]}]):
            with self.assertRaises(A.Refused):
                A.FakeAdapter().chat(bad)


class Channel(unittest.TestCase):
    def test_reply_shapes(self):
        fake = A.FakeAdapter()
        out = fake.reply({"id": SEED, "call": "trial", "taskId": KETTLE, "seed": SEED, "block": ""})
        self.assertEqual((sorted(out), out["id"], out["ok"], tuple(out["result"])), (["id", "ok", "result"], SEED, True, A.RESULT_FIELDS))
        out = fake.reply({"id": SEED, "call": "chat", "messages": [{"role": "user", "content": "u"}], "maxTokens": A.CHAT_MAX_TOKENS})
        self.assertEqual((sorted(out), out["ok"], out["status"]), (["id", "ok", "status", "text"], True, 200))
        self.assertEqual(fake.reply({"id": SEED, "call": "sing"}), {"id": SEED, "ok": False, "error": "refused"})
        capped = A.FakeAdapter(caps={"perGenerationRequests": 0})
        self.assertEqual(capped.reply({"id": SEED, "call": "chat", "messages": []}), {"id": SEED, "ok": False, "error": "cap"})
        self.assertEqual(A.FakeAdapter().reply(["not", "an", "object"]), {"id": None, "ok": False, "error": "refused"})

    def test_serve_reads_until_the_end_line_and_checks_the_artifact(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "artifact.txt")
            data = "Always count the oars.\n".encode("utf-8")
            with open(path, "wb") as f:
                f.write(data)
            requests = [
                {"id": SEED, "call": "trial", "taskId": KETTLE, "seed": SEED, "block": "count the oars"},
                {"id": SEED + 1, "call": "chat", "messages": [{"role": "user", "content": "u"}]},
                {"id": SEED + 2, "call": "end", "artifactPath": path, "sha256": hashlib.sha256(data).hexdigest()},
                {"id": SEED + 3, "call": "trial", "taskId": KETTLE, "seed": SEED, "block": ""},
            ]
            lines = [json.dumps(r) + "\n" for r in requests]
            lines.insert(1, "\n")
            out = io.StringIO()
            fake = A.FakeAdapter()
            summary = fake.serve(lines, out.write)
            replies = [json.loads(x) for x in out.getvalue().splitlines()]
            self.assertEqual([r["id"] for r in replies], [SEED, SEED + 1])  # the end line gets no reply; nothing after it is read
            self.assertEqual(replies[0]["result"]["recorded"], "pass")
            self.assertEqual(summary["end"], {"artifactRead": True, "sha256Equal": True, "chars": len(data), "withinCap": True})
            self.assertEqual((summary["trials"], summary["chats"], summary["closed"]), (1, 1, True))
            with self.assertRaises(A.Refused):
                fake.trial(KETTLE, SEED, "")  # the handle is closed

    def test_a_line_that_is_not_json_is_refused(self):
        out = io.StringIO()
        A.FakeAdapter().serve(["not json\n"], out.write)
        self.assertEqual(json.loads(out.getvalue()), {"id": None, "ok": False, "error": "refused"})

    def test_end_without_a_readable_artifact(self):
        fake = A.FakeAdapter()
        self.assertIsNone(fake.reply({"id": SEED, "call": "end"}))
        self.assertEqual(fake.summary()["end"]["artifactRead"], False)


class FolderCheck(unittest.TestCase):
    """The check on a made-up split file. The ids of that file are numerals made at run time."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.inner = os.path.join(self.tmp.name, "made-up-" + "inner-place")
        os.mkdir(self.inner)
        self.split = os.path.join(self.inner, "made-up-" + "split-file.json")
        ids = [str(n) for n in range(len(A.RESULT_FIELDS) * len(A.RESULT_FIELDS))]
        half = len(ids) // 2
        with open(self.split, "w", encoding="utf-8") as f:
            json.dump({"FRESH": ids[:half], "IMPROVE": ids[half:], "canaryIds": ids[half:half + 2],
                       "source": {"path": os.path.join(self.inner, "made-up-" + "source-file.json")}}, f)
        self.copy = os.path.join(self.tmp.name, "copy")
        os.mkdir(self.copy)
        for name in C.EXPECTED:
            shutil.copy(os.path.join(HERE, name), os.path.join(self.copy, name))

    def counts(self, **kw):
        rows, notes = C.search(self.copy, self.split, **kw)
        return dict((label, count) for label, count, must in rows if must), dict((label, count) for label, count, must in rows if not must), notes

    def plant(self, text, name="README.md"):
        with open(os.path.join(self.copy, name), "a", encoding="utf-8") as f:
            f.write("\n" + text + "\n")

    def test_this_folder_is_clean(self):
        must, stated, notes = self.counts()
        self.assertEqual(sorted(set(must.values())), [0], must)
        self.assertEqual(len(stated), 1)
        self.assertIn("scenario text: searched by pattern only; the task file was not read", notes)

    def test_main_prints_counts_only_and_passes(self):
        out, old = io.StringIO(), sys.stdout
        sys.stdout = out
        try:
            code = C.main(["--split", self.split, "--folder", self.copy])
        finally:
            sys.stdout = old
        text = out.getvalue()
        self.assertEqual(code, 0)
        self.assertIn("RESULT: PASS", text)
        self.assertNotIn(self.inner, text)
        self.assertNotIn("made-up-" + "split-file", text)

    def planted(self, text, label, **kw):
        self.plant(text, **kw)
        must, _stated, _notes = self.counts()
        self.assertGreater(must[label], 0, label)

    def test_a_quoted_numeral_is_found(self):
        self.planted("id " + QUOTE + str(SEED) + QUOTE, "quoted numerals in the folder")

    def test_a_quoted_id_of_the_split_is_found(self):
        self.planted("x = " + QUOTE + str(SEED) + QUOTE, "quoted strings equal to an id of the split")

    def test_a_numeral_in_a_task_id_position_is_found(self):
        self.planted("task" + "_id=" + str(SEED) + ";", "numerals in a task-id position")
        self.setUp()
        self.planted("task" + "Id: " + str(SEED), "numerals in a task-id position")

    def test_a_numeral_id_in_the_task_table_is_found(self):
        row = "    (" + QUOTE + str(SEED) + QUOTE + ", " + QUOTE + "Boat" + QUOTE + "),"
        self.planted(row, "ids of the fake adapter's task table with a digit", name="fake_adapter.py")
        must, _stated, _notes = self.counts()
        self.assertGreater(must["ids of the fake adapter's task table equal to an id of the split"], 0)

    def test_a_path_of_the_split_is_found(self):
        self.planted("see " + os.path.basename(self.split), "hits of a path needle from the split file")
        self.setUp()
        self.planted("see " + os.path.basename(self.inner), "hits of a path needle from the split file")
        self.setUp()
        self.planted("from made-up-" + "source-file", "hits of a path needle from the split file")

    def test_an_absolute_path_is_found(self):
        self.planted("at " + os.sep + os.sep.join(["some", "where", "file.txt"]), "absolute paths in the folder")

    def test_identifier_like_tokens_are_found(self):
        label = "identifier-like tokens (order-like, long digit run, name_name_digits, mail)"
        long_run = str(SEED) * (len(A.SEEDS) * 2)
        for token in ("#" + "W" + long_run, long_run, "name" + "_name_" + long_run[:3], "some.one" + "@" + "example.org"):
            self.setUp()
            self.planted("token " + token, label)

    def test_an_extra_entry_or_a_missing_file_is_found(self):
        with open(os.path.join(self.copy, "extra.txt"), "w") as f:
            f.write("x")
        os.remove(os.path.join(self.copy, "README.md"))
        must, _stated, _notes = self.counts()
        self.assertEqual(must["entries in the folder that are not one of the four expected files"], 1)
        self.assertEqual(must["expected files that are missing"], 1)

    def test_bare_numerals_are_stated_not_required_to_be_zero(self):
        _must, stated, _notes = self.counts()
        self.assertGreater(list(stated.values())[0], 0)  # the seeds and the caps are numerals

    def test_task_file_search_finds_a_planted_passage_and_prints_no_text(self):
        # joined at run time, so that this file does not hold the passage itself
        passage = " ".join(("A made-up scenario line", "that is long enough", "to hold one whole", "search passage of the check."))
        self.assertGreater(len(passage), C.WINDOW)
        tasks = os.path.join(self.inner, "made-up-" + "tasks-file.json")
        with open(tasks, "w", encoding="utf-8") as f:
            json.dump([{"id": "x", "scenario": {"text": passage, "short": "too short"}}], f)
        must, _stated, notes = self.counts(tasks_path=tasks)
        self.assertEqual(must["passages of the task file found in the folder"], 0)
        self.assertIn("scenario text: searched by pattern AND against the task file", notes)
        self.plant(passage.upper().replace(" ", "   "))  # case and white space are folded
        must, _stated, _notes = self.counts(tasks_path=tasks)
        self.assertGreater(must["passages of the task file found in the folder"], 0)
        out, old = io.StringIO(), sys.stdout
        sys.stdout = out
        try:
            code = C.main(["--split", self.split, "--folder", self.copy, "--tasks", tasks])
        finally:
            sys.stdout = old
        self.assertEqual(code, 1)
        self.assertNotIn("scenario line", out.getvalue())


if __name__ == "__main__":
    unittest.main()

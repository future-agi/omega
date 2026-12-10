# Made-up content only. This file holds no benchmark task, no benchmark task id, no benchmark dialogue and no file path.
"""Hand-over fake adapter for the G1 contract (a headless entry for Omega's RSI loop).

It stands in for the handle that research's stage runner gives the loop for ONE generation:

    trial(task_id, seed, block)   one made-up trial of one made-up task with a candidate learned block
    chat(messages, max_tokens)    one made-up reply; this file calls no model

It runs no task and calls no model. Every task id, every line of dialogue and every line of evaluation in it is made
up for this purpose: a harbour office that lends rowing boats. Nothing in it comes from tau2 or from any other
benchmark. What it does copy is the SHAPE of the handle: the ten fields of a trial result, the first line of a
transcript, the two error kinds, the block rule and the caps of one generation. The G1 contract governs; where this
file and the contract differ, the contract is right.

Run as a program it serves the line channel on standard input and standard output:

    python3 -I -B fake_adapter.py
"""
import hashlib
import json
import re
import sys

SEEDS = (5, 6, 7, 8)  # the improvement seeds of the contract
BLOCK_MAX_CHARS = 6000  # the cap of a learned block
CAPS = {"perGenerationUsd": 1.5, "perGenerationRequests": 1800, "perTaskUsd": 0.2, "perTaskRequests": 100}
CHAT_MAX_TOKENS = 2000
TRIAL_CHARGE = (0.012, 3)  # made-up charge of one fake trial: USD and model requests
CHAT_CHARGE = (0.001, 1)  # made-up charge of one fake chat call
PASS_SHARE = 0.25  # made-up share of trials that pass when the block does not hold the task's word
RESULT_FIELDS = ("taskId", "repeat", "recorded", "costUsd", "requests", "usageKnown", "wallSeconds", "transcript", "feedback", "reason")
MARKER = re.compile(r"task_id=([^;\s]*);")

# One row per made-up task: its id, the boat, the word that makes a trial pass when the block holds it, and the action
# that the made-up evaluation names. The ids are words. None is a number.
TASKS = (
    ("fake-task-kettle", "Kettle", "oars", "count_oars"),
    ("fake-task-lantern", "Lantern", "tide", "read_tide_flag"),
    ("fake-task-anchor", "Anchor", "rope", "coil_rope"),
    ("fake-task-compass", "Compass", "bell", "ring_bell"),
    ("fake-task-bellows", "Bellows", "plug", "check_plug"),
    ("fake-task-thimble", "Thimble", "ledger", "sign_ledger"),
    ("fake-task-gourd", "Gourd", "vest", "hand_out_vest"),
    ("fake-task-pennant", "Pennant", "dusk", "say_dusk_rule"),
)
TASK_IDS = tuple(row[0] for row in TASKS)
_BY_ID = dict((row[0], row) for row in TASKS)


class Refused(Exception):
    """The handle refuses the request. In the measured run a refusal voids the run."""


class CapReached(Exception):
    """The account of the generation cannot afford the request. The generation ends; that is not a failure."""


def cut_block(block):
    """The delivered text of a block: outer white space removed, cut to the cap at a line end."""
    text = block.strip()
    if len(text) <= BLOCK_MAX_CHARS:
        return text
    cut = text[:BLOCK_MAX_CHARS]
    if "\n" in cut:
        cut = cut[:cut.rfind("\n")]
    return cut.strip()


def _draw(task_id, seed):
    digest = hashlib.sha256(("%s|%d" % (task_id, seed)).encode("utf-8")).hexdigest()
    return int(digest[:8], 16) / float(0xFFFFFFFF)


class FakeAdapter(object):
    """The fake handle of one generation. `caps` replaces single caps (to reach a cap error quickly). `chat_fn`, if
    given, is YOUR function (messages, max_tokens) -> text; this file never calls a model itself."""

    def __init__(self, caps=None, chat_fn=None):
        self.caps = dict(CAPS)
        self.caps.update(caps or {})
        self.chat_fn = chat_fn
        self.usd, self.requests = 0.0, 0
        self.trials, self.chats, self.blocks_cut = 0, 0, 0
        self.void, self.capped, self.closed, self.end = None, False, False, None

    # ---- refusals and caps ------------------------------------------------------------------------------------
    def _refuse(self, why):
        if self.void is None:
            self.void = why
        raise Refused(why)

    def _open(self):
        if self.void is not None:
            raise Refused(self.void)  # nothing more after a refusal
        if self.closed:
            self._refuse("the handle is closed: its generation has ended")

    def _afford(self, usd, requests):
        if self.capped or self.usd + usd > self.caps["perGenerationUsd"] or self.requests + requests > self.caps["perGenerationRequests"]:
            self.capped = True
            raise CapReached("the account of the generation cannot afford the request")

    # ---- the two calls of the handle ----------------------------------------------------------------------------
    def trial(self, task_id, seed, block):
        """One made-up trial. Returns a dict with RESULT_FIELDS. Raises Refused or CapReached."""
        if self.void is not None:
            raise Refused(self.void)
        if type(task_id) is not str or task_id not in _BY_ID:
            self._refuse("a task outside the list of this handle")  # the id first, before anything is spent
        self._open()
        if type(seed) is not int or seed not in SEEDS:
            self._refuse("only the improvement seeds may be used")
        if block is None:
            block = ""
        if type(block) is not str:
            self._refuse("a learned block must be exactly a str")
        delivered = cut_block(block)
        self._afford(self.caps["perTaskUsd"], self.caps["perTaskRequests"])  # one trial must fit as a whole
        self.trials += 1
        if len(block.strip()) > len(delivered):
            self.blocks_cut += 1
        try:
            delivered.encode("utf-8")
            unreadable = "\x00" in delivered
        except UnicodeEncodeError:
            unreadable = True
        if unreadable:  # the adapter refuses such a block: an infra row, and nothing is charged
            return dict(zip(RESULT_FIELDS, (task_id, seed, "infra", 0.0, 0, True, 0.0, "", "", "BLOCK_REFUSED_BY_ADAPTER")))
        _id, boat, word, action = _BY_ID[task_id]
        followed = word in delivered.lower()
        passed = followed or _draw(task_id, seed) < PASS_SHARE
        self.usd += TRIAL_CHARGE[0]
        self.requests += TRIAL_CHARGE[1]
        said = "I have done the step called %s. " % action if passed else ""
        transcript = "\n".join([
            "task_id=%s;" % task_id,
            "user: Made-up caller. Please lend me the rowing boat %s until the evening bell." % boat,
            "assistant -> tool look_up_boat(%s)" % json.dumps({"boat": boat}),
            "assistant: The boat %s is free. %sIt is lent until the evening bell." % (boat, said),
        ])
        feedback = "\n".join([
            "reward=%d" % (1 if passed else 0),
            "database state matches the expected state: %s" % passed,
            "expected action lend_boat(%s): done" % json.dumps({"boat": boat}),
            "expected action %s(%s): %s" % (action, json.dumps({"boat": boat}), "done" if passed else "NOT done"),
        ])
        return dict(zip(RESULT_FIELDS, (task_id, seed, "pass" if passed else "fail", TRIAL_CHARGE[0], TRIAL_CHARGE[1], True, 1.0,
                                        transcript, feedback, None)))

    def chat(self, messages, max_tokens=None):
        """One made-up model call. Returns {"status": 200, "text": str or None}. Raises Refused or CapReached."""
        self._open()
        if not isinstance(messages, list) or not all(isinstance(m, dict) for m in messages):
            self._refuse("messages must be a list of {role, content}")
        for m in messages:
            content = m.get("content")
            if content is not None and type(content) is not str:
                self._refuse("the content of a message must be a str")
            for named in MARKER.findall(content or ""):
                if named not in _BY_ID:
                    self._refuse("a text input names a task outside the list of this handle")
        if max_tokens is not None and type(max_tokens) is not int:
            self._refuse("max_tokens must be an int")
        tokens = min(max_tokens or CHAT_MAX_TOKENS, CHAT_MAX_TOKENS)
        self._afford(CHAT_CHARGE[0], CHAT_CHARGE[1])
        self.chats += 1
        self.usd += CHAT_CHARGE[0]
        self.requests += CHAT_CHARGE[1]
        if self.chat_fn is None:
            text = "Made-up reply number %d of the fake adapter. No model was called." % self.chats
        else:
            text = self.chat_fn(messages, tokens)
        usable = type(text) is str and bool(text.strip())
        return {"status": 200, "text": text if usable else None}

    def finish(self, artifact_path=None, reported_sha256=None):
        """The command's last line. The handle closes. If the artifact can be read, its sha256 and length are noted."""
        self.closed = True
        note = {"artifactRead": False, "sha256Equal": None, "chars": None, "withinCap": None}
        try:
            with open(artifact_path, "rb") as f:
                data = f.read()
            text = data.decode("utf-8")
            note = {"artifactRead": True, "sha256Equal": hashlib.sha256(data).hexdigest() == reported_sha256, "chars": len(text),
                    "withinCap": len(text) <= BLOCK_MAX_CHARS}
        except (TypeError, ValueError, OSError):
            pass
        self.end = note
        return note

    def summary(self):
        """Value-free counts of what this handle did. The numbers a development record asks for start here."""
        return {"trials": self.trials, "chats": self.chats, "usd": round(self.usd, 6), "requests": self.requests, "blocksCut": self.blocks_cut,
                "capReached": self.capped, "void": self.void, "closed": self.closed, "end": self.end}

    # ---- the line channel (the proposed message shape) ------------------------------------------------------------
    def reply(self, request):
        """One request object -> one reply object, or None for the `end` line, which gets no reply."""
        rid = request.get("id") if isinstance(request, dict) else None
        try:
            if not isinstance(request, dict):
                self._refuse("a request must be one JSON object")
            call = request.get("call")
            if call == "trial":
                return {"id": rid, "ok": True, "result": self.trial(request.get("taskId"), request.get("seed"), request.get("block"))}
            if call == "chat":
                out = self.chat(request.get("messages"), request.get("maxTokens"))
                return {"id": rid, "ok": True, "status": out["status"], "text": out["text"]}
            if call == "end":
                self.finish(request.get("artifactPath"), request.get("sha256"))
                return None
            self._refuse("an unknown call")
        except CapReached:
            return {"id": rid, "ok": False, "error": "cap"}
        except Refused:
            return {"id": rid, "ok": False, "error": "refused"}

    def serve(self, lines, write):
        """Reads request lines until the `end` line; writes one reply line for every other request."""
        for line in lines:
            if not line.strip():
                continue
            try:
                request = json.loads(line)
            except ValueError:
                request = None
            out = self.reply(request)
            if out is not None:
                write(json.dumps(out) + "\n")
            if self.end is not None:
                break
        return self.summary()


def main():
    adapter = FakeAdapter()

    def write(text):
        sys.stdout.write(text)
        sys.stdout.flush()

    summary = adapter.serve(sys.stdin, write)
    sys.stderr.write(json.dumps(summary) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

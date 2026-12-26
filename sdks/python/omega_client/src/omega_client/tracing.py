"""In-process tracing without a server: ``traced`` records one span per call to the sink the program sets, nests spans
through calls and awaits, and ``wrap_openai`` records a generation span for each chat completion of an OpenAI-style
client whose settings it can read. Spans are ``span.custom`` trace events in the shape the TypeScript ``traced``
writes, so ``FileTraceSink`` makes a file that ``omega trace`` and the Omega trace readers take. With no sink set, a
traced function is called as it is.

Tracing does not change a call's result or exception. An awaitable that a sync traced function returns, and a wrapped
client's stream, come back as a stand-in: it reports the original's class to ``isinstance`` and ``__class__``, and it
compares, hashes, takes weak references, copies, pickles, iterates and enters ``with`` as the original does. Only
identity (``is``) and ``type()`` show the stand-in. A value that cannot be read is recorded as ``"[unreadable]"``. A
sink that raises is ignored, except ``KeyboardInterrupt`` and ``SystemExit``, which propagate from the traced call.
"""
from __future__ import annotations

import asyncio
import atexit
import base64
import calendar
import collections
import contextvars
import copy
import errno
import datetime
import decimal
import functools
import inspect
import itertools
import json
import math
import operator
import os
import pathlib
import queue
import re
import shutil
import sys
import threading
import time
import types
import urllib.parse
import uuid
import weakref
from collections.abc import Mapping
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple

from ._key_starts import KEY_STARTS

from .types import JsonObject, TracedKind, TraceEvent, TraceSink

__all__ = ["traced", "wrap_openai", "set_trace_sink", "trace_sink", "FileTraceSink", "InMemoryTraceSink"]

_REDACTED = "[redacted]"
_UNREADABLE = "[unreadable]"
_MAX_TEXT, _MAX_ITEMS, _MAX_DEPTH, _MAX_SCAN = 1024, 32, 4, 16384
_WITHHELD = f"[withheld: text over {_MAX_SCAN} characters]"
# One span records at most this many characters of text in all (the budget Omega's span export keeps); past it,
# values are recorded as the marker below and are not read.
_SPAN_BUDGET = _MAX_SCAN
# ...and reads at most this many characters of text to mask them, so the work one span costs is bounded too.
_SPAN_SCAN_BUDGET = 4 * _MAX_SCAN
_SPAN_WITHHELD = f"[withheld: span text over {_SPAN_BUDGET} characters]"
_SPAN_VISIT_BUDGET = 1024
_VISITS_WITHHELD = f"[withheld: span traversal over {_SPAN_VISIT_BUDGET} values]"
_FULL_BUDGET = (_SPAN_BUDGET, _SPAN_SCAN_BUDGET, _SPAN_VISIT_BUDGET)
_INPUT_BUDGET = tuple(limit * 3 // 4 for limit in _FULL_BUDGET)

_KINDS = ("chain", "tool", "llm", "retriever", "custom")
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


# ── sinks and scopes ──────────────────────────────────────────────────────────────────────────────────────────────

class _Scope:
    __slots__ = ("trace_id", "span_id", "sink")

    def __init__(self, trace_id: Optional[str], span_id: Optional[str], sink: Any) -> None:
        self.trace_id, self.span_id, self.sink = trace_id, span_id, sink


_scope: "contextvars.ContextVar[Optional[_Scope]]" = contextvars.ContextVar("omega_client_trace_scope", default=None)
_program_sink: Any = None


def _check_sink(sink: Any) -> None:
    if not callable(getattr(sink, "record", None)):
        raise TypeError("A trace sink is an object with a record(event) method, such as FileTraceSink(path) or InMemoryTraceSink().")


def set_trace_sink(sink: Optional[TraceSink]) -> None:
    """Sets the sink every traced call records to, or clears it with ``None``. A ``trace_sink`` scope takes precedence."""
    global _program_sink
    if sink is not None:
        _check_sink(sink)
    _program_sink = sink


@contextmanager
def trace_sink(sink: TraceSink) -> Iterator[TraceSink]:
    """Makes ``sink`` the sink of every traced call made under the ``with`` block, however deep and across awaits."""
    _check_sink(sink)
    active = _scope.get()
    _scope.set(active if active is not None and active.sink is sink else _Scope(None, None, sink))
    try:
        yield sink
    finally:
        _scope.set(active)


def _leave(token: "contextvars.Token[Optional[_Scope]]") -> None:
    try:
        _scope.reset(token)
    except (ValueError, RuntimeError):
        pass


# True while a sink's ``record`` runs: a traced function it calls is not traced, so a sink cannot recurse into itself.
_in_sink: "contextvars.ContextVar[bool]" = contextvars.ContextVar("omega_in_sink", default=False)


def _active_sink() -> Any:
    if _in_sink.get():
        return None
    scope = _scope.get()
    return scope.sink if scope is not None else _program_sink


class InMemoryTraceSink:
    """Keeps the events in ``events``, oldest first."""

    def __init__(self) -> None:
        self.events: List[TraceEvent] = []

    def record(self, event: TraceEvent) -> None:
        self.events.append(event)


# ── bounded, masked copies of values ──────────────────────────────────────────────────────────────────────────────

_SECRET_VALUE_PATTERNS = [re.compile(pattern, re.ASCII) for pattern in (
    r"(?<![A-Za-z0-9])sk-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_]{20,}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}",
    r"(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{40,}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])xai-[A-Za-z0-9]{40,}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])fw_(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{20,}(?![A-Za-z0-9])",
    r"(?<![A-Za-z0-9])tgp_v1_[A-Za-z0-9_-]{20,}",
    r"(?<![A-Za-z0-9])ABSK[A-Za-z0-9+/]{40,}={0,2}",
    r"(?<![A-Za-z0-9])tvly-[A-Za-z0-9-]{20,}",
    r"(?<![A-Za-z0-9])pcsk_[A-Za-z0-9_]{20,}",
    r"(?<![A-Za-z0-9])(?:e2b|dtn)_[a-f0-9]{20,}",
    r"(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
)]
_KEY_FORMS = tuple((start, re.compile(pattern, re.ASCII)) for start, pattern in KEY_STARTS)
# The same shapes glued to a letter or digit before them (`id:xsk-...`), masked when the match looks generated (a
# digit, a lower-case and an upper-case letter; an AWS key id with a digit; an e2b_ or dtn_ hex key), so a word such as
# `task-...` stays readable.
_GLUED_SECRET_PATTERNS = [re.compile(pattern.pattern.replace("(?<![A-Za-z0-9])", "(?<=[A-Za-z0-9])", 1), re.ASCII)
                          for pattern in _SECRET_VALUE_PATTERNS]


def _glued_secret(match: "re.Match[str]") -> str:
    text = match.group(0)
    generated = re.search(r"\d", text) and re.search(r"[a-z]", text) and re.search(r"[A-Z]", text)
    aws = re.match(r"(?:AKIA|ASIA)[0-9A-Z]{16}$", text) and re.search(r"\d", text)
    hex_key = re.match(r"(?:e2b|dtn)_[a-f0-9]{20,}$", text) and re.search(r"\d", text) and re.search(r"[a-f]", text[4:])
    return _REDACTED if generated or aws or hex_key else text


_AUTH_HEADER = r"(?<![A-Za-z0-9_.-])(?:proxy-)?authorization:[ \t]*"
_AUTH_SCHEME_WORD = r"(?:Bearer|Basic|Token|Digest|Bot)"
_AUTH_LINE_BREAK = r"\r?\n(?![ \t]*[A-Za-z0-9_.-]{1,64}[ \t]*:)"
_AUTH_VALUE = r"[^\s\"',;\\]+"
# A value on a folded line is masked when it reads as a credential: a digit or punctuation, a capital after its first
# character, or 16 characters or more. A plain word (`Token handling is described below`) is prose.
_FOLDED_AUTH_SHAPE = re.compile(r"[0-9+/=_~.-]|(?<=.)[A-Z]", re.ASCII)
# (pattern, replacement) pairs applied in order, as the TypeScript text redaction applies its rules.
_TEXT_RULES: List[Tuple["re.Pattern[str]", Any]] = [(re.compile(pattern, re.ASCII | flags), replacement) for pattern, flags, replacement in (
    # Header text as JSON or a repr (`"authorization": "Token x"`), also when the JSON is itself encoded in a string
    # (`\"cookie\": \"...\"`): the value runs to its closing quote, past escaped quotes inside it.
    (r"((?<!\\)(\\*[\"'])(?:proxy-)?authorization\2\s*[:=]\s*(\\*[\"']))((?:Bearer|Basic|Token|Digest|Bot)\s+)?(?:\\.|[^\\\r\n])*?\3", re.I,
     lambda m: m.group(1) + (m.group(4) or "") + _REDACTED + m.group(3)),
    (r"((?<!\\)(\\*[\"'])(?:set-)?cookie\2\s*[:=]\s*(\\*[\"']))(?:\\.|[^\\\r\n])*?\3", re.I, lambda m: m.group(1) + _REDACTED + m.group(3)),
    # Header lines (`Authorization: Bearer x`, `Cookie: sid=x`). Without a scheme, only a generated-looking value is masked,
    # and a cookie line only when it holds name=value pairs, so prose such as "authorization: required" stays readable.
    # With the scheme on the header line, the value may sit on the next line.
    (rf"({_AUTH_HEADER})({_AUTH_SCHEME_WORD}(?:[ \t]+|{_AUTH_LINE_BREAK}[ \t]*))?([\"']?)({_AUTH_VALUE})", re.I,
     lambda m: m.group(1) + (m.group(2) or "") + m.group(3) + _REDACTED
     if m.group(2) or re.search(r"\d", m.group(4)) or len(m.group(4)) >= 16 else m.group(0)),
    # After a header name with no value, the value may start on one folded line: a line that starts with a space or a
    # tab (`Authorization:\n  Basic x`), not a next header line.
    (rf"({_AUTH_HEADER}{_AUTH_LINE_BREAK}[ \t]+(?:{_AUTH_SCHEME_WORD}(?:[ \t]+|{_AUTH_LINE_BREAK}[ \t]+))?[\"']?)({_AUTH_VALUE})", re.I,
     lambda m: m.group(1) + _REDACTED if len(m.group(2)) >= 16 or _FOLDED_AUTH_SHAPE.search(m.group(2)) else m.group(0)),
    (r"(\b(?:set-)?cookie:[ \t]*)(?=[^\s=;\"']+=)(?:\\.|\"[^\"\r\n]*\"|[^\\\r\n\"'])+", re.I, r"\1" + _REDACTED),
    (r"((?:api[_-]?key|secret|token|password|passwd|access[_-]?key)=)[^&\s\"']+", re.I, r"\1" + _REDACTED),
    # Signed and keyed URLs: the query parameters that carry the key or the signature.
    (r"([?&](?:key|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential"
     r"|access_token|refresh_token|id_token|client_secret)=)[^&\s\"'#]+", re.I, r"\1" + _REDACTED),
    (r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9])", 0, _REDACTED),
    (r"(?<![A-Za-z0-9])hf_[A-Za-z0-9]{16,}(?![A-Za-z0-9])", 0, _REDACTED),
    (r"(?<![A-Za-z0-9])sk-[A-Za-z0-9][A-Za-z0-9_-]{16,}(?![A-Za-z0-9])", 0, _REDACTED),
    (r"(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])", 0, _REDACTED),
    (r"(?<![A-Za-z0-9])(?:[sr]k_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{24,})(?![A-Za-z0-9])", 0, _REDACTED),
    (r"(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])", 0, _REDACTED),
    # A bare bearer token: a generated-looking value (a digit in it, or 20 characters or more) after `Bearer`.
    (r"\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,}=*)", re.I, lambda m: m.group(1) + _REDACTED if re.search(r"\d", m.group(2)) or len(m.group(2)) >= 20 else m.group(0)),
)]
_PASSPHRASE = re.compile(r"(passphrase=)[^&\s\"';,]+", re.I | re.ASCII)
_SCHEME_CHAR = re.compile(r"[a-z0-9+.-]", re.I)
_SCHEME_START = re.compile(r"[a-z]", re.I)
_SPACE = re.compile(r"\s")
# JavaScript's `\s`, which the TypeScript side strips with `-` and `_` before it compares a field name.
_NAME_SEPARATORS = re.compile("[-_\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")
# Compared as a name is: without case, `-`, `_` and spaces.
_ALWAYS_SECRET_NAMES = frozenset(("authorization", "proxyauthorization", "cookie", "setcookie"))
_AUTH_NAMES = frozenset(("credential", "credentials", "bearer", "session", "sessionid", "sid", "pwd", "auth", "otp"))


def _redact_url_userinfo(text: str) -> str:
    """``scheme://user:pass@host`` with the credentials masked, found in linear time: each ``://`` reads its scheme
    backwards and its userinfo forwards."""
    out: List[str] = []
    kept = 0
    colon = text.find("://")
    while colon != -1:
        start = colon
        while start > kept and _SCHEME_CHAR.match(text[start - 1]):
            start -= 1
        while start < colon and not _SCHEME_START.match(text[start]):
            start += 1
        end = colon + 3
        if start != colon:
            while end < len(text) and text[end] not in "/@" and not _SPACE.match(text[end]):
                end += 1
        if start != colon and end != colon + 3 and end < len(text) and text[end] == "@":
            out.append(text[kept:colon + 3] + _REDACTED + "@")
            kept = end + 1
            colon = end
        colon = text.find("://", colon + 1)
    return text if kept == 0 else "".join(out) + text[kept:]


# A name is read as a whole run of name characters and then checked for a secret-like word, which keeps the scan
# linear: a pattern with the word between two open-ended runs backtracks over every split of a long run.
_SECRET_NAME_WORD = re.compile(r"secret|passw(?:or)?d|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credential"
                               r"|tokens?(?![a-z])|_tokens?", re.I | re.ASCII)
_NAME_RUN = r"[A-Za-z0-9_.-]+"
_ASSIGNED_VALUE = re.compile(r"(?<![A-Za-z0-9_.-])(" + _NAME_RUN + r")(\\*[\"']?\s*[:=]\s*\\*[\"']?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})", re.I | re.ASCII)
_COMMAND_LINE = re.compile(r"(?<![A-Za-z0-9_.-])(-{0,2}" + _NAME_RUN + r")([ \t]+)(?=([\"']?)([A-Za-z0-9+/_.~!@#$%^&*-]{8,}={0,2})\3(?![A-Za-z0-9+/_.~!@#$%^&*=-]))", re.I | re.ASCII)
_PLACEHOLDER = re.compile(r"^(?:changeme|change[-_]me|example|your[-_.]|<|\$|process\.|env\.|null|none|true|false|string|undefined|xxxx|\*{4}|redacted)", re.I)
_PRIVATE_KEY_BEGIN = re.compile(r"-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----")
_PRIVATE_KEY_END = re.compile(r"-----END (?:[A-Z ]+ )?PRIVATE KEY(?: BLOCK)?-----")
_KEY_BODY_WINDOW, _KEY_BODY_MAX_CHARS = 8, 16384


def _entropy(value: str) -> float:
    counts: Dict[str, int] = {}
    for char in value:
        counts[char] = counts.get(char, 0) + 1
    return -sum((n / len(value)) * math.log2(n / len(value)) for n in counts.values())


_GENERATED_PART = re.compile(r"(?=[A-Za-z0-9]*[0-9])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{16,}", re.ASCII)


def _looks_like_secret_value(value: str, password_name: bool) -> bool:
    """A value that looks generated: a digit plus mixed classes and enough entropy, not a plain word or a call. A
    dotted name or a run of short words is not one, unless a part of it is generated (`sk-proj-` and 56 random
    characters, a three-part token): 16 letters and digits or more, with a digit, a lower-case and an upper-case letter."""
    words = re.split(r"[-_.]", value)
    generated_part = any(_GENERATED_PART.fullmatch(word) for word in words)
    if not generated_part and (re.match(r"^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$", value, re.A) or (
            len(words) >= 3 and len([w for w in words if re.match(r"^[a-z]{1,10}$", w, re.I)]) * 3 >= len(words) * 2)):
        return False
    if _PLACEHOLDER.match(value) or re.search(r"[(){}]", value) or re.match(r"^[a-z]+(?:[-_.][a-z]+)+$", value, re.I) or not re.search(r"\d", value):
        return False
    classes = len([1 for pattern in ("[a-z]", "[A-Z]", "\\d", "[^A-Za-z0-9]") if re.search(pattern, value, re.A)])
    if len(value) >= 20:
        return _entropy(value) >= 3.3 and classes >= 2
    if len(value) >= 12:
        return _entropy(value) >= 3.0 and classes >= 2
    return password_name and classes >= 3 and _entropy(value) >= 2.8


def _named_secret_spans(text: str) -> List[Tuple[int, int]]:
    """The spans of unprefixed credentials: a generated-looking value after a secret-like name (`name=value`,
    `"name": "value"`) or after a secret-like flag on a command line (`--password value`)."""
    spans: Dict[int, int] = {}
    for match in _ASSIGNED_VALUE.finditer(text):
        name, value = match.group(1), match.group(3)
        if not _SECRET_NAME_WORD.search(name):
            continue
        if re.search(r"(?:name|id|path|file|ref|arn|url|limit)$", name, re.I) and not re.search(r"(?:secret|token|key|password)$", name, re.I):
            continue
        if text[match.end():match.end() + 1] == "(":
            continue
        if _looks_like_secret_value(value, bool(re.search(r"passw|pwd", name, re.I))):
            spans[match.end() - len(value)] = match.end()
    for match in _COMMAND_LINE.finditer(text):
        name, value = match.group(1), match.group(4)
        assigned = re.sub(r"^-+", "", name) + "=" + value
        found = _ASSIGNED_VALUE.match(assigned)
        if found is None or not _SECRET_NAME_WORD.search(found.group(1)) or not _looks_like_secret_value(found.group(3), bool(re.search(r"passw|pwd", found.group(1), re.I))):
            continue
        start = match.end(2) + len(match.group(3))
        spans[start] = start + len(value)
    return sorted(spans.items())


def _private_key_windows(text: str) -> "set[str]":
    windows: "set[str]" = set()
    if "PRIVATE KEY" not in text:
        return windows
    begins = [(m.start(), m.end()) for m in _PRIVATE_KEY_BEGIN.finditer(text)]
    ends = [m.start() for m in _PRIVATE_KEY_END.finditer(text)]
    next_end = 0
    for index, (_, body_start) in enumerate(begins):
        while next_end < len(ends) and ends[next_end] < body_start:
            next_end += 1
        body_end = min(ends[next_end] if next_end < len(ends) else len(text), begins[index + 1][0] if index + 1 < len(begins) else len(text),
                       body_start + _KEY_BODY_MAX_CHARS)
        for at in range(body_start, body_end - _KEY_BODY_WINDOW + 1):
            windows.add(text[at:at + _KEY_BODY_WINDOW])
    return windows


def _sweep_private_key_bodies(out: str, windows: "set[str]") -> str:
    """`out` with every run of characters covered by a key-body window replaced by one `[redacted private key]`."""
    if not windows or len(out) < _KEY_BODY_WINDOW:
        return out
    pieces: List[str] = []
    kept, run_start, run_end = 0, -1, -1
    for at in range(len(out) - _KEY_BODY_WINDOW + 1):
        if out[at:at + _KEY_BODY_WINDOW] not in windows:
            continue
        if at > run_end:
            if run_start != -1:
                pieces.append(out[kept:run_start] + "[redacted private key]")
                kept = run_end
            run_start = at
        run_end = at + _KEY_BODY_WINDOW
    if run_start == -1:
        return out
    return "".join(pieces) + out[kept:run_start] + "[redacted private key]" + out[run_end:]


def _redact_private_key_blocks(text: str) -> str:
    """Each ``-----BEGIN ... PRIVATE KEY-----`` through the first ``-----END ... PRIVATE KEY-----`` after it replaced by
    ``[redacted private key]``, found in one pass over the begin and end lines (a lazy pattern rescans the text from
    every begin line)."""
    if "PRIVATE KEY" not in text:
        return text
    ends = [(m.start(), m.end()) for m in _PRIVATE_KEY_END.finditer(text)]
    pieces: List[str] = []
    kept, next_end = 0, 0
    for begin in _PRIVATE_KEY_BEGIN.finditer(text):
        if begin.start() < kept:
            continue  # inside a block already replaced
        while next_end < len(ends) and ends[next_end][0] < begin.end():
            next_end += 1
        if next_end == len(ends):
            break
        pieces.append(text[kept:begin.start()] + "[redacted private key]")
        kept = ends[next_end][1]
        next_end += 1
    return "".join(pieces) + text[kept:] if pieces else text


_JSON_AUTH_STRING = re.compile(r"(?<!\\)(\\*[\"'])([A-Za-z0-9_. -]{1,64})\1(\s*:\s*)(\\*[\"'])([^\"'\\\r\n]*)\4", re.ASCII)
_JSON_AUTH_NUMBER = re.compile(r"(?<!\\)(\\*[\"'])([A-Za-z0-9_. -]{1,64})\1(\s*:\s*)(-?\d[\d.eE+-]*)", re.ASCII)
_ASSIGNED_AUTH = re.compile(r"(?<![A-Za-z0-9_.-])([A-Za-z0-9_-]{1,64})(=)([^\s&\"',;]+)", re.ASCII)


def _authish(name: str) -> bool:
    return _auth_name(_NAME_SEPARATORS.sub("", name).lower())


def _redact_auth_pairs(text: str) -> str:
    """The value of an `auth`, `otp`, `session`, `sid` or `...signature` name in JSON text or `name=value` text, which is
    masked in structured values by its name and here by the same rule."""
    if not text:
        return text
    out = _JSON_AUTH_STRING.sub(lambda m: m.group(1) + m.group(2) + m.group(1) + m.group(3) + m.group(4) + _REDACTED + m.group(4)
                                if _authish(m.group(2)) and m.group(5) != _REDACTED else m.group(0), text)
    out = _JSON_AUTH_NUMBER.sub(lambda m: m.group(1) + m.group(2) + m.group(1) + m.group(3) + '"' + _REDACTED + '"'
                                if _authish(m.group(2)) else m.group(0), out)
    return _ASSIGNED_AUTH.sub(lambda m: m.group(1) + m.group(2) + _REDACTED if _authish(m.group(1)) and m.group(3) != _REDACTED else m.group(0), out)


_HEADER_LINE = re.compile(r"^([ \t]*([A-Za-z0-9_.-]{1,64})[ \t]*:[ \t]*)(\S[^\r\n]*)", re.ASCII | re.M)
_AUTH_SCHEME = re.compile(_AUTH_SCHEME_WORD + r"[ \t]+", re.ASCII | re.I)
_HEADER_COUNT = re.compile(r"[0-9]+(?:[ \t]*$|[ \t]*,[ \t]*[A-Za-z0-9_.-]+[ \t]*:)", re.ASCII)
_PROSE_WORD = re.compile(r"[A-Za-z][a-z]*'?[a-z]*[.,;:!?]?", re.ASCII)
_PROSE_LINKS = frozenset(("a", "an", "the", "is", "are", "was", "be", "for", "of", "to", "in", "on", "at", "by", "with", "after",
                          "before", "per", "every", "each", "this", "that", "your", "our", "its", "it", "and", "or", "not",
                          "must", "will", "can", "may"))


def _prose(value: str) -> bool:
    """A sentence of plain words (`expires after one hour`), as a heading such as `Token:` introduces: three words or
    more, each letters only, one of them a linking word. A run of words without one (a passphrase) is not prose."""
    words = value.split()
    return (len(words) >= 3 and all(_PROSE_WORD.fullmatch(word) for word in words)
            and any(word.rstrip(".,;:!?").lower() in _PROSE_LINKS for word in words))


def _redact_header_line(match: "re.Match[str]") -> str:
    field, name, value = match.groups()
    if not _sensitive_name(name) or (_token_count_key(name.replace("-", "_")) and _HEADER_COUNT.match(value)):
        return match[0]
    normalized = _NAME_SEPARATORS.sub("", name).lower()
    if normalized in ("authorization", "proxyauthorization"):
        scheme = _AUTH_SCHEME.match(value)
        if scheme is not None:
            return field + scheme[0] + _REDACTED
        # A scheme on its own can introduce a credential on the next line. Keep it for the wrapped form below.
        if _AUTH_SCHEME.fullmatch(value + " "):
            return match[0]
        # Keep explanatory prose such as `authorization: required for this endpoint`.
        first = value.split(maxsplit=1)
        if len(first) == 2 and first[0].isalpha() and len(first[0]) < 16:
            return match[0]
    elif normalized in ("cookie", "setcookie") and "=" not in value and len(value.split(maxsplit=1)) == 2:
        return match[0]
    elif _prose(value):
        return match[0]
    return field + _REDACTED


def _redact_text(text: str) -> str:
    out = _redact_url_userinfo(_HEADER_LINE.sub(_redact_header_line, text))
    # First, because the general form of `sk-` would leave the end of a key with a `-` in it.
    for start, form in _KEY_FORMS:
        if start in out:
            out = form.sub(_REDACTED, out)
    for pattern, replacement in _TEXT_RULES:
        out = pattern.sub(replacement, out)
    out = _redact_auth_pairs(out)
    out = _redact_private_key_blocks(out)
    for pattern in _SECRET_VALUE_PATTERNS:
        out = pattern.sub(_REDACTED, out)
    for pattern in _GLUED_SECRET_PATTERNS:
        out = pattern.sub(_glued_secret, out)
    pieces, cursor = [], 0
    for start, end in _named_secret_spans(out):
        if start < cursor:
            cursor = max(cursor, end)
            continue
        pieces.append(out[cursor:start] + "[REDACTED:secret.assigned-value]")
        cursor = end
    out = "".join(pieces) + out[cursor:] if pieces else out
    out = _PASSPHRASE.sub(r"\1" + _REDACTED, out)
    return _sweep_private_key_bodies(out, _private_key_windows(text))


# A client's keys are masked in any span. Keep them while the client is alive or, without a weak reference, keep
# the most recent keys in a bounded cache. A collected client's keys join that cache, so the spans open while it lived,
# and the spans after it, mask them too.
_known_secrets: Dict[str, None] = {}
_MAX_KNOWN_SECRETS = 64
_client_secrets_kept: Dict[int, Tuple[Any, set[str]]] = {}
# Keys of collected clients, moved into the cache by ordinary code: the weak-reference callback that finds them can run
# inside any allocation, also while the cache is read.
_released_secrets: List[set[str]] = []
# Counts the times keys join the known keys. Each key is also logged with the count it made, so a value read before a
# key was known is masked again when its span closes against the keys learned while the span was open (see _mask_late).
# The log is bounded: a span open while more keys arrive than it holds records the values it read at entry withheld.
_secrets_version = 0
_learned: List[Tuple[int, str]] = []
_MAX_LEARNED = 1024
_learned_floor = 0  # the newest count dropped from the log
_learned_guard = threading.Lock()
_LATE_WITHHELD = f"[withheld: over {_MAX_LEARNED} keys learned while the span was open]"


def _learn(keys: Sequence[str]) -> None:
    """Logs keys that joined the known keys. Called after they are stored, so a span that reads the count after this
    call masks them at entry."""
    global _secrets_version, _learned_floor
    with _learned_guard:
        _secrets_version += 1
        _learned.extend((_secrets_version, key) for key in keys)
        excess = len(_learned) - _MAX_LEARNED
        if excess > 0:
            _learned_floor = _learned[excess - 1][0]
            del _learned[:excess]


def _learned_after(since: int) -> Optional[List[str]]:
    """The keys learned after count ``since``, newest first; None when some of them have left the log."""
    with _learned_guard:
        if since < _learned_floor:
            return None
        found: List[str] = []
        for version, key in reversed(_learned):
            if version <= since:
                break
            found.append(key)
    return found


def _remember_secrets(found: Sequence[str], learned: bool = True) -> None:
    fresh = dict.fromkeys(secret for secret in found if len(secret) >= 8)
    new = [secret for secret in fresh if secret not in _known_secrets]
    _known_secrets.update(fresh)
    while len(_known_secrets) > _MAX_KNOWN_SECRETS:
        _known_secrets.pop(next(iter(_known_secrets)), None)
    if new and learned:
        _learn(new)


def _forget_client_secrets(key: int, ref: Any) -> None:
    entry = _client_secrets_kept.get(key)
    if entry is not None and entry[0] is ref:
        _client_secrets_kept.pop(key, None)
        _released_secrets.append(entry[1])


def _remember_client_secrets(owners: Sequence[Any], found: Sequence[str]) -> None:
    """Keeps ``found`` while the first of ``owners`` that takes a weak reference lives: the client, else its wrapped
    view. With neither, the bounded cache keeps the keys."""
    kept = {secret for secret in found if len(secret) >= 8}
    if not kept:
        return
    for owner in owners:
        key = id(owner)
        earlier = _client_secrets_kept.get(key)
        if earlier is not None and earlier[0]() is owner:
            new = sorted(kept - earlier[1])
            earlier[1].update(kept)
            if new:
                _learn(new)
            return
        try:
            ref = weakref.ref(owner, lambda ref, key=key: _forget_client_secrets(key, ref))
        except TypeError:
            continue
        _client_secrets_kept[key] = (ref, kept)
        _learn(sorted(kept))
        return
    _remember_secrets(found)


def _key_spellings(secret: str) -> Tuple[str, ...]:
    """A key's hex and base64 encodings, plus the base64 fragments it determines inside a longer encoded string."""
    try:
        raw = secret.encode("utf-8")
    except UnicodeEncodeError:
        return (secret,)
    found = [secret, raw.hex(), raw.hex().upper()]
    for encode in (base64.b64encode, base64.urlsafe_b64encode):
        complete = encode(raw).decode("ascii")
        found.extend((complete, complete.rstrip("=")))
    for offset in range(3):
        coded = (base64.b64encode(b"\0" * offset + raw).decode("ascii"), base64.urlsafe_b64encode(b"\0" * offset + raw).decode("ascii"))
        start, end = -(-offset * 8 // 6), (offset + len(raw)) * 8 // 6
        for text in coded:
            part = text[start:end]
            if len(part) >= 8:
                found.append(part)
    return tuple(dict.fromkeys(found))


_MAX_CACHED_KEY_CHARS = 1024
_cached_spellings = functools.lru_cache(maxsize=512)(_key_spellings)


def _spellings(secret: str) -> Tuple[str, ...]:
    if len(secret) > _MAX_SCAN:
        return (secret,)
    if len(secret) > _MAX_CACHED_KEY_CHARS:
        return _key_spellings(secret)
    return _cached_spellings(secret)


def _scrub(text: str, known: Sequence[str]) -> str:
    for secret in known:
        if len(secret) >= 8:
            for spelling in _spellings(secret):
                if spelling in text:
                    text = text.replace(spelling, _REDACTED)
    return text


def _all_known_secrets() -> List[str]:
    while _released_secrets:
        try:
            released = _released_secrets.pop(0)
        except IndexError:
            break
        _remember_secrets(sorted(released), learned=False)
    found = set(_known_secrets)
    for _ref, kept in list(_client_secrets_kept.values()):
        found.update(kept)
    return list(found)


def _scrub_cut(text: str, known: Sequence[str], cut: bool = False) -> str:
    """``_scrub`` for a recorded text, also URL-encoded as ``_mask`` reads it. With ``cut``, the text is one ``_mask``
    cut at 1024 characters and ended with ``…``: the start of a key that ends it is masked too. A text that masking
    makes longer is cut again."""
    body = _scrub(text[:-1] if cut else text, known)
    if "%" in body:
        body = _redact_encoded(body, known)
    if cut:
        for secret in known:
            if len(secret) < 8:
                continue
            for spelling in _spellings(secret):
                for size in range(min(len(spelling) - 1, len(body)), 7, -1):
                    if body.endswith(spelling[:size]):
                        body = body[:-size] + _REDACTED
                        break
    if len(body) > _MAX_TEXT:
        body, cut = body[:_MAX_TEXT], True
    return body + "…" if cut else body


def _remask(value: Any, known: Sequence[str], cuts: "set[int]" = frozenset()) -> Any:
    kind = type(value)
    if kind is str:
        return _scrub_cut(value, known, id(value) in cuts)
    if kind is list:
        return [_remask(item, known, cuts) for item in value]
    if kind is dict:
        out: Dict[Any, Any] = {}
        for key, item in value.items():
            name = _scrub_cut(key, known, id(key) in cuts) if type(key) is str else key
            if name in out:
                count = 2
                while f"{name} ({count})" in out:
                    count += 1
                name = f"{name} ({count})"
            out[name] = _remask(item, known, cuts)
        return out
    return value


def _mask_late(value: Any, since: int, secrets: Sequence[str] = (), cuts: "set[int]" = frozenset()) -> Any:
    """A value recorded when its span opened (count ``since`` of the known keys), masked again when the span closes
    against the keys learned while it was open, and ``secrets``: a key a client takes during the call is masked in
    what the call was given too. Only those keys are read, so the cost follows the keys learned, not the keys known.
    ``cuts`` holds the ids of the texts ``_mask`` cut while the value was recorded."""
    if since == _secrets_version and not secrets:
        return value
    late = _learned_after(since)
    if late is None:
        return {name: _LATE_WITHHELD for name in value} if type(value) is dict else _LATE_WITHHELD
    known = tuple(dict.fromkeys((*secrets, *late)))
    if not known:
        return value
    # The attribute names (`input`, `gen_ai.request.model`) are the span's own: only their values are masked again.
    return {name: _remask(item, known, cuts) for name, item in value.items()} if type(value) is dict else _remask(value, known, cuts)


class _SpanBudget(threading.local):
    left: Optional[int] = None  # characters the span may still record
    scan: int = 0  # characters the span may still read to mask them
    visits: int = 0  # field keys and values the snapshot may still visit
    cuts: "Optional[set[int]]" = None  # ids of the texts cut while a span's input is recorded


_span_budget = _SpanBudget()


def _budget_spent() -> bool:
    left = _span_budget.left
    return left is not None and (left <= 0 or _span_budget.scan <= 0)


def _traversal_limit() -> Optional[str]:
    if _budget_spent():
        return _SPAN_WITHHELD
    if _span_budget.left is not None and _span_budget.visits <= 0:
        return _VISITS_WITHHELD
    return None


def _spend_visit() -> None:
    if _span_budget.left is not None:
        _span_budget.visits -= 1


def _mask(text: str, secrets: Sequence[str]) -> str:
    """The text with secrets masked, then cut to 1024 characters. A text over 16,384 characters is withheld whole, as
    Omega's own span data withholds one, so masking reads a bounded text and no secret is cut in two. While a span's
    attributes are built, its texts share one budget of 16,384 recorded characters and 65,536 read characters; a
    text past either is withheld."""
    size = str.__len__(text)
    if size > _MAX_SCAN:
        return _WITHHELD
    if _span_budget.left is not None:
        if _budget_spent() or size > _span_budget.scan:
            _span_budget.scan = 0
            return _SPAN_WITHHELD
        _span_budget.scan -= size
    out = _LONE_SURROGATE.sub("\ufffd", str.__getitem__(text, slice(None)))
    known = (*secrets, *_all_known_secrets())
    out = _scrub(out, known)
    out = _redact_text(out)
    if "%" in out:
        out = _redact_encoded(out, known)
    cut = len(out) > _MAX_TEXT
    out = out[:_MAX_TEXT] + "…" if cut else out
    if _span_budget.left is not None:
        if len(out) > _span_budget.left:
            _span_budget.left = 0
            return _SPAN_WITHHELD
        _span_budget.left -= len(out)
    if cut and _span_budget.cuts is not None:
        _span_budget.cuts.add(id(out))
    return out


def _redact_encoded(text: str, known: Sequence[str]) -> str:
    """URL-encoded text (`Authorization%3A%20Bearer%20...`, `key%3D...`), also encoded twice: when the decoded text holds
    something to mask, the decoded text is recorded with it masked; otherwise the text stays as it was."""
    decoded = text
    for _ in range(2):
        unquoted = urllib.parse.unquote(decoded)
        if unquoted == decoded:
            break
        decoded = unquoted
    if decoded == text:
        return text
    masked = _redact_text(_scrub(decoded, known))
    return masked if masked != decoded else text


def _auth_name(normalized: str) -> bool:
    """The names that carry a credential without a secret-like word in them (`auth`, `otp`, `sid`, `x-hub-signature`), as
    a separator-free lower-case name."""
    return normalized in _AUTH_NAMES or normalized.endswith("signature") or normalized.endswith("otp")


def _sensitive_name(key: str) -> bool:
    normalized = _NAME_SEPARATORS.sub("", key).lower()
    if normalized.endswith("ref") or normalized.endswith("refs") or normalized in ("secretresolution", "secretresolutionevidence"):
        return normalized in _ALWAYS_SECRET_NAMES
    return (any(word in normalized for word in ("secret", "password", "passwd", "passphrase", "token", "apikey", "accesskey", "authkey",
                                                 "privatekey", "credentialvalue", "jwt"))
            or _auth_name(normalized) or normalized in _ALWAYS_SECRET_NAMES)


def _token_details_key(key: str) -> bool:
    lower = key.lower()
    return lower == "tokens_details" or lower.endswith("_tokens_details")


_TYPE_MRO = type.__dict__["__mro__"]
_TYPE_DICT = type.__dict__["__dict__"]
_TYPE_NAME = type.__dict__["__name__"]
_MISSING = object()


def _inherits(mro: Tuple[type, ...], *bases: type) -> bool:
    return any(parent is base for parent in mro for base in bases)


def _static_member(mro: Tuple[type, ...], name: str) -> Any:
    for base in mro:
        member = _TYPE_DICT.__get__(base).get(name, _MISSING)
        if member is not _MISSING:
            return member
    return _MISSING


def _type_marker(kind: type) -> str:
    return f"[{_TYPE_NAME.__get__(kind)}]"


def _public_fields(value: Any, mro: Tuple[type, ...]) -> Iterator[Tuple[str, Any]]:
    storage = _static_member(mro, "__dict__")
    if type(storage) is types.GetSetDescriptorType or type(storage) is types.MemberDescriptorType:
        fields = storage.__get__(value)
        if type(fields) is dict:
            for name, item in itertools.islice(dict.items(fields), _MAX_ITEMS):
                if type(name) is str and not name.startswith("_"):
                    yield name, item
            return
    declared = _static_member(mro, "__dataclass_fields__")
    if type(declared) is dict:
        for name in itertools.islice(dict.__iter__(declared), _MAX_ITEMS):
            if type(name) is str and not name.startswith("_"):
                slot = _static_member(mro, name)
                if type(slot) is types.MemberDescriptorType:
                    try:
                        yield name, slot.__get__(value)
                    except AttributeError:
                        continue


def _token_details(value: Any) -> Any:
    """Keep the counts in token details, but mask their other values."""
    mro = _TYPE_MRO.__get__(type(value))
    pairs = itertools.islice(dict.items(value), _MAX_ITEMS) if _inherits(mro, dict) else _public_fields(value, mro)
    out = {}
    while True:
        limit = _traversal_limit()
        if limit is not None:
            out["…"] = limit
            break
        pair = next(pairs, None)
        if pair is None:
            break
        _spend_visit()
        key, item = pair
        number = _plain_number(item)
        out[_masked_key(_key_text(key), (), out)] = number if number is not None or item is None else _REDACTED
    return out if out or _inherits(mro, dict) else _REDACTED


def _token_count_key(key: str) -> bool:
    lower = key.lower()
    return lower == "tokens" or lower.endswith("_tokens")


def _plain_number(value: Any) -> Any:
    kind = type(value)
    if kind is bool:
        return None
    mro = _TYPE_MRO.__get__(kind)
    if _inherits(mro, int):
        return int.__int__(value) if int.bit_length(value) <= 4096 else None
    if _inherits(mro, float):
        number = float.__float__(value)
        return number if math.isfinite(number) else None
    return None


def _is_number(value: Any) -> bool:
    return _plain_number(value) is not None


def _key_text(key: Any) -> str:
    kind = type(key)
    if _inherits(_TYPE_MRO.__get__(kind), str):
        if str.__len__(key) > _MAX_SCAN:
            return _WITHHELD
        return _LONE_SURROGATE.sub("�", str.__str__(key))
    if key is None or kind is bool:
        return json.dumps(key)
    number = _plain_number(key)
    return json.dumps(number) if number is not None else _type_marker(kind)


def _text_of(value: Any, kind: type) -> Optional[str]:
    """Format standard-library scalars whose representation does not call application methods."""
    if kind is datetime.datetime or kind is datetime.time:
        tz = value.tzinfo
        return value.isoformat() if tz is None or type(tz) is datetime.timezone else None
    if kind is datetime.date or kind is decimal.Decimal:
        return str(value)
    if kind is uuid.UUID and type(value.int) is int:
        return str(value)
    if (kind is pathlib.PosixPath or kind is pathlib.WindowsPath or
            kind is pathlib.PurePosixPath or kind is pathlib.PureWindowsPath):
        return str(value)
    return None


def _snapshot(value: Any, secrets: Sequence[str] = (), depth: int = 0) -> Any:
    """Take a bounded, masked JSON copy using builtin storage rather than application methods."""
    try:
        return _snapshot_of(value, secrets, depth)
    except BaseException as error:
        _stop_if_asked(error)
        return _UNREADABLE


def _snapshot_of(value: Any, secrets: Sequence[str], depth: int) -> Any:
    limit = _traversal_limit()
    if limit is not None:
        return limit
    _spend_visit()
    kind = type(value)
    mro = _TYPE_MRO.__get__(kind)
    if value is None or kind is bool:
        return value
    if _inherits(mro, str):
        return _mask(value, secrets)
    if _inherits(mro, int):
        return int.__int__(value) if int.bit_length(value) <= 4096 else "[integer too large]"
    if _inherits(mro, float):
        number = float.__float__(value)
        return number if math.isfinite(number) else None
    if _inherits(mro, _Forward):
        return _type_marker(type(object.__getattribute__(value, "_target")))
    text = _text_of(value, kind)
    if text is not None:
        return _mask(text, secrets)
    if _inherits(mro, bytes, bytearray, memoryview, range, type) or callable(value):
        return _type_marker(kind)
    if depth >= _MAX_DEPTH:
        return "[too deep]"
    names = _namedtuple_fields(value, mro)
    if names is not None:
        items = itertools.islice(tuple.__iter__(value), _MAX_ITEMS)
        return _fields(zip(names, items), secrets, depth)
    for base in (list, tuple, set, frozenset):
        if _inherits(mro, base):
            items_out: List[Any] = []
            items = itertools.islice(base.__iter__(value), _MAX_ITEMS)
            for _ in range(_MAX_ITEMS):
                limit = _traversal_limit()
                if limit is not None:
                    items_out.append(limit)
                    break
                item = next(items, _MISSING)
                if item is _MISSING:
                    break
                items_out.append(_snapshot(item, secrets, depth + 1))
            return items_out
    if _inherits(mro, dict):
        pairs = itertools.islice(dict.items(value), _MAX_ITEMS)
        return _fields(pairs, secrets, depth)
    if _inherits(mro, Mapping):
        # Another mapping shows its entries through its own methods, which tracing does not call, and its storage
        # (a UserDict's `data`) may hold what those methods leave out: it is recorded by type.
        return _type_marker(kind)
    return _fields(_public_fields(value, mro), secrets, depth) or _type_marker(kind)


def _namedtuple_fields(value: Any, mro: Tuple[type, ...]) -> Optional[List[str]]:
    """Read a namedtuple's field names from its class storage."""
    if not _inherits(mro, tuple):
        return None
    names = _static_member(mro, "_fields")
    if type(names) is not tuple or len(names) != tuple.__len__(value):
        return None
    bounded = names[:_MAX_ITEMS]
    return list(bounded) if all(type(name) is str for name in bounded) else None


def _masked_key(key: str, secrets: Sequence[str], taken: Dict[str, Any]) -> str:
    """The key masked as a text is masked, so a secret used as a key is not written; a key that masks to one already
    taken gets a count, so no value is lost."""
    masked = _mask(key, secrets)
    if masked not in taken:
        return masked
    count = 2
    while f"{masked} ({count})" in taken:
        count += 1
    return f"{masked} ({count})"


def _fields(entries: Iterator[Tuple[Any, Any]], secrets: Sequence[str], depth: int) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for _ in range(_MAX_ITEMS):
        limit = _traversal_limit()
        if limit is not None:
            out["…"] = limit
            break
        pair = next(entries, None)
        if pair is None:
            break
        _spend_visit()
        raw_key, item = pair
        name = _key_text(raw_key)
        key = _masked_key(name, secrets, out)
        if not _sensitive_name(name):
            out[key] = _snapshot(item, secrets, depth + 1)
        elif _token_details_key(name):
            out[key] = _token_details(item)
        else:
            number = _plain_number(item) if _token_count_key(name) else None
            out[key] = number if number is not None else _REDACTED
    return out


def _stop_if_asked(error: BaseException) -> None:
    """Reading a user's value cannot change the traced call, so any exception from it is contained; a request to stop the
    program (Ctrl-C, ``SystemExit``) is not the value's to swallow."""
    if isinstance(error, (KeyboardInterrupt, SystemExit)):
        raise error


def _safe(read: Callable[[], Any], default: Any = None) -> Any:
    try:
        return read()
    except BaseException as error:
        _stop_if_asked(error)
        return default


def _failure(error: BaseException, secrets: Sequence[str]) -> JsonObject:
    """An ERROR span's record of an exception: its type, the masked ``code`` its class carries and an HTTP status. The
    exception's text is not recorded, as the TypeScript ``traced`` does not record it."""
    status = None
    for name in ("status_code", "status"):
        found = _safe(lambda: getattr(error, name, None))
        if isinstance(found, int) and not isinstance(found, bool):
            status = found
            break
    out: JsonObject = {"error.type": _safe(lambda: type(error).__name__, _UNREADABLE)}
    code = _safe(lambda: type.__getattribute__(type(error), "code"))
    if isinstance(code, str) and 0 < str.__len__(code) <= 64:
        out["error.code"] = _safe(lambda: _mask(code, secrets), _REDACTED)
    if status is not None:
        out["http.response.status_code"] = status
    return out


# ── spans ─────────────────────────────────────────────────────────────────────────────────────────────────────────

def _now_ms() -> int:
    return int(time.time() * 1000)


def _iso(ms: int) -> str:
    seconds, milli = divmod(ms, 1000)
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(seconds)) + f".{milli:03d}Z"


def _span_id(event_id: str) -> str:
    """``span_`` and the 8-digit FNV-1a hash of the event id: the id the OpenTelemetry export gives a ``span.custom``
    event, so a span's children keep their ``parentSpanId`` through the export."""
    h = 0x811C9DC5
    for char in event_id:
        h ^= ord(char)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"span_{h:08x}"


class _Open:
    __slots__ = ("scope", "parent", "event_id", "started", "clock", "pid")

    def __init__(self, sink: Any) -> None:
        parent = _scope.get()
        trace_id = parent.trace_id if parent is not None and parent.trace_id is not None else f"trace_{uuid.uuid4()}"
        self.event_id = f"evt_{uuid.uuid4()}"
        self.scope = _Scope(trace_id, _span_id(self.event_id), sink)
        self.parent = parent.span_id if parent is not None else None
        self.started = _now_ms()
        self.clock = time.perf_counter()
        self.pid = os.getpid()


_pending: "set[Any]" = set()


def _run_privately(coroutine: Any) -> None:
    """Runs ``coroutine`` to its end on a loop of its own, with no loop running in this thread. Unlike ``asyncio.run``,
    it does not set or clear the thread's event loop, so ``asyncio.get_event_loop()`` answers as it did before."""
    loop = asyncio.new_event_loop()
    try:
        loop.run_until_complete(coroutine)
    finally:
        try:
            loop.run_until_complete(loop.shutdown_asyncgens())
        finally:
            loop.close()


def _settle(recorded: Any) -> None:
    """A sink's awaitable result is left to finish on its own; it cannot raise into the caller."""
    if not inspect.isawaitable(recorded):
        return
    if asyncio.isfuture(recorded):
        recorded.add_done_callback(lambda future: future.cancelled() or future.exception())
        return

    async def drain() -> None:
        try:
            await recorded
        except BaseException:
            pass

    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        _run_privately(drain())
        return
    task = loop.create_task(drain())
    _pending.add(task)
    task.add_done_callback(_pending.discard)


def _attributes_or(build: Callable[[], JsonObject], fallback: JsonObject,
                   budget: Tuple[int, ...] = _FULL_BUDGET) -> JsonObject:
    """Read span attributes within the supplied budget, or return the fallback if capture fails."""
    previous = (_span_budget.left, _span_budget.scan, _span_budget.visits)
    _span_budget.left, _span_budget.scan, _span_budget.visits = budget
    try:
        return build()
    except BaseException as error:
        _stop_if_asked(error)
        return {**fallback, "omega.attributes": _UNREADABLE}
    finally:
        _span_budget.left, _span_budget.scan, _span_budget.visits = previous


def _close(span: _Open, name: str, status: str, attributes: JsonObject) -> None:
    if span.pid != os.getpid():
        return
    try:
        end = max(span.started, _now_ms())
        stamp = _iso(end)
        data: JsonObject = {"name": _mask(name, ()), "spanId": span.scope.span_id}
        if span.parent is not None:
            data["parentSpanId"] = span.parent
        data.update({"startTime": _iso(span.started), "endTime": stamp, "durationMs": max(0.0, (time.perf_counter() - span.clock) * 1000),
                     "status": status, "attributes": attributes})
        event = {"id": span.event_id, "traceId": span.scope.trace_id, "runId": span.scope.trace_id, "kind": "span.custom",
                 "timestamp": stamp, "data": data}
        inside = _in_sink.set(True)
        try:
            _settle(span.scope.sink.record(event))
        finally:
            _in_sink.reset(inside)
    except (KeyboardInterrupt, SystemExit):
        raise  # the program is asked to stop: that wins over the traced call's own outcome
    except BaseException:
        pass  # a span that cannot be built, or a sink that fails, does not change the traced call


def _signature_of(target: Any) -> Optional[inspect.Signature]:
    try:
        return inspect.signature(target)
    except Exception:
        return None


def _arguments(signature: Optional[inspect.Signature], args: Tuple[Any, ...], kwargs: Dict[str, Any]) -> Dict[str, Any]:
    """The call's arguments by parameter name; ``args`` and ``kwargs`` when the signature cannot bind them."""
    if signature is not None:
        try:
            bound = dict(signature.bind_partial(*args, **kwargs).arguments)
            first = next(iter(signature.parameters), None)
            if first in ("self", "cls"):
                bound.pop(first, None)
            return bound
        except Exception:
            pass
    return {"args": list(args), "kwargs": dict(kwargs)}


def _capture_input(build: Callable[[], JsonObject]) -> Tuple[JsonObject, Tuple[int, ...], "set[int]"]:
    """The span's input attributes, the budget left for the rest of the span, and the ids of the texts cut in them
    (the recorded value holds those texts, so their ids stay theirs while it lives)."""
    reserved = tuple(total - part for total, part in zip(_FULL_BUDGET, _INPUT_BUDGET))
    remaining = reserved
    cuts: "set[int]" = set()

    def take() -> JsonObject:
        nonlocal remaining
        previous = _span_budget.cuts
        _span_budget.cuts = cuts
        try:
            return build()
        finally:
            _span_budget.cuts = previous
            left = (_span_budget.left or 0, _span_budget.scan, _span_budget.visits)
            remaining = tuple(amount + unused for amount, unused in zip(reserved, left))

    return _attributes_or(take, {}, _INPUT_BUDGET), remaining, cuts


def _terminal_first(base: Callable[[], JsonObject], terminal: Callable[[], JsonObject]) -> JsonObject:
    final = terminal()
    return {**base(), **final}


class _GeneratorDispatch(functools.partial):
    """A traced sync generator function. With no sink at the call it returns the target's own generator, so throw,
    send and close act as they do untraced; with a sink, a generator that steps the target under the span. It reads
    as a generator function to ``inspect``, binds as a method, and pickles and copies by name as a function does."""

    __slots__ = ("_target",)

    def __new__(cls, target: Callable[..., Any], drive: Callable[..., Any]) -> "_GeneratorDispatch":
        dispatch = super().__new__(cls, drive)
        dispatch._target = target
        return functools.update_wrapper(dispatch, target)

    def __get__(self, instance: Any, owner: Optional[type] = None) -> Any:
        return self if instance is None else types.MethodType(self, instance)

    def __call__(self, /, *args: Any, **kwargs: Any) -> Any:
        sink = _active_sink()
        inner = self._target(*args, **kwargs)
        return inner if sink is None else self.func(inner, args, kwargs)

    def __reduce__(self) -> str:
        # Pickled and copied by name, as a function is: the module's attribute is this object.
        return self.__qualname__

    def __reduce_ex__(self, protocol: Any) -> str:
        return self.__qualname__

    def __repr__(self) -> str:
        return f"<function {self.__qualname__} at {id(self):#x}>"


def traced(fn: Optional[Callable[..., Any]] = None, *, name: Optional[str] = None, kind: TracedKind = "chain",
           metadata: Optional[JsonObject] = None, capture_input: bool = True, capture_output: bool = True) -> Any:
    """Wraps ``fn`` so each call records one span (name, kind, input, output, duration, status, error) to the active
    sink, nested under the traced call that made it. Use it as ``@traced``, ``@traced(name="answer")`` or
    ``traced(fn, name="answer")``; it wraps plain and ``async def`` functions. The result, or the exception, is
    ``fn``'s own; with no sink set, ``fn`` runs as it is. A sink that raises is ignored, except ``KeyboardInterrupt`` and
    ``SystemExit``: a request to stop the program propagates from the traced call, in place of its result or exception.
    A traced function a sink calls is not traced.

    ``name`` is the span's name (the function's own name by default), ``kind`` is one of ``chain`` (default), ``tool``,
    ``llm``, ``retriever`` and ``custom``, ``metadata`` is JSON recorded with each span, and ``capture_input`` and
    ``capture_output`` turn off recording the arguments and the result. ``inspect`` recognizes traced generator
    functions (sync or async). A sync generator created without an active sink is the target's own generator. Its
    span, when recorded, covers the iteration, closes when the generator ends with the first 32 items it yielded as
    its output, and is an ERROR marked ``omega.stream.abandoned`` when the caller closes it before its end."""
    if kind not in _KINDS:
        raise ValueError(f"kind is one of {', '.join(_KINDS)}.")
    if name is not None and not isinstance(name, str):
        raise TypeError("traced's name is the span's name, a str.")

    def decorate(target: Callable[..., Any]) -> Callable[..., Any]:
        if not callable(target):
            raise TypeError("traced needs a function to wrap.")
        span_name = name if name is not None else (_safe(lambda: target.__name__) or "traced")
        signature = _signature_of(target)
        fallback: JsonObject = {"omega.span.kind": kind}

        def recorder(sink: Any, args: Tuple[Any, ...], kwargs: Dict[str, Any]) -> Tuple[
                _Open, Callable[[Any], None], Callable[[BaseException], None], Callable[[], None],
                Callable[[Optional[List[Any]]], None]]:
            # Called through _safe: when the span cannot be set up, the call runs as it is and records nothing.
            span = _Open(sink)
            # The input is read before the function runs, so what is recorded is what it was called with.
            since = _secrets_version
            frozen, remaining, cuts = (_capture_input(lambda: {"input": _snapshot(_arguments(signature, args, kwargs))})
                                       if capture_input else ({}, _FULL_BUDGET, set()))

            def base() -> JsonObject:
                attributes: JsonObject = {"omega.span.kind": kind}
                if metadata is not None:
                    attributes["metadata"] = _snapshot(metadata)
                attributes.update(_mask_late(frozen, since, (), cuts))
                return attributes

            def record(status: str, terminal: Callable[[], JsonObject]) -> None:
                attributes = _attributes_or(lambda: _terminal_first(base, terminal), fallback, remaining)
                _close(span, span_name, status, attributes)

            def done(value: Any) -> None:
                record("OK", lambda: {"output": _snapshot(value)} if capture_output else {})

            def fail(error: BaseException) -> None:
                record("ERROR", lambda: _failure(error, ()))

            def abandon() -> None:
                record("ERROR", lambda: _NOT_AWAITED)

            def abandoned(yielded: Optional[List[Any]]) -> None:
                def terminal() -> JsonObject:
                    fields: JsonObject = {"omega.stream.abandoned": True, "error.type": "stream_abandoned"}
                    if capture_output:
                        fields["output"] = _snapshot(yielded)
                    return fields
                record("ERROR", terminal)

            return span, done, fail, abandon, abandoned

        if inspect.isgeneratorfunction(target):
            def drive(inner: Any, args: Tuple[Any, ...], kwargs: Dict[str, Any]) -> Any:
                sink = _active_sink()
                recording = _safe(lambda: recorder(sink, args, kwargs)) if sink is not None else None
                span, done, fail, _, abandoned = recording if recording is not None else (None, None, None, None, None)
                if span is not None:
                    _ensure_drainer()
                # The generator runs one step at a time under the span, so calls it makes nest under it and the
                # caller's code between steps does not.
                resume = _ResumeScope(span.scope) if span is not None else None
                yielded: Optional[List[Any]] = [] if span is not None and capture_output else None
                still_open = _StillOpen(functools.partial(abandoned, yielded)) if abandoned is not None else None
                sent, thrown = None, None
                exit_injected = False
                while True:
                    try:
                        if resume is None:
                            item = inner.send(sent) if thrown is None else inner.throw(thrown)
                        else:
                            item = resume.call(inner.send, sent) if thrown is None else resume.call(inner.throw, thrown)
                        exit_injected = False
                    except StopIteration as stop:
                        if not exit_injected and still_open is not None and still_open.end():
                            done(yielded)
                        return stop.value
                    except BaseException as error:
                        if resume is not None:
                            _trim_scoped_steps(error)
                        if not exit_injected and still_open is not None and still_open.end():
                            fail(error)
                        raise
                    finally:
                        if exit_injected and still_open is not None and still_open.end():
                            # Finalizers can run while the sink holds its own lock.
                            _defer(functools.partial(abandoned, yielded))
                    if yielded is not None and len(yielded) < _MAX_ITEMS:
                        yielded.append(item)
                    sent, thrown = None, None
                    try:
                        # Forwarded with throw so the generator can answer a GeneratorExit with an item, as it can
                        # untraced; `yield from` turns every GeneratorExit into a close.
                        sent = yield item
                    except BaseException as error:
                        exit_injected, thrown = _closing(error), error
                        # Remove the drive's yield frame before passing the exception into the generator.
                        tb = BaseException.__traceback__.__get__(error)
                        if tb is not None:
                            BaseException.__traceback__.__set__(error, tb.tb_next)
                        del tb
                    finally:
                        del item

            return _GeneratorDispatch(target, drive)
        elif inspect.isasyncgenfunction(target):
            @functools.wraps(target)
            async def wrapper(*args: Any, **kwargs: Any) -> Any:
                sink = _active_sink()
                recording = _safe(lambda: recorder(sink, args, kwargs)) if sink is not None else None
                span, done, fail, _, abandoned = recording if recording is not None else (None, None, None, None, None)
                if span is not None:
                    _ensure_drainer()
                resume = _ResumeScope(span.scope) if span is not None else None
                inner = None
                yielded: Optional[List[Any]] = [] if span is not None and capture_output else None
                still_open = _StillOpen(functools.partial(abandoned, yielded)) if abandoned is not None else None
                sent, thrown = None, None
                exit_injected = False
                while True:
                    try:
                        if inner is None:
                            inner = target(*args, **kwargs)
                        operation = inner.asend(sent) if thrown is None else inner.athrow(thrown)
                        item = await (_scoped_await(operation, resume) if resume is not None else operation)
                        # A loop can close the inner generator first; athrow on it returns without yielding.
                        if exit_injected and type(inner) is types.AsyncGeneratorType and inner.ag_frame is None:
                            return
                        exit_injected = False
                    except StopAsyncIteration:
                        if not exit_injected and still_open is not None and still_open.end():
                            done(yielded)
                        return
                    except BaseException as error:
                        if resume is not None:
                            _trim_scoped_steps(error)
                        if not exit_injected and still_open is not None and still_open.end():
                            fail(error)
                        raise
                    finally:
                        if exit_injected and still_open is not None and still_open.end():
                            # Off this stack: a collected generator finalizes where the sink may hold its own lock.
                            _defer(functools.partial(abandoned, yielded))
                    if yielded is not None and len(yielded) < _MAX_ITEMS:
                        yielded.append(item)
                    sent, thrown = None, None
                    try:
                        sent = yield item
                    except GeneratorExit as error:
                        # Thrown in as the untraced generator gets it: a close ends it, and an athrow of
                        # GeneratorExit returns the item the generator yields in reply.
                        exit_injected, thrown = _closing(error), error
                    except BaseException as error:
                        thrown = error
                    finally:
                        del item
        elif inspect.iscoroutinefunction(target):
            @functools.wraps(target)
            async def wrapper(*args: Any, **kwargs: Any) -> Any:
                sink = _active_sink()
                recording = _safe(lambda: recorder(sink, args, kwargs)) if sink is not None else None
                if recording is None:
                    return await target(*args, **kwargs)
                span, done, fail, _, _ = recording
                try:
                    result = await _scoped_await(target(*args, **kwargs), _ResumeScope(span.scope))
                except BaseException as error:
                    _trim_scoped_steps(error)
                    fail(error)
                    raise
                done(result)
                return result
        else:
            @functools.wraps(target)
            def wrapper(*args: Any, **kwargs: Any) -> Any:
                sink = _active_sink()
                recording = _safe(lambda: recorder(sink, args, kwargs)) if sink is not None else None
                if recording is None:
                    return target(*args, **kwargs)
                span, done, fail, abandon, _ = recording
                token = _scope.set(span.scope)
                try:
                    result = target(*args, **kwargs)
                except BaseException as error:
                    _leave(token)
                    fail(error)
                    raise
                _leave(token)
                return _follow(result, span, done, fail, abandon)
        return wrapper

    return decorate if fn is None else decorate(fn)


def _closing(error: BaseException) -> bool:
    """True for the GeneratorExit that ``close()`` and ``aclose()`` throw: a plain one with no message. A GeneratorExit
    with a message, or of a subclass, is one the caller threw, and ends the span as any other error does."""
    return type(error) is GeneratorExit and not error.args


class _StillOpen:
    """The abandoned record of a traced generator's span, made if the generator is collected with the span open: a
    generator that answers a close with an item is cleared without running more of its code. Made once, and off the
    finalizer's stack."""

    __slots__ = ("record",)

    def __init__(self, record: Callable[[], None]) -> None:
        self.record: Optional[Callable[[], None]] = record

    def end(self) -> bool:
        """Marks the span as ended; True the first time."""
        record, self.record = self.record, None
        return record is not None

    def __del__(self) -> None:
        record, self.record = self.record, None
        if record is not None:
            try:
                _defer(record)
            except Exception:
                pass


def _future_error(future: Any) -> Optional[BaseException]:
    """A settled future's exception, read without marking it retrieved: asyncio still reports a failure that the
    program does not handle, as it does untraced."""
    try:
        error = object.__getattribute__(future, "_exception")
    except AttributeError:
        return future.exception()
    return error if isinstance(error, BaseException) else None


def _awaitable_kind(result: Any) -> Optional[str]:
    """Classify awaitables from their actual type without resolving proxy attributes."""
    kind = type(result)
    mro = _TYPE_MRO.__get__(kind)
    if _inherits(mro, asyncio.Future):
        return "future"
    marker = _static_member(mro, "_asyncio_future_blocking")
    if marker is not _MISSING and marker is not None and _safe(lambda: asyncio.isfuture(result), False):
        return "future"
    if kind is types.CoroutineType:
        return "awaitable"
    if kind is types.GeneratorType:
        return "awaitable" if result.gi_code.co_flags & inspect.CO_ITERABLE_COROUTINE else None
    await_method = _static_member(mro, "__await__")
    return "awaitable" if await_method is not _MISSING and await_method is not None else None


def _follow(result: Any, span: _Open, done: Callable[[Any], None], fail: Callable[[BaseException], None],
            abandon: Callable[[], None]) -> Any:
    """A sync call's result: recorded at once, or when an awaitable it returned settles. A future is returned as it
    is and recorded from a callback; any other awaitable is handed back as an ``_Awaited`` of the same class."""
    kind = _awaitable_kind(result)
    if kind == "awaitable":
        def settle(value: Any) -> Any:
            done(value)
            return value
        return _stand_in(result, span.scope, settle, fail, abandon)
    if kind == "future":
        def settled(future: "asyncio.Future[Any]") -> None:
            try:
                if future.cancelled():
                    fail(asyncio.CancelledError())
                elif _future_error(future) is not None:
                    fail(_future_error(future))  # type: ignore[arg-type]
                else:
                    done(future.result())
            except Exception:
                pass
        try:
            result.add_done_callback(settled)
        except Exception:
            # The future's loop is closed, so a callback cannot be scheduled: a settled future records from its state
            # at once, and one that does not settle is recorded as not awaited.
            if _safe(result.done, False):
                settled(result)
            else:
                abandon()
        return result
    done(result)
    return result


# ── wrap_openai ───────────────────────────────────────────────────────────────────────────────────────────────────

def _get(obj: Any, key: Any) -> Any:
    """A named field of a mapping or an object, or an index of list or tuple storage: the provider's answers are dicts
    or objects. An index of any other value (a one-shot iterator of choices) is not read, so the caller gets it whole."""
    if isinstance(key, int):
        try:
            if issubclass(type(obj), list):
                return list.__getitem__(obj, key)
            if issubclass(type(obj), tuple):
                return tuple.__getitem__(obj, key)
        except IndexError:
            pass
        return None
    if isinstance(obj, Mapping):
        return dict.get(obj, key) if isinstance(obj, dict) else obj.get(key)
    return getattr(obj, key, None)


def _path(obj: Any, *keys: Any) -> Any:
    at = obj
    for key in keys:
        if at is None:
            return None
        at = _get(at, key)
    return at


def _usage_of(value: Any) -> Optional[Dict[str, Any]]:
    if value is None:
        return None
    pairs = (("input", ("prompt_tokens", "input_tokens")), ("output", ("completion_tokens", "output_tokens")), ("total", ("total_tokens",)),
             ("cache_read", ("prompt_tokens_details.cached_tokens", "input_tokens_details.cached_tokens")),
             ("reasoning", ("completion_tokens_details.reasoning_tokens", "output_tokens_details.reasoning_tokens")))
    found: Dict[str, Any] = {}
    for label, names in pairs:
        for name in names:
            count = _plain_number(_path(value, *name.split(".")))
            if count is not None and count >= 0:
                found[label] = count
                break
    return found or None


_USAGE_ATTRIBUTES = (("input", "gen_ai.usage.input_tokens"), ("output", "gen_ai.usage.output_tokens"), ("total", "gen_ai.usage.total_tokens"),
                     ("cache_read", "gen_ai.usage.cache_read.input_tokens"), ("reasoning", "gen_ai.usage.reasoning.output_tokens"))


def _usage_attributes(usage: Optional[Dict[str, Any]]) -> JsonObject:
    return {attribute: usage[label] for label, attribute in _USAGE_ATTRIBUTES if usage is not None and label in usage}


_KEY_SHAPED = re.compile(r"[A-Za-z0-9._~+/=:-]{16,}", re.ASCII)
_HEX_PART = re.compile(r"(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])(?:[0-9a-f]{16,}|[0-9A-F]{16,})", re.ASCII)
_CLIENT_PART_SEPARATORS = re.compile(r"[-_.]")
_LABEL_WORDS = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+", re.ASCII)
_CREDENTIAL_ATTRIBUTES = ("api_key", "apiKey", "_api_key", "auth_token", "_auth_token", "token", "_token", "azure_ad_token", "_azure_ad_token",
                          "access_token", "bearer_token", "secret", "password")
_HEADER_HOLDERS = ("default_headers", "defaultHeaders", "_custom_headers", "headers", "_headers")
_VISIBLE_HEADERS = frozenset(("accept", "contenttype", "useragent", "requestid", "xrequestid", "xclientrequestid",
                              "correlationid", "xcorrelationid"))
_NESTED_HOLDERS = ("_client", "client", "_session", "auth", "_auth", "custom_auth", "_custom_auth")


_LABEL_SHORT_WORDS = frozenset(("on", "in", "of", "to", "at", "by", "up", "or", "an", "as", "is", "it", "no", "go", "eu", "us", "uk",
                                "ai", "ml", "db", "io", "ok"))
_CONSONANT_RUN = re.compile(r"[b-df-hj-np-tv-xz]{5,}")


def _generated_client_part(part: str) -> bool:
    """A part of a setting value that is random: 16+ hex digits, or 16+ letters and digits that do not read as words,
    acronyms and numbers (`ReleaseCandidate2025`, `Q3ReleaseTrain2025`, `CustomerIdentityV2` read as a label)."""
    if _HEX_PART.fullmatch(part) is not None:
        return True
    if len(part) < 16 or not part.isascii() or not part.isalnum():
        return False
    if not (re.search(r"[0-9]", part) or (re.search(r"[a-z]", part) and re.search(r"[A-Z]", part))):
        return False
    words = 0
    for match in _LABEL_WORDS.finditer(part):
        word = match[0]
        if word.isdigit():
            if len(word) > 8:
                return True
        elif word.isupper():
            if len(word) > 4:
                return True
        elif len(word) <= 2:
            if word.lower() not in _LABEL_SHORT_WORDS:
                return True
        elif not re.search(r"[aeiouy]", word, re.I) or _CONSONANT_RUN.search(word.lower()):
            return True
        else:
            words += 1
    return words == 0


def _key_shaped(value: str) -> bool:
    """A credential format or a generated value, for a field whose name does not say it holds a credential and that
    can hold a readable label (organization, project, a header): a provider key pattern, a three-part token of random
    parts, a value with a random part, or an opaque encoding with punctuation that labels do not use."""
    if _KEY_SHAPED.fullmatch(value) is None:
        return False
    value = str.__getitem__(value, slice(None))
    if any(pattern.fullmatch(value) for pattern in _SECRET_VALUE_PATTERNS):
        return True
    dotted = value.split(".")
    if len(dotted) == 3 and all(_generated_client_part(part) for part in dotted):
        return True
    parts = _CLIENT_PART_SEPARATORS.split(value)
    if any(_generated_client_part(part) for part in parts) or (len(parts) > 1 and _generated_client_part("".join(parts))):
        return True
    return re.search(r"[~+/=:]", value) is not None and _looks_like_secret_value(value, False)


def _client_secrets(client: Any, stored: bool = False) -> Tuple[Tuple[str, ...], bool]:
    """The credentials the client holds at this call, so the exact values are masked wherever they would be recorded: its key and
    token attributes, every credential-named header (and any other header value that looks generated), the same in the
    http client and the auth object it holds, and ``organization`` and ``project`` only when they are key-shaped. A token
    provider is not called: its result counts when the client already holds it (``azure_ad_token``). The second value
    is False when a setting raised as it was read, so the credentials found may be incomplete. With ``stored``, only
    the values held in instance and dict storage are read: no property, ``__getattr__`` or mapping method runs."""
    found: List[str] = []
    attribute = _stored_attribute if stored else _attribute

    def mapping(holder: Any) -> bool:
        return issubclass(type(holder), dict) if stored else isinstance(holder, Mapping)
    complete = True

    def read_setting(get: Callable[[], Any], default: Any = None) -> Any:
        nonlocal complete
        try:
            return get()
        except BaseException as error:
            _stop_if_asked(error)
            complete = False
            return default

    def take(value: Any) -> None:
        if isinstance(value, str) and value != "":
            plain = str.__getitem__(value, slice(None))
            found.append(plain)
            scheme, _, rest = plain.partition(" ")
            if rest and scheme.lower() in ("bearer", "basic", "token", "digest", "bot"):
                rest = rest.strip()
                found.append(rest)
                if scheme.lower() == "basic":
                    def basic() -> None:
                        decoded = base64.b64decode(rest + "=" * (-len(rest) % 4)).decode("utf-8")
                        found.extend((decoded, *decoded.partition(":")[::2]))  # the pair, the user and the whole password

                    _safe(basic)

    def headers_of(holder: Any) -> None:
        if mapping(holder):
            for name, value in read_setting(lambda: list(dict.items(holder) if stored else holder.items()), []):
                if isinstance(name, str) and isinstance(value, str):
                    normalized = _NAME_SEPARATORS.sub("", name).lower()
                    if _sensitive_name(name) or (normalized not in _VISIBLE_HEADERS and _key_shaped(value)):
                        read_setting(lambda: take(value))

    def read(holder: Any, depth: int) -> None:
        if holder is None or depth > 2 or isinstance(holder, (str, bytes, int, float)):
            return
        if mapping(holder):
            headers_of(holder)
            return
        for key in _CREDENTIAL_ATTRIBUTES:
            read_setting(lambda: take(attribute(holder, key)))
        for key in ("organization", "project", "_organization", "_project"):
            value = read_setting(lambda: attribute(holder, key))
            if isinstance(value, str) and _key_shaped(value):
                take(value)
        for key in _HEADER_HOLDERS:
            read_setting(lambda: headers_of(attribute(holder, key)))
        for key in _NESTED_HOLDERS:
            read_setting(lambda: read(attribute(holder, key), depth + 1))
        if depth > 0:
            # A held object (an auth object): the string fields that are named like credentials or look generated.
            try:
                fields = object.__getattribute__(holder, "__dict__")
            except AttributeError:
                fields = None
            if isinstance(fields, dict):
                for name, value in list(fields.items())[:_MAX_ITEMS]:
                    if isinstance(name, str) and isinstance(value, str) and (_sensitive_name(name) or _key_shaped(value)):
                        take(value)

    read_setting(lambda: read(client, 0))
    return tuple(found), complete


def _stored_attribute(holder: Any, name: str) -> Any:
    """An attribute as the instance stores it, read with no application code: None when it is not in ``__dict__``."""
    try:
        fields = object.__getattribute__(holder, "__dict__")
    except Exception:
        return None
    return dict.get(fields, name) if type(fields) is dict else None


def _attribute(holder: Any, name: str) -> Any:
    """An attribute read the way ``getattr`` reads it, for the client's own state; lazy proxies and failures give None."""
    return getattr(holder, name, None)


class _Generation:
    """One chat completion's span: what it asked, what came back, and how it ended."""

    def __init__(self, sink: Any, name: str, secrets: Sequence[str], metadata: Optional[JsonObject], capture: bool,
                 args: Tuple[Any, ...], kwargs: Dict[str, Any], settled: Optional[Callable[[], Sequence[str]]] = None) -> None:
        self.span = _Open(sink)
        self.name, self.secrets, self.metadata, self.capture = name, secrets, metadata, capture
        # The client's keys as it stores them when the span closes: a key it sets during its own create is masked too.
        self.settled, self.taken = settled, ()
        # The request is read from dict storage only, before the provider is called. Another mapping's methods are the
        # application's own and may change what the provider gets, so its fields are not read: it is recorded by type.
        body: Any = args[0] if args and _safe(lambda: issubclass(type(args[0]), Mapping), False) else kwargs
        dict_body = issubclass(type(body), dict)
        self.fallback: JsonObject = {"omega.span.kind": "llm", "gen_ai.operation.name": "chat"}
        self.text = ""
        self.usage: Optional[Dict[str, Any]] = None
        self.finished = False
        # An explicit keyword stream=True counts in every body form; the keyword names are compared as str, so a
        # name's own equality method is not called. A dict body's own "stream" is read from dict storage.
        self.stream_requested = any(value is True and str.__eq__(key, "stream") is True for key, value in dict.items(kwargs))
        if not self.stream_requested and body is not kwargs and dict_body:
            self.stream_requested = _safe(lambda: dict.get(body, "stream") is True, False)

        def request() -> JsonObject:
            if not dict_body:
                return {"input": _type_marker(type(body))} if self.capture else {}
            result: JsonObject = {}
            model = dict.get(body, "model")
            if isinstance(model, str):
                result["gen_ai.request.model"] = _mask(model, self.secrets)
            if self.capture:
                result["input"] = _snapshot(dict.get(body, "messages"), self.secrets)
            return result

        self.since = _secrets_version
        self.request, self.remaining, self.cuts = _capture_input(request)

    def base(self) -> JsonObject:
        attributes: JsonObject = {**self.fallback, **_mask_late(self.request, self.since, self.taken, self.cuts)}
        if self.metadata is not None:
            attributes["metadata"] = _snapshot(self.metadata, self.secrets)
        return attributes

    def end(self, status: str, extra: Callable[[], JsonObject]) -> None:
        if self.settled is not None:
            held = _safe(self.settled, ())
            self.taken = tuple(secret for secret in held if len(secret) >= 8 and secret not in self.secrets)
            self.secrets = (*self.secrets, *self.taken)
        _close(self.span, self.name, status, _attributes_or(lambda: _terminal_first(self.base, extra), self.fallback, self.remaining))

    def fail(self, error: BaseException) -> None:
        self.end("ERROR", lambda: _failure(error, self.secrets))

    def answered(self, answer: Any, *, follow_stream: bool = True) -> Any:
        """The answer the caller gets: the client's own, or its stream with this span riding along."""
        stream = _stream_kind(answer, self.stream_requested)
        if stream is not None:
            if not follow_stream:
                self.end("OK", dict)
                return answer
            _ensure_drainer()
            base = _TracedStream if stream == "sync" else _TracedAsyncStream
            return _safe(lambda: _stream_stand_in(base, answer, self), answer)

        def extra() -> JsonObject:
            model = _get(answer, "model")
            choice = _path(answer, "choices", 0)
            finish = _path(choice, "finish_reason")
            text = _path(choice, "message", "content") if self.capture else None
            out: JsonObject = {}
            if isinstance(model, str):
                out["gen_ai.response.model"] = _mask(model, self.secrets)
            out.update(_usage_attributes(_usage_of(_path(answer, "usage"))))
            if isinstance(finish, str):
                out["gen_ai.response.finish_reasons"] = [_mask(finish, self.secrets)]
            if self.capture and isinstance(text, str):
                out["output"] = _mask(text, self.secrets)
            return out

        self.end("OK", extra)
        return answer

    def chunk(self, item: Any) -> None:
        self.usage = _safe(lambda: _usage_of(_path(item, "usage"))) or self.usage
        # Keep one character past the scan limit so the whole answer can be masked or withheld before cutting it.
        if self.capture and len(self.text) <= _MAX_SCAN:
            delta = _safe(lambda: _path(item, "choices", 0, "delta", "content"))
            if type(delta) is str:
                self.text += delta[:_MAX_SCAN + 1 - len(self.text)]

    def finish(self, error: Optional[BaseException] = None, abandoned: bool = False) -> None:
        if self.finished:
            return
        self.finished = True
        if error is not None:
            self.fail(error)
        elif abandoned:
            # The caller stopped reading (a break, a close or a cancel): the answer is partial, so the span is not OK.
            # Recorded off this stack: a collected stream finishes inside a finalizer, where the sink may hold its lock.
            _defer(lambda: self.end("ERROR", lambda: {"omega.stream.abandoned": True, "error.type": "stream_abandoned",
                                                      **({"output": _mask(self.text, self.secrets)} if self.capture else {})}))
        else:
            self.end("OK", lambda: {**_usage_attributes(self.usage), **({"output": _mask(self.text, self.secrets)} if self.capture else {})})


def _stream_kind(answer: Any, requested: bool) -> Optional[str]:
    kind = type(answer)
    try:
        if isinstance(answer, (Mapping, str, bytes)):
            return None
        mock = sys.modules.get("unittest.mock")
        if mock is not None and issubclass(kind, mock.NonCallableMock):
            return None  # a mock answers every protocol: it is a test double, not a stream
    except Exception:
        return None  # a value whose class cannot be read is not a stream: it is returned as it is
    if hasattr(kind, "__anext__") or (requested and hasattr(kind, "__aiter__")):
        return "async"
    if hasattr(kind, "__next__") or (requested and hasattr(kind, "__iter__")):
        return "sync"
    return None


# ── spans recorded off a finalizer's stack ────────────────────────────────────────────────────────────────────────
# A finalizer can run inside any allocation, also while a sink holds its own lock, so it records nothing itself: it
# puts the span's recording on this queue (SimpleQueue.put takes no lock a finalizer could already hold) and a
# daemon thread records it. FileTraceSink.flush and the interpreter's exit wait for the queue.

class _DeferredState:
    def __init__(self) -> None:
        self.queue: "queue.SimpleQueue[Any]" = queue.SimpleQueue()
        self.drainer: Optional[threading.Thread] = None
        self.used = False


_deferred = _DeferredState()
_deferred_guard = threading.Lock()


def _defer(record: Callable[[], None]) -> None:
    _deferred.used = True
    try:
        _deferred.queue.put(record)
    except BaseException as error:
        # The span is dropped: it is not recorded on this stack, which may be a finalizer's, and the close goes on.
        _stop_if_asked(error)


def _ensure_drainer() -> None:
    """Starts the thread that records deferred spans. Called from ordinary code, not from a finalizer."""
    drainer = _deferred.drainer
    if drainer is not None and drainer.is_alive():
        return
    # Not waited on: another caller starting it (or this thread, re-entered from a finalizer during the start) has it in hand.
    if not _deferred_guard.acquire(blocking=False):
        return
    try:
        drainer = _deferred.drainer
        if drainer is not None and drainer.is_alive():
            return
        try:
            thread = threading.Thread(target=_drain_deferred, args=(_deferred,), name="omega-trace-deferred", daemon=True)
            thread.start()
        except Exception:
            # The interpreter is exiting, or the thread cannot start (MemoryError): the call goes on, and
            # FileTraceSink.flush or the exit records what is queued.
            return
        _deferred.drainer = thread
    finally:
        _deferred_guard.release()


def _drain_deferred(state: _DeferredState) -> None:
    while True:
        item = state.queue.get()
        if isinstance(item, threading.Event):
            item.set()
            continue
        try:
            item()
        except BaseException:
            pass  # a deferred span that cannot be recorded is dropped


def _wait_deferred(timeout: float) -> bool:
    """Waits up to ``timeout`` seconds for the spans deferred so far to be recorded. True when they are."""
    if not _deferred.used:
        return True
    if threading.current_thread() is _deferred.drainer:
        return True
    _ensure_drainer()
    if _deferred.drainer is None:
        # No thread can start (the interpreter is exiting): record what is queued here.
        while True:
            try:
                item = _deferred.queue.get_nowait()
            except queue.Empty:
                return True
            if not isinstance(item, threading.Event):
                _safe(item)
    marker = threading.Event()
    _deferred.queue.put(marker)
    return marker.wait(max(0.0, timeout))


class _Forward:
    """Forwards what it does not define to ``_target`` and reports the target's class to ``isinstance``."""

    __slots__ = ("_target", "__weakref__")

    def __init__(self, target: Any) -> None:
        object.__setattr__(self, "_target", target)

    @property
    def __class__(self) -> type:  # type: ignore[override]
        return type(object.__getattribute__(self, "_target"))

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_target"), name)

    def __setattr__(self, name: str, value: Any) -> None:
        setattr(object.__getattribute__(self, "_target"), name, value)

    def __delattr__(self, name: str) -> None:
        delattr(object.__getattribute__(self, "_target"), name)

    def __dir__(self) -> List[str]:
        return dir(object.__getattribute__(self, "_target"))

    def __repr__(self) -> str:
        return repr(object.__getattribute__(self, "_target"))


class _StandIn(_Forward):
    """A stand-in for an awaitable or a stream: it also compares, hashes, copies and pickles as its target does. A
    wrapped client's view is not one: it keeps its own identity, equality and hash."""

    __slots__ = ()

    def __eq__(self, other: Any) -> Any:
        if issubclass(type(other), _Forward):
            other = object.__getattribute__(other, "_target")
        return object.__getattribute__(self, "_target") == other

    def __ne__(self, other: Any) -> Any:
        if issubclass(type(other), _Forward):
            other = object.__getattribute__(other, "_target")
        return object.__getattribute__(self, "_target") != other

    def __hash__(self) -> int:
        return hash(object.__getattribute__(self, "_target"))

    def __copy__(self) -> Any:
        return copy.copy(object.__getattribute__(self, "_target"))

    def __deepcopy__(self, memo: Dict[int, Any]) -> Any:
        return copy.deepcopy(object.__getattribute__(self, "_target"), memo)

    def __reduce_ex__(self, protocol: Any) -> Any:
        return object.__getattribute__(self, "_target").__reduce_ex__(protocol)

    def __reduce__(self) -> Any:
        return object.__getattribute__(self, "_target").__reduce__()


_NOT_AWAITED: JsonObject = {"error.type": "not_awaited", "omega.awaitable.not_awaited": True}


class _ResumeScope:
    """Remember the trace scope of suspended work without changing the consumer's context between steps."""

    __slots__ = ("scope",)

    def __init__(self, scope: _Scope) -> None:
        self.scope: Optional[_Scope] = scope

    def call(self, method: Callable[..., Any], *args: Any) -> Any:
        token = _scope.set(self.scope)
        try:
            return method(*args)
        finally:
            self.scope = _scope.get()
            _leave(token)


class _ScopedSteps:
    """Delegate each iterator operation under the scope where the iterator paused."""

    __slots__ = ("_iterator", "_resume")

    def __init__(self, iterator: Iterator[Any], resume: _ResumeScope) -> None:
        self._iterator = iterator
        self._resume = resume

    def __iter__(self) -> "_ScopedSteps":
        return self

    def __next__(self) -> Any:
        return self._resume.call(next, self._iterator)

    def __getattr__(self, name: str) -> Any:
        # `yield from` handles optional send, throw and close methods on the delegate.
        method = self._resume.call(getattr, self._iterator, name)
        return functools.partial(self._resume.call, method)


async def _await_value(value: Any) -> Any:
    return await value


@types.coroutine
def _scoped_await(target: Any, resume: _ResumeScope) -> Any:
    return (yield from _ScopedSteps(_await_value(target).__await__(), resume))


_SCOPED_AWAIT_CODES = {_scoped_await.__code__, _ScopedSteps.__next__.__code__, _ScopedSteps.__getattr__.__code__,
                       _ResumeScope.call.__code__, _await_value.__code__}


def _trim_scoped_steps(error: BaseException) -> None:
    """Link the tracing frame past the step helpers, preserving the error and the application's traceback entries."""
    def trim() -> None:
        outer = BaseException.__traceback__.__get__(error)
        if outer is not None:
            inner = outer.tb_next
            while inner is not None and inner.tb_frame.f_code in _SCOPED_AWAIT_CODES:
                inner = inner.tb_next
            if inner is not outer.tb_next:
                outer.tb_next = inner

    _safe(trim)


class _Awaited(_StandIn):
    """An awaitable a sync call returned, handed back in its place: it reports the awaitable's class to ``isinstance``,
    forwards its attributes, and records the call's span when it settles, whether it is awaited, run as a task or
    entered with ``async with``. One that is dropped without being awaited records an ERROR span marked not awaited."""

    __slots__ = ("_scope", "_settle", "_fail", "_abandon", "_state", "_steps", "_pid", "_closing")

    def __init__(self, target: Any, scope: _Scope, settle: Callable[[Any], Any], fail: Callable[[BaseException], None],
                 abandon: Callable[[], None]) -> None:
        super().__init__(target)
        for key, value in (("_scope", scope), ("_settle", settle), ("_fail", fail), ("_abandon", abandon),
                           ("_state", "new"), ("_steps", None), ("_pid", os.getpid()), ("_closing", False)):
            object.__setattr__(self, key, value)

    def _own(self, key: str) -> Any:
        return object.__getattribute__(self, key)

    def _ended(self) -> bool:
        """True for the first outcome only, so a second await of the same awaitable records no second span."""
        first = self._own("_pid") == os.getpid() and self._own("_state") != "ended"
        object.__setattr__(self, "_state", "ended")
        return first

    def _value(self, value: Any) -> Any:
        if not self._ended():
            return value
        try:
            return self._own("_settle")(value)
        except Exception:
            return value

    def _error(self, error: BaseException) -> None:
        if self._ended():
            try:
                self._own("_fail")(error)
            except Exception:
                pass

    def _run(self) -> Any:
        target = self._own("_target")
        if self._own("_state") == "new":
            object.__setattr__(self, "_state", "started")
        try:
            value = yield from _scoped_await(target, _ResumeScope(self._own("_scope")))
        except GeneratorExit as error:
            if self._own("_closing"):
                self._error(error)
            elif self._ended():
                _defer(functools.partial(self._own("_fail"), GeneratorExit()))
            raise
        except BaseException as error:
            self._error(error)
            raise
        return self._value(value)

    def __await__(self) -> Any:
        return self._run()

    def __getattr__(self, name: str) -> Any:
        if name == "close" and type(self._own("_target")) is types.GeneratorType:
            return self._close_steps
        return super().__getattr__(name)

    def __del__(self) -> None:
        try:
            if object.__getattribute__(self, "_pid") == os.getpid() and object.__getattribute__(self, "_state") == "new":
                object.__setattr__(self, "_state", "ended")
                # Recorded by the deferred-span thread: a finalizer can run while a sink holds its lock on this thread.
                _defer(object.__getattribute__(self, "_abandon"))
        except Exception:
            pass  # a finalizer does not raise


class _CoroutineSteps:
    """For an awaitable that is a coroutine (it has ``send``): a task drives it through send, throw and close, and
    they step it the same way ``await`` does."""

    __slots__ = ()

    def _stepper(self) -> Any:
        steps = object.__getattribute__(self, "_steps")
        if steps is None:
            steps = self._run()  # type: ignore[attr-defined]
            object.__setattr__(self, "_steps", steps)
        return steps

    def send(self, value: Any) -> Any:
        return self._stepper().send(value)

    def throw(self, *args: Any) -> Any:
        if object.__getattribute__(self, "_steps") is None and object.__getattribute__(self, "_state") == "new":
            # Thrown into before its first step, as a task cancelled before it starts does: the call ends with that error.
            first = args[0] if args else None
            error = first if isinstance(first, BaseException) else (args[1] if len(args) > 1 and isinstance(args[1], BaseException)
                                                                     else _safe(lambda: first(), None))
            if isinstance(error, BaseException):
                self._error(error)  # type: ignore[attr-defined]
            return object.__getattribute__(self, "_target").throw(*args)
        return self._stepper().throw(*args)

    def _next_step(self) -> Any:
        return self._stepper().send(None)

    def _close_steps(self) -> Any:
        steps = object.__getattribute__(self, "_steps")
        if steps is not None:
            object.__setattr__(self, "_closing", True)
            try:
                return steps.close()
            finally:
                object.__setattr__(self, "_closing", False)
        if object.__getattribute__(self, "_state") == "new":
            # Closed before its first step: recorded as an awaitable that was not awaited.
            object.__setattr__(self, "_state", "ended")
            _safe(object.__getattribute__(self, "_abandon"))
        close = getattr(object.__getattribute__(self, "_target"), "close", None)
        return close() if callable(close) else None


class _AsyncContext:
    """For an awaitable that is also an async context manager: ``async with`` records the call when it enters."""

    __slots__ = ()
    async def __aenter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        enter = getattr(type(target), "__aenter__", None)
        if enter is None:
            raise TypeError(f"'{type(target).__name__}' object does not support the asynchronous context manager protocol")
        if object.__getattribute__(self, "_state") == "new":
            object.__setattr__(self, "_state", "started")
        token = _scope.set(object.__getattribute__(self, "_scope"))
        try:
            value = await enter(target)
        except BaseException as error:
            _leave(token)
            self._error(error)
            raise
        _leave(token)
        return self._value(value)

    async def __aexit__(self, *exc: Any) -> Any:
        target = object.__getattribute__(self, "_target")
        leave = getattr(type(target), "__aexit__", None)
        return await leave(target, *exc) if leave is not None else None


_PROTOCOL_METHODS = ("__aiter__", "__anext__", "__iter__", "__len__", "__getitem__", "__setitem__", "__delitem__", "__contains__",
                     "__call__", "__bool__", "__enter__", "__exit__", "__reversed__")
_stand_in_classes: "weakref.WeakKeyDictionary[type, type]" = weakref.WeakKeyDictionary()


def _protocol_forwarder(method: str) -> Callable[..., Any]:
    def forward(self: Any, *args: Any, **kwargs: Any) -> Any:
        target = object.__getattribute__(self, "_target")
        return getattr(type(target), method)(target, *args, **kwargs)
    forward.__name__ = method
    return forward


def _stand_in_class(kind: type) -> type:
    """The stand-in class for an awaitable of class ``kind``: it has the special methods ``kind`` has (Python reads
    them from the class, so forwarding attributes does not reach them) and no others, so it answers protocol checks
    as the awaitable does."""
    try:
        known = _stand_in_classes.get(kind)
    except TypeError:
        known = None
    if known is not None:
        return known
    bases: List[type] = [_Awaited]
    namespace: Dict[str, Any] = {"__slots__": ()}
    if callable(getattr(kind, "__aenter__", None)):
        bases.append(_AsyncContext)
    for method in _PROTOCOL_METHODS:
        if callable(getattr(kind, method, None)):
            namespace[method] = _protocol_forwarder(method)
    if callable(getattr(kind, "send", None)) and callable(getattr(kind, "throw", None)):
        bases.append(_CoroutineSteps)
        if callable(getattr(kind, "__next__", None)):
            namespace["__next__"] = _CoroutineSteps._next_step
        if kind is types.GeneratorType:
            namespace["__iter__"] = lambda self: self
        elif callable(getattr(kind, "close", None)):
            namespace["close"] = _CoroutineSteps._close_steps
    made = type("_Awaited", tuple(bases), namespace)
    try:
        _stand_in_classes[kind] = made
    except TypeError:
        pass
    return made


def _stand_in(target: Any, scope: _Scope, settle: Callable[[Any], Any], fail: Callable[[BaseException], None], abandon: Callable[[], None]) -> Any:
    """Hand back a traced stand-in, or the original awaitable if the stand-in cannot be built."""
    _ensure_drainer()
    return _safe(lambda: _stand_in_class(type(target))(target, scope, settle, fail, abandon), target)



class _TracedStream(_StandIn):
    """A provider's sync stream whose chunks pass through unchanged and whose span closes when the stream ends."""

    __slots__ = ("_generation", "_cursor", "_active")

    def __init__(self, stream: Any, generation: _Generation) -> None:
        super().__init__(stream)
        object.__setattr__(self, "_generation", generation)
        object.__setattr__(self, "_cursor", None)
        object.__setattr__(self, "_active", weakref.WeakSet())

    def _iterate(self, source: Any) -> Iterator[Any]:
        generation = object.__getattribute__(self, "_generation")
        try:
            while True:
                try:
                    item = next(source)
                except StopIteration:
                    break
                generation.chunk(item)
                yield item
            generation.finish()
        except GeneratorExit:
            raise  # one read ended: the stream is abandoned when it is closed or released, not when a reader of it ends
        except BaseException as error:
            generation.finish(error)
            raise

    def __del__(self) -> None:
        _safe(lambda: object.__getattribute__(self, "_generation").finish(abandoned=True))

    def __iter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        source = iter(target)
        if source is target:
            # The provider's stream is its own iterator: so is this one, sharing one read with next().
            self._own_cursor(source)
            return self
        iterator = self._iterate(source)
        object.__getattribute__(self, "_active").add(iterator)
        return iterator

    def _own_cursor(self, source: Any) -> Any:
        cursor = object.__getattribute__(self, "_cursor")
        if cursor is None:
            cursor = self._iterate(source)
            object.__setattr__(self, "_cursor", cursor)
            object.__getattribute__(self, "_active").add(cursor)
        return cursor

    def __next__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        if not callable(getattr(type(target), "__next__", None)):
            raise TypeError(f"'{type(target).__name__}' object is not an iterator")
        return next(self._own_cursor(target))

    def _stop_reading(self) -> None:
        for iterator in list(object.__getattribute__(self, "_active")):
            try:
                iterator.close()  # type: ignore[attr-defined]
            except ValueError:
                pass  # another thread is reading it: the provider's own close ends that read

    def close(self) -> Any:
        self._stop_reading()
        object.__getattribute__(self, "_generation").finish(abandoned=True)
        return object.__getattribute__(self, "_target").close()

    def __enter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        enter = getattr(type(target), "__enter__", None)
        if enter is None or getattr(type(target), "__exit__", None) is None:
            raise TypeError(f"'{type(target).__name__}' object does not support the context manager protocol")
        entered = enter(target)
        return self if entered is target else entered

    def __exit__(self, *exc: Any) -> Any:
        self._stop_reading()
        object.__getattribute__(self, "_generation").finish(abandoned=True)
        target = object.__getattribute__(self, "_target")
        return type(target).__exit__(target, *exc)


class _TracedAsyncStream(_StandIn):
    """A provider's async stream whose chunks pass through unchanged and whose span closes when the stream ends."""

    __slots__ = ("_generation", "_cursor", "_active")

    def __init__(self, stream: Any, generation: _Generation) -> None:
        super().__init__(stream)
        object.__setattr__(self, "_generation", generation)
        object.__setattr__(self, "_cursor", None)
        object.__setattr__(self, "_active", [])

    async def _iterate(self, source: Any) -> Any:
        generation = object.__getattribute__(self, "_generation")
        try:
            while True:
                try:
                    item = await anext(source)
                except StopAsyncIteration:
                    break
                generation.chunk(item)
                yield item
            generation.finish()
        except (GeneratorExit, asyncio.CancelledError):
            raise  # one read ended: the stream is abandoned when it is closed or released, not when a reader of it ends
        except BaseException as error:
            generation.finish(error)
            raise

    def __del__(self) -> None:
        _safe(lambda: object.__getattribute__(self, "_generation").finish(abandoned=True))

    def _hold(self, iterator: Any) -> Any:
        # Held while it is open, so a read the caller leaves with `break` is closed by `close()` or `async with`, not by the event loop's cleanup.
        active = object.__getattribute__(self, "_active")
        active[:] = [item for item in active if item.ag_frame is not None]
        active.append(iterator)
        return iterator

    def __aiter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        source = aiter(target)
        if source is target:
            # The provider's stream is its own async iterator: so is this one, sharing one read with __anext__.
            self._own_cursor(source)
            return self
        return self._hold(self._iterate(source))

    def _own_cursor(self, source: Any) -> Any:
        cursor = object.__getattribute__(self, "_cursor")
        if cursor is None:
            cursor = self._hold(self._iterate(source))
            object.__setattr__(self, "_cursor", cursor)
        return cursor

    async def __anext__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        if not callable(getattr(type(target), "__anext__", None)):
            raise TypeError(f"'{type(target).__name__}' object is not an async iterator")
        return await self._own_cursor(target).__anext__()

    async def _stop_reading(self) -> None:
        for iterator in list(object.__getattribute__(self, "_active")):
            try:
                await iterator.aclose()
            except RuntimeError:
                pass  # another task is reading it: the provider's own close ends that read

    async def close(self) -> Any:
        await self._stop_reading()
        object.__getattribute__(self, "_generation").finish(abandoned=True)
        result = object.__getattribute__(self, "_target").close()
        return await result if inspect.isawaitable(result) else result

    async def aclose(self) -> Any:
        await self._stop_reading()
        object.__getattribute__(self, "_generation").finish(abandoned=True)
        target = object.__getattribute__(self, "_target")
        closer = getattr(target, "aclose", None) or getattr(target, "close")
        result = closer()
        return await result if inspect.isawaitable(result) else result

    async def __aenter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        enter = getattr(type(target), "__aenter__", None)
        if enter is None or getattr(type(target), "__aexit__", None) is None:
            raise TypeError(f"'{type(target).__name__}' object does not support the asynchronous context manager protocol")
        entered = await enter(target)
        return self if entered is target else entered

    async def __aexit__(self, *exc: Any) -> Any:
        await self._stop_reading()
        object.__getattribute__(self, "_generation").finish(abandoned=True)
        target = object.__getattribute__(self, "_target")
        return await type(target).__aexit__(target, *exc)


_STREAM_OPERATORS = {"__len__": len, "__bool__": bool, "__getitem__": operator.getitem,
                     "__contains__": operator.contains, "__reversed__": reversed,
                     "__call__": lambda target, /, *args, **kwargs: target(*args, **kwargs)}


def _stream_operator(name: str) -> Callable[..., Any]:
    operation = _STREAM_OPERATORS[name]

    def forward(self: Any, /, *args: Any, **kwargs: Any) -> Any:
        return operation(object.__getattribute__(self, "_target"), *args, **kwargs)

    return forward


@functools.lru_cache(maxsize=128)
def _stream_class(base: type, enabled: Tuple[str, ...], disabled: Tuple[str, ...]) -> type:
    if not enabled and not disabled:
        return base
    namespace: Dict[str, Any] = {name: _stream_operator(name) for name in enabled}
    namespace.update(dict.fromkeys(disabled))
    namespace["__slots__"] = ()
    return type(base.__name__, (base,), namespace)


def _stream_stand_in(base: type, target: Any, generation: _Generation) -> Any:
    mro = _TYPE_MRO.__get__(type(target))
    enabled, disabled = [], []
    for name in _STREAM_OPERATORS:
        member = _static_member(mro, name)
        if member is None:
            disabled.append(name)
        elif member is not _MISSING:
            enabled.append(name)
    return _stream_class(base, tuple(enabled), tuple(disabled))(target, generation)


class _View(_Forward):
    """The client, or one of its parts, with some attributes answered by ``step`` and the rest forwarded."""

    __slots__ = ("_step",)

    def __init__(self, target: Any, step: Callable[[str, Any], Any]) -> None:
        super().__init__(target)
        object.__setattr__(self, "_step", step)

    def __getattr__(self, name: str) -> Any:
        target = object.__getattribute__(self, "_target")
        value = getattr(target, name)
        replaced = object.__getattribute__(self, "_step")(name, value)
        return value if replaced is None else replaced

    # `with client:` and `async with client:` work as they do on the client itself, and give back this view.
    def __enter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        entered = type(target).__enter__(target)
        return self if entered is target else entered

    def __exit__(self, *exc: Any) -> Any:
        target = object.__getattribute__(self, "_target")
        return type(target).__exit__(target, *exc)

    async def __aenter__(self) -> Any:
        target = object.__getattribute__(self, "_target")
        entered = await type(target).__aenter__(target)
        return self if entered is target else entered

    async def __aexit__(self, *exc: Any) -> Any:
        target = object.__getattribute__(self, "_target")
        return await type(target).__aexit__(target, *exc)


def _observe_future(future: Any, generation: "_Generation") -> Any:
    """A future the client returned, handed back as it is, with its outcome recorded from a callback."""
    def settled(done: Any) -> None:
        try:
            if done.cancelled():
                generation.fail(asyncio.CancelledError())
            elif _future_error(done) is not None:
                generation.fail(_future_error(done))
            else:
                generation.answered(done.result(), follow_stream=False)
        except Exception:
            pass
    _safe(lambda: future.add_done_callback(settled))
    return future


def _wrapped_again(client: Any, name: str, metadata: Optional[JsonObject], capture_content: bool) -> Any:
    return wrap_openai(client, name=name, metadata=metadata, capture_content=capture_content)


class _ClientView(_View):
    """The view ``wrap_openai`` returns for the client itself. A copy, a deep copy or an unpickled one is the copy of the
    client, wrapped with the same options."""

    __slots__ = ("_options",)

    def _again(self, client: Any) -> Any:
        return _wrapped_again(client, *object.__getattribute__(self, "_options"))

    def __copy__(self) -> Any:
        return self._again(copy.copy(object.__getattribute__(self, "_target")))

    def __deepcopy__(self, memo: Dict[int, Any]) -> Any:
        return self._again(copy.deepcopy(object.__getattribute__(self, "_target"), memo))

    def __reduce_ex__(self, protocol: Any) -> Any:
        return (_wrapped_again, (object.__getattribute__(self, "_target"), *object.__getattribute__(self, "_options")))

    def __reduce__(self) -> Any:
        return self.__reduce_ex__(2)


def wrap_openai(client: Any, *, name: str = "openai.chat.completions.create", metadata: Optional[JsonObject] = None,
                capture_content: bool = True) -> Any:
    """Wraps an OpenAI-compatible client (any object with ``chat.completions.create``; no ``openai`` package is needed)
    so each chat completion records one ``llm`` span with the model, token usage, the request messages and the answer
    text, and an ERROR span with the error's type and status when the call fails. It returns a view of the client:
    the client's own answer comes back as it is, and a streamed answer passes through chunk for chunk with its span
    closing when the stream ends. A stream the caller stops reading is recorded as an ERROR span marked
    ``omega.stream.abandoned``, and a stream that is not read records no span. The client's key and headers are not
    read into a span; a call whose client settings raise as they are read runs with no span, as its credentials
    cannot be masked. Works with sync and async clients, and with ``stream=True``. A client made by ``with_options`` or
    ``copy`` is traced too; ``with_raw_response`` and ``with_streaming_response`` calls are not traced and return the
    client's own objects as they are."""
    if not isinstance(name, str):
        raise TypeError("wrap_openai's name is the span's name, a str.")
    if type(client) is _ClientView:
        client = object.__getattribute__(client, "_target")  # a client wrapped again is traced once, with these options
    completions = _safe(lambda: client.chat.completions)
    created = _safe(lambda: completions.create)
    if not callable(created):
        raise TypeError("wrap_openai needs a client with chat.completions.create.")
    # Reading or keeping the client's keys can fail as a whole (an internal error): wrapping still returns the view, and
    # its calls run with no span while the keys cannot be read and kept. "secrets" holds the keys last kept.
    initial = _safe(lambda: _client_secrets(client))
    held: Dict[str, Any] = {"secrets": None, "wrapped": None}

    def current_secrets() -> Optional[Sequence[str]]:
        """The client's credentials as they are at this call: a key set on the client after it was wrapped is included.
        None when a setting raised as it was read: the call then runs with no span."""
        current, complete = _client_secrets(client)
        if current != held["secrets"]:
            _remember_client_secrets((client, held["wrapped"]), current)
            held["secrets"] = current
        return current if complete else None

    def settled_secrets() -> Sequence[str]:
        """The keys the client stores when a call's span closes. One it took during the call joins the known keys, so
        the spans still open mask it too."""
        stored, _ = _client_secrets(client, stored=True)
        if any(secret not in (held["secrets"] or ()) for secret in stored):
            _remember_client_secrets((client, held["wrapped"]), stored)
        return stored

    # The latest view of each part, so `client.chat is client.chat` holds and a part the client makes afresh on each
    # read is not kept: the cache holds one entry per part.
    views: Dict[str, Tuple[Any, Any]] = {}

    def trace_create(shown: Any) -> Callable[..., Any]:
        # `create` is read once, as `client.chat.completions.create` is read: the callable that read gives is the one
        # called, so a create patched after wrapping is the one a later read finds, as it is without tracing.
        call = shown

        def create(*args: Any, **kwargs: Any) -> Any:
            sink = _active_sink()
            current = _safe(current_secrets) if sink is not None else None
            if current is None:
                return call(*args, **kwargs)
            generation = _Generation(sink, name, current, metadata, capture_content, args, kwargs, settled_secrets)
            token = _scope.set(generation.span.scope)
            try:
                result = call(*args, **kwargs)
            except BaseException as error:
                _leave(token)
                generation.fail(error)
                raise
            _leave(token)
            if _awaitable_kind(result) == "awaitable":
                return _stand_in(result, generation.span.scope, generation.answered, generation.fail,
                                lambda: generation.end("ERROR", lambda: dict(_NOT_AWAITED)))
            if _awaitable_kind(result) == "future":
                return _observe_future(result, generation)
            return generation.answered(result)

        async def create_async(*args: Any, **kwargs: Any) -> Any:
            sink = _active_sink()
            current = _safe(current_secrets) if sink is not None else None
            if current is None:
                result = call(*args, **kwargs)
                return (await result) if _awaitable_kind(result) is not None else result
            generation = _Generation(sink, name, current, metadata, capture_content, args, kwargs, settled_secrets)
            token = _scope.set(generation.span.scope)
            try:
                result = call(*args, **kwargs)
                answer = (await result) if _awaitable_kind(result) is not None else result
            except BaseException as error:
                _leave(token)
                generation.fail(error)
                raise
            _leave(token)
            return generation.answered(answer)

        # The traced create keeps the client's own name, signature and kind, so `inspect` reads it as the client's create.
        chosen = create_async if _safe(lambda: inspect.iscoroutinefunction(shown), False) else create
        _safe(lambda: functools.update_wrapper(chosen, shown))
        return chosen

    def view(target: Any, step: Callable[[str, Any], Any], kind: type = None) -> Any:
        part = step.__name__
        known = views.get(part)
        if known is not None and known[0] is target:
            return known[1]
        made = (kind or _View)(target, step)
        views[part] = (target, made)
        return made

    def completions_step(key: str, value: Any) -> Any:
        # A create replaced by a value that is not callable is returned as it is.
        return trace_create(value) if key == "create" and callable(value) else None

    def chat_step(key: str, value: Any) -> Any:
        return view(value, completions_step) if key == "completions" and value is not None else None

    def client_step(key: str, value: Any) -> Any:
        if key in ("with_options", "copy") and callable(value):
            return derived(value)
        return view(value, chat_step) if key == "chat" and value is not None else None

    def derived(make: Callable[..., Any]) -> Callable[..., Any]:
        """``with_options`` and ``copy``: the client they make is traced as this one is."""
        def made(*args: Any, **kwargs: Any) -> Any:
            client_made = make(*args, **kwargs)
            try:
                return wrap_openai(client_made, name=name, metadata=metadata, capture_content=capture_content)
            except TypeError:
                return client_made
        _safe(lambda: functools.update_wrapper(made, make))
        return made

    wrapped = view(client, client_step, _ClientView)
    object.__setattr__(wrapped, "_options", (name, metadata, capture_content))
    held["wrapped"] = wrapped

    def keep_initial() -> None:
        _remember_client_secrets((client, wrapped), initial[0])
        held["secrets"] = initial[0]

    if initial is not None:
        _safe(keep_initial)
    return wrapped


# ── FileTraceSink ─────────────────────────────────────────────────────────────────────────────────────────────────

_ARRAY_CLOSE = b"\n]\n"
_STALE_SECONDS = 30.0
_path_locks: Dict[str, threading.Lock] = {}
_path_locks_guard = threading.Lock()


def _in_process_lock(path: str) -> threading.Lock:
    with _path_locks_guard:
        return _path_locks.setdefault(path, threading.Lock())


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except (OverflowError, ValueError):
        return False
    except OSError as error:
        return error.errno != errno.ESRCH


def _read_owner(lock_path: str) -> Optional[Tuple[int, Optional[str], Optional[float]]]:
    """The lock's owner record as (pid, token, created at in seconds), or None when there is none."""
    try:
        with open(os.path.join(lock_path, "owner.json"), encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("pid"), int) or isinstance(raw.get("pid"), bool):
        return None
    token = raw.get("token") if isinstance(raw.get("token"), str) else None
    created = None
    if isinstance(raw.get("createdAt"), str):
        try:
            created = calendar.timegm(time.strptime(raw["createdAt"][:19], "%Y-%m-%dT%H:%M:%S")) + _frac(raw["createdAt"])
        except ValueError:
            created = None
    return raw["pid"], token, created


def _frac(stamp: str) -> float:
    match = re.match(r"^[^.]*\.(\d+)", stamp)
    return float("0." + match.group(1)) if match else 0.0


def _remove(path: str) -> None:
    shutil.rmtree(path, ignore_errors=True)


def _take_lock(lock_path: str, store_path: str, token: str) -> bool:
    """Builds the lock under a staging name with its owner record, then renames it into place. False when another holder has it."""
    staging = f"{lock_path}.{os.getpid()}.{token}.stage"
    os.mkdir(staging)
    try:
        with open(os.path.join(staging, "owner.json"), "w", encoding="utf-8") as handle:
            json.dump({"pid": os.getpid(), "token": token, "createdAt": _iso(_now_ms()), "storePath": store_path}, handle)
        if os.path.exists(lock_path):
            _remove(staging)
            return False
        os.rename(staging, lock_path)
        return True
    except OSError as error:
        _remove(staging)
        if error.errno in (errno.ENOTEMPTY, errno.EEXIST) or (isinstance(error, PermissionError) and os.path.exists(lock_path)):
            return False
        raise
    except BaseException:
        _remove(staging)
        raise


def _release_lock(lock_path: str, token: str) -> None:
    tombstone = f"{lock_path}.{token}.dead"
    try:
        os.rename(lock_path, tombstone)
    except FileNotFoundError:
        return
    owner = _read_owner(tombstone)
    if owner is not None and owner[1] == token:
        _remove(tombstone)
        return
    try:
        os.rename(tombstone, lock_path)  # not this holder's lock: another process took it after this one was judged stale
    except OSError:
        _remove(tombstone)


def _clear_orphans(lock_path: str) -> None:
    directory, prefix = os.path.dirname(lock_path), os.path.basename(lock_path) + "."
    try:
        names = os.listdir(directory)
    except OSError:
        return
    for entry in names:
        if not entry.startswith(prefix) or not (entry.endswith(".stage") or entry.endswith(".dead")):
            continue
        full = os.path.join(directory, entry)
        try:
            old = time.time() - os.stat(full).st_mtime >= _STALE_SECONDS
            pid_text = entry[len(prefix):].split(".")[0]
            if old or (entry.endswith(".stage") and pid_text.isdigit() and not _pid_alive(int(pid_text))):
                _remove(full)
        except OSError:
            pass


def _clear_stale_lock(lock_path: str) -> bool:
    """Removes a lock whose process is gone or that is 30 seconds old. True when the lock is gone or was removed."""
    _clear_orphans(lock_path)
    owner = _read_owner(lock_path)
    pid, token, created = owner if owner is not None else (None, None, None)
    stale = pid is not None and not _pid_alive(pid)
    if not stale:
        try:
            started = created if created is not None else os.stat(lock_path).st_mtime
        except FileNotFoundError:
            return True
        stale = time.time() - started >= _STALE_SECONDS
    if not stale:
        return False
    tombstone = f"{lock_path}.{uuid.uuid4()}.dead"
    try:
        os.rename(lock_path, tombstone)
    except FileNotFoundError:
        return True
    taken = _read_owner(tombstone)
    taken_pid, taken_token = (taken[0], taken[1]) if taken is not None else (None, None)
    if (taken_pid, taken_token) == (pid, token):
        _remove(tombstone)
        return True
    try:
        os.rename(tombstone, lock_path)
    except OSError:
        _remove(tombstone)
    return False


def _try_directory_lock(store_path: str) -> Optional[str]:
    """Takes the ``<file>.lock`` directory every Omega ``FileTraceSink``, in any language, takes before it writes the
    file, without waiting: the holder's token, or None while another live holder has it. A stale lock is cleared first."""
    lock_path = store_path + ".lock"
    token = str(uuid.uuid4())
    os.makedirs(os.path.dirname(store_path), exist_ok=True)
    if _take_lock(lock_path, store_path, token):
        return token
    if _clear_stale_lock(lock_path) and _take_lock(lock_path, store_path, token):
        return token
    return None


_deferring_sinks: "weakref.WeakSet[FileTraceSink]" = weakref.WeakSet()


class _HeldPaths(threading.local):
    def __init__(self) -> None:
        self.paths: "set[str]" = set()


# The files whose in-process lock this thread holds: a record re-entered on the same thread (a finalizer that runs
# while the sink writes) queues its event instead of waiting on a lock this thread holds.
_held_paths = _HeldPaths()


@contextmanager
def _holding(path: str) -> Iterator[None]:
    with _in_process_lock(path):
        _held_paths.paths.add(path)
        try:
            yield
        finally:
            _held_paths.paths.discard(path)


def _flush_at_exit() -> None:
    """Writes what is queued, waiting at most the longest ``lock_timeout`` of the sinks in all. Events still queued after
    that are dropped, and the count is reported once on stderr."""
    sinks = list(_deferring_sinks)
    _wait_deferred(1.0)
    deadline = time.monotonic() + max((sink._lock_timeout for sink in sinks), default=0.0)
    dropped = 0
    for sink in sinks:
        try:
            sink.flush(max(0.0, deadline - time.monotonic()))
        except Exception:
            pass
        with sink._queued:
            dropped += len(sink._queue)
    if dropped:
        try:
            sys.stderr.write(f"omega_client: {dropped} trace event{'' if dropped == 1 else 's'} not written: a file lock was held past lock_timeout.\n")
        except Exception:
            pass


atexit.register(_flush_at_exit)


def _reset_after_fork() -> None:
    """A forked child starts with fresh locks and no queue: the parent writes its own queued events, and a lock a
    parent thread held at the fork is not held in the child."""
    global _path_locks_guard, _deferred, _deferred_guard
    _path_locks_guard = threading.Lock()
    _path_locks.clear()
    _deferred = _DeferredState()
    _deferred_guard = threading.Lock()
    _held_paths.paths = set()
    for sink in list(_deferring_sinks):
        sink._queue.clear()
        sink._queued = threading.Condition()
        sink._writer = None
        sink._starting = False
        sink._busy = False


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_after_fork)


def _is_trace_event(value: Any) -> bool:
    return (isinstance(value, dict) and all(isinstance(value.get(key), str) for key in ("id", "traceId", "runId", "kind", "timestamp"))
            and isinstance(value.get("data"), dict))


def _recover_cut_short(text: str) -> Optional[List[Any]]:
    """The events of every complete line of a file in this layout cut short by a crash during an append."""
    lines = text.split("\n")
    if lines[0].strip() != "[":
        return None
    body = [line.strip() for line in lines[1:] if line.strip() not in ("", "]")]
    events: List[Any] = []
    for index, line in enumerate(body):
        try:
            events.append(json.loads(re.sub(r"[\s,\]]+$", "", line)))
        except ValueError:
            if index != len(body) - 1:
                return None
    return events


def _finite(value: Any) -> Any:
    """`value` with a NaN or an infinity as null, which is what JavaScript's JSON.stringify writes for one."""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: _finite(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_finite(item) for item in value]
    return value


def _dump(event: Any) -> str:
    """The event as one line of compact JSON. A lone surrogate is written as an escape, as JSON.stringify writes it."""
    try:
        text = json.dumps(event, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    except ValueError:
        text = json.dumps(_finite(event), ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        text = json.dumps(_finite(event), ensure_ascii=True, separators=(",", ":"), allow_nan=False)
    return text


class FileTraceSink:
    """Appends each event to one JSON file that holds an array of events, one event per line: the file the TypeScript
    ``FileTraceSink`` writes, so ``omega trace`` and the Omega readers take it, and a TypeScript sink and this one can
    write the same file. The file and its folders are created on the first write. Writers take the file's
    ``<file>.lock`` directory, so threads and processes do not write at the same moment, and write only the new event
    over the closing ``]``.

    ``record`` does not wait for another process's lock. When the lock is free it writes the event before it returns,
    and a file that is not valid JSON, or not an array, makes it raise ``ValueError`` and is left as it is. When another
    process holds the lock, ``record`` queues the event and returns at once, and a background thread writes the queued
    events in order once the lock frees; ``flush`` waits for them. At exit the queued events are written, waiting at
    most ``lock_timeout`` seconds; a queued event that cannot be written is dropped. A final line a crash cut short is
    dropped."""

    def __init__(self, path: "str | os.PathLike[str]", *, lock_timeout: float = 5.0) -> None:
        self.path = os.path.abspath(os.fspath(path))
        self._lock_timeout = lock_timeout
        self._written: Optional[int] = None  # the file's size after this sink's last write
        self._queue: "collections.deque[Tuple[TraceEvent, bytes]]" = collections.deque()
        self._queued = threading.Condition()
        self._writer: Optional[threading.Thread] = None
        self._starting = False
        self._busy = False  # the background writer holds the file's lock

    def record(self, event: TraceEvent) -> None:
        line = _dump(event).encode("utf-8")
        if self.path in _held_paths.paths:
            # Re-entered on a thread that holds this file's lock: queued for the background writer.
            with self._queued:
                self._queue.append((event, line))
                try:
                    self._start_writer()
                except RuntimeError:
                    self._queue.pop()
            return
        with _holding(self.path):
            with self._queued:
                behind = bool(self._queue)
            if not behind:
                token = _try_directory_lock(self.path)
                if token is not None:
                    try:
                        self._write(event, line)
                    finally:
                        _release_lock(self.path + ".lock", token)
                    return
            # Another process holds the lock, or earlier events wait for it: queue this one behind them.
            with self._queued:
                self._queue.append((event, line))
                try:
                    self._start_writer()
                except RuntimeError:
                    self._queue.pop()  # no thread can start (the interpreter is exiting): the event is dropped, quietly

    def flush(self, timeout: Optional[float] = None) -> bool:
        """Waits up to ``timeout`` seconds (``lock_timeout`` by default) for the queued events to be written and the
        file's lock to be let go, after the spans of awaitables dropped without being awaited are recorded. True when
        none is left queued."""
        deadline = time.monotonic() + (self._lock_timeout if timeout is None else timeout)
        _wait_deferred(max(0.0, deadline - time.monotonic()))
        with self._queued:
            while self._queue or self._busy:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._queued.wait(min(remaining, 0.1))
            return True

    def _start_writer(self) -> None:
        _deferring_sinks.add(self)
        if self._starting or (self._writer is not None and self._writer.is_alive()):
            return
        self._starting = True  # a record re-entered while the thread starts leaves its event for this writer
        try:
            writer = threading.Thread(target=self._drain, name="omega-trace-file-writer", daemon=True)
            writer.start()
            self._writer = writer
        finally:
            self._starting = False

    def _drain(self) -> None:
        """Writes the queued events in order, each time the lock is free, and ends when none is left. It holds the
        locks for at most 64 events at a time, so a ``record`` from the program waits for one short batch at most."""
        attempt = 0
        while True:
            with self._queued:
                if not self._queue:
                    self._writer = None
                    self._queued.notify_all()
                    return
            wrote = False
            try:
                with _holding(self.path):
                    token = _try_directory_lock(self.path)
                    if token is not None:
                        with self._queued:
                            self._busy = True
                        try:
                            for _ in range(64):
                                with self._queued:
                                    if not self._queue:
                                        break
                                    event, line = self._queue[0]
                                try:
                                    self._write(event, line)
                                except Exception:
                                    pass  # an event that cannot be written is dropped; the next one is tried
                                with self._queued:
                                    self._queue.popleft()
                        finally:
                            try:
                                _release_lock(self.path + ".lock", token)
                            finally:
                                with self._queued:
                                    self._busy = False
                                    self._queued.notify_all()
                        wrote = True
            except Exception:
                # The lock cannot be taken at all (the folder cannot be written): the event cannot be written, so it is dropped.
                with self._queued:
                    if self._queue:
                        self._queue.popleft()
                    self._queued.notify_all()
                continue
            if wrote:
                attempt = 0
                time.sleep(0)  # let a waiting record() take the locks between batches
                continue
            time.sleep(min(0.01 + attempt * 0.01, 0.1))
            attempt += 1

    def list(self, trace_id: Optional[str] = None) -> List[TraceEvent]:
        """The events in the file, oldest first, or the events of one trace when ``trace_id`` is given. A file that
        does not exist holds none. It reads the file without taking its lock, as the TypeScript sink's ``list`` does."""
        with _holding(self.path):
            try:
                events = self._load()
            except FileNotFoundError:
                return []
        return [event for event in events if not trace_id or event["traceId"] == trace_id]

    def _write(self, event: TraceEvent, line: bytes) -> None:
        try:
            size = os.path.getsize(self.path)
        except FileNotFoundError:
            size = 0
        # Append in place only over what this sink wrote: under the lock no other sink is writing, and a write by any
        # other sink since then changed the file's size. Otherwise read the file whole, check it and rewrite it.
        if size > 0 and size == self._written:
            with open(self.path, "r+b") as handle:
                handle.seek(size - len(_ARRAY_CLOSE))
                handle.write(b",\n" + line + _ARRAY_CLOSE)
            self._written = size + len(line) + 2
            return
        events = self._load() if size > 0 else []
        events.append(event)
        content = ("[\n" + ",\n".join(_dump(item) for item in events) + "\n]\n").encode("utf-8")
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        temporary = f"{self.path}.{os.getpid()}.tmp"
        try:
            with open(temporary, "wb") as handle:
                handle.write(content)
            os.replace(temporary, self.path)
        except BaseException:
            try:
                os.remove(temporary)
            except OSError:
                pass
            raise
        self._written = len(content)

    def _load(self) -> List[Any]:
        with open(self.path, encoding="utf-8") as handle:
            text = handle.read()
        if text.strip() == "":
            return []
        try:
            raw = json.loads(text)
        except ValueError:
            raw = _recover_cut_short(text)
            if raw is None:
                raise ValueError(f"{self.path} is not a JSON array of trace events.") from None
        if not isinstance(raw, list):
            raise ValueError(f"{self.path} is not a JSON array of trace events.")
        return [item for item in raw if _is_trace_event(item)]

"""The text of an exception, for an answer or a log line: used by bootstrap.py and by the adapters.

An exception often repeats what it refuses. The text keeps the exception's class, the name of the field and what was
expected; the values the caller sent, the values in this process's environment and key-shaped text are [REDACTED].
"""
import json
import os
import re
from urllib.parse import quote, quote_plus

HIDDEN = "[REDACTED]"
_ENV_CRED_NAME_RE = re.compile(r"(?:KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|CREDENTIAL)", re.IGNORECASE)
_REDACTED_PATTERNS = (
    (re.compile(r"\b(?:sk-(?:ant-|proj-|or-|agentcc-)?[A-Za-z0-9._-]{8,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b"), HIDDEN),
    (re.compile(r"(?i)(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 " + HIDDEN),
    (re.compile(r"(?i)\b(api[_-]?key|token|secret|password|passwd|authorization)\s*([=:])\s*([^\s,'\"&;}{]{4,})"), r"\1\2" + HIDDEN),
)
# How much of a text is searched and kept. An answer shows at most 500 characters; only a thread's stored error keeps more.
_TEXT_MAX = 5_000
_MORE_TEXT, _MORE_TIMES = 500, 8  # Kept after a long value that uses that limit up: the reason often stands behind it.
_CUT_EDGE = 40  # Dropped before a cut, after the masking, so that no key-shaped text ends there too short to be known as one.
_URL_VALUE_MAX = 4_096
_INPUT_VALUE, _INPUT_TYPE = "input_value=", ", input_type="
# pydantic's own messages that are made from the schema alone (the limit, the pattern, the allowed values). Any other
# type is named without its message, because that message can repeat the value; a new type is therefore left out too.
_SCHEMA_MESSAGES = frozenset("""
    missing extra_forbidden frozen_field frozen_instance invalid_key none_required
    model_type model_attributes_type dataclass_type dataclass_exact_type named_tuple_type
    greater_than greater_than_equal less_than less_than_equal multiple_of finite_number too_short too_long
    string_type string_too_short string_too_long string_pattern_mismatch string_not_ascii enum literal_error
    dict_type list_type tuple_type set_type frozen_set_type iterable_type callable_type is_instance_of is_subclass_of
    bool_type bool_parsing int_type int_parsing int_parsing_size int_from_float float_type float_parsing
    decimal_type decimal_parsing decimal_max_digits decimal_max_places decimal_whole_digits
    bytes_type bytes_too_short bytes_too_long uuid_type uuid_version url_type url_too_long url_scheme
    date_type date_parsing date_from_datetime_parsing date_from_datetime_inexact date_past date_future
    time_type time_parsing time_delta_type time_delta_parsing datetime_type datetime_parsing datetime_from_date_parsing
    datetime_past datetime_future timezone_naive timezone_aware union_tag_not_found
""".split())


# The fixed words of a chat message's `role` and `type`. Every chat run holds some of them, and hiding them would only spoil
# the names in an error (`user_id`, `context`).
_MESSAGE_WORDS = frozenset(("user", "assistant", "system", "developer", "tool", "function", "human", "text", "image", "image_url",
                            "tool_use", "tool_call", "tool_result", "message", "reasoning"))


def caller_strings(*values):
    """The string values (4+ characters) the caller sent, longest first, so error text can be redacted of them."""
    found = set()
    stack = list(values)
    visited = 0
    while stack and visited < 10_000:
        value = stack.pop()
        visited += 1
        if isinstance(value, str):
            if len(value) >= 4 and value not in _MESSAGE_WORDS:
                found.add(value)
        elif isinstance(value, dict):
            stack.extend(value.values())
        elif isinstance(value, (list, tuple)):
            stack.extend(value)
    return sorted(found, key=len, reverse=True)


# What a run request holds of the caller's: its values, never the ids and options, which an error may name.
_REQUEST_VALUES = ("history", "previous", "serverAuthUser", "input", "resume", "context", "configurable")


def run_strings(request):
    """The strings the caller sent with a run. Read it before the run starts: project code can change what it is given."""
    return caller_strings(*(request.get(key) for key in _REQUEST_VALUES))


def _escaped(text):
    """`text` as repr and JSON print it, without the quotes around it."""
    in_both_quotes = repr('"' + text + "'")[2:-3]  # As a longer text prints it that holds both kinds of quotes.
    return {in_both_quotes, repr(text)[1:-1], json.dumps(text)[1:-1], json.dumps(text, ensure_ascii=False)[1:-1]}


def _hidden_values(caller_values, longest):
    """The caller's strings and this process's environment values, also as an error prints them (stripped, escaped or in a URL).
    None of these forms is shorter than its value, so a value longer than the text (`longest`) is left out.

    Every environment value of 8 or more characters counts, not only those with a credential's name: the declared-variable
    list (OMEGA_BRIDGE_DEPLOY_DECLARED_ENV) never reaches this process, so a deployed variable cannot be told by its name.
    """
    values = set(caller_values)
    values.update(value for name, value in os.environ.items()
                  if len(value) >= 8 or (len(value) >= 4 and _ENV_CRED_NAME_RE.search(name)))
    forms = set()
    for value in values:
        for form in (value, value.strip()):
            if len(form) > longest:
                continue
            once = _escaped(form)
            forms.update((form, *once))
            for text in once - {form}:  # Quoted in a message that is quoted again, as an exception with several arguments does.
                forms.update(_escaped(text))
            if len(form) <= _URL_VALUE_MAX:
                forms.update((quote(form, errors="replace"), quote(form, safe="", errors="replace"), quote_plus(form, errors="replace")))
    return [form for form in forms if len(form) >= 4]


def _hide(text, values):
    """The start of `text` with every occurrence of the values replaced; values that overlap in it are hidden together.
    A caller can send thousands of strings and a long text, so each string is searched only up to a limit, and only the
    longest hit of a place is kept. A value that crosses the limit is found whole, and some text after the last one is kept.
    The second result says whether the text is cut."""
    reach = {}
    searched, limit, last = 0, _TEXT_MAX, 0  # `last` is where the last hidden value ends.
    for _ in range(1 + _MORE_TIMES):
        for value in values:
            size = len(value)
            start = text.find(value, max(searched, last - size + 1), limit + size)
            while start != -1:
                reach[start] = max(reach.get(start, 0), start + size)
                start = text.find(value, start + size, limit + size)
        searched, last = limit, max(reach.values(), default=0)
        if searched >= len(text) or last == 0 or last + _MORE_TEXT <= searched:
            break
        limit = last + _MORE_TEXT
    out, end = [], 0
    for start in sorted(reach):
        if start >= end:
            out.extend((text[end:start], HIDDEN))
        end = max(end, reach[start])
    return "".join(out) + text[end:searched], max(end, searched) < len(text)


def _hide_shapes(text):
    for pattern, replacement in _REDACTED_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def _masked(text, caller_values):
    masked, cut = _hide(text, _hidden_values(caller_values, len(text)))
    masked = _hide_shapes(masked)
    if not cut:
        return masked
    hidden = masked.rfind(HIDDEN)  # What stands before a hidden value is whole, so the edge ends there at the latest.
    return masked[:max(len(masked) - _CUT_EDGE, hidden + len(HIDDEN) if hidden != -1 else 0)] + "..."


def _hide_input_values(text):
    """pydantic prints the refused value itself, shortened in the middle, so it cannot be found by its text: it is hidden by
    its place, up to the last `, input_type=` of the line, because a value can hold that text too; else to the line's end.
    Plain searches, not a pattern: the caller can choose this text, and its cost must grow only with its length."""
    lines = text.split("\n")
    for index, line in enumerate(lines):
        head, found, rest = line.partition(_INPUT_VALUE)
        if found:
            end = rest.rfind(_INPUT_TYPE)
            tail, again, _ = rest[end:].partition(_INPUT_VALUE) if end != -1 else ("", "", "")
            lines[index] = head + found + HIDDEN + tail + (again + HIDDEN if again else "")
    return "\n".join(lines)


def _validation_text(error, caller_values):
    """A pydantic ValidationError's own text, built from its parts: the field and the expectation are the schema's, so they
    stay readable when a value the caller sent (`user`, for example) is also a part of a field's name. None for any other."""
    if type(error).__module__.partition(".")[0] != "pydantic_core":
        return None
    try:
        problems, title = error.errors(), error.title
        # The project's own messages, masked together: one search for each value, however many problems there are.
        own = {index: _hide_input_values(str(problem["msg"])) for index, problem in enumerate(problems[:20])
               if "url" not in problem or problem["type"] in ("value_error", "assertion_error")}
        between = "\n\0\n"
        if any("\0" in message for message in own.values()):
            own = {}
        own = dict(zip(own, _masked(between.join(own.values()), caller_values).split(between)))
        rows = []
        for index, problem in enumerate(problems[:20]):
            place, kind, message = [str(part) for part in problem["loc"]], problem["type"], problem["msg"]
            if place[-1:] == ["[key]"]:  # A refused key: here the key itself is the wrong value.
                place[-2:-1] = [HIDDEN]
            if "url" not in problem or kind not in _SCHEMA_MESSAGES:
                message = own.get(index, "")
            rows.append(" ".join(part for part in (
                ".".join(place), message, f"[type={kind}, input_value={HIDDEN}, input_type={type(problem['input']).__name__}]") if part))
        return _hide_shapes(f"{len(problems)} validation error{'' if len(problems) == 1 else 's'} for {title} " + " ".join(rows))
    except Exception:
        return None


def error_text(error, caller_values=()):
    """The masked text of an exception (or of an error's text) without its class name; it can have more than one line."""
    text = _validation_text(error, caller_values)
    if text is None:
        try:
            text = str(error).strip()
        except Exception:
            return ""
        text = _masked(_hide_input_values(text), caller_values)
    return text


def error_repr(error, caller_values=()):
    """The masked repr of an exception, as a checkpoint keeps it. The message is masked before it is quoted: a value that the
    message already quotes would be escaped twice in the repr, and not be found there."""
    args = getattr(error, "args", ())
    message = error_text(args[0] if len(args) == 1 and type(args[0]) is str else error, caller_values)
    parts = [repr(message)] if message else []
    inner = getattr(error, "exceptions", None)  # An exception group: its own message does not say what failed.
    if isinstance(inner, tuple):
        parts.append("[" + ", ".join(f"{type(item).__name__}({error_text(item, caller_values)!r})" for item in inner[:5]) + "]")
    return f"{type(error).__name__}({', '.join(parts)})"


def own_words(text):
    """A line of ours that names files of the project: a folder or a file can have a key, or the value of a credential, in its name.
    Only variables with a credential's name count here, because the path of the project itself stands in other ones."""
    values = [value for name, value in os.environ.items() if len(value) >= 6 and _ENV_CRED_NAME_RE.search(name)]
    return one_line(_hide_shapes(_hide(text, values)[0]))


def one_line(text):
    return re.sub(r"[\x00-\x1f\x7f]", " ", " ".join(text.splitlines())).strip()

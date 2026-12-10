"""Many dataset rows at once (`datasets.add_rows`) and the client-side rows filter of `datasets.get`.

add_rows checks every row before sending batches of JSON Lines, in order, to the bulk row route. Each batch has a key
based on the upload identifier and batch index. A first-batch failure raises a typed error; a later failure returns the
confirmed counts and a plain error record. An HTTP 4xx other than 409 idempotency_in_flight means the batch was refused.
For an unknown outcome, the server may have stored the batch, so its rows are excluded from notSent.

A batch holds at most `batch_size` rows and at most BODY_LIMIT_BYTES bytes (each row's line and its line break); a row
that alone is over the limit is refused before anything is sent.
"""
import json
import math
import re
from uuid import uuid4

from .types import DatasetRowsAdded, DatasetRowsBatchError, DatasetRowsBatchErrorDetail

BULK_CONTENT_TYPE = "application/x-ndjson"
BATCH_LIMIT = 1000
DEFAULT_BATCH_SIZE = 100
_PROTOCOL = "studio-datasets/1"
_SAFE_INTEGER = (1 << 53) - 1
_UPLOAD_ID = re.compile(r"[\x21-\x7e]{1,200}")
_IDENTIFIER = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")
_SURROGATE = re.compile("[\ud800-\udfff]")
# The server's request body limit, STUDIO_DEFAULT_MAX_BODY_BYTES in packages/studio-protocol/src/info.ts (a test reads that
# file and compares).
BODY_LIMIT_BYTES = 200_000
_SPLIT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")
_ROW_FIELDS = ("input", "output", "split")
_FILTER_FIELDS = ("split", "input", "output")


class RawBody:
    """A request body sent as these bytes with this content type, in place of a JSON document."""
    __slots__ = ("data", "content_type")

    def __init__(self, data, content_type):
        self.data, self.content_type = data, content_type


def _path_part(key):
    if key is None:
        return ""
    if isinstance(key, int):
        return f"[{key}]"
    return f".{key}" if _IDENTIFIER.fullmatch(key) else f"[{json.dumps(key)}]"


def _json_path(where, stack, key=None):
    return "".join([where, *(_path_part(edge) for _, edge, _ in stack), _path_part(key)])


def _check_json_shape(value, where, checked, fail):
    # Track the active path for cycles and memoize checked containers; keep their IDs alive.
    stack = [(None, None, iter(((None, value),)))]
    active = set()
    while stack:
        parent, _, children = stack[-1]
        try:
            key, item = next(children)
        except StopIteration:
            stack.pop()
            if parent is not None:
                ident = id(parent)
                active.remove(ident)
                checked[ident] = parent
            continue
        if isinstance(parent, dict):
            if not isinstance(key, str):
                raise fail(f"{_json_path(where, stack)} has a {type(key).__name__} key; JSON object keys must be strings.")
            if _SURROGATE.search(key):
                raise fail(f"{_json_path(where, stack, key)} has a str key containing a surrogate that UTF-8 cannot encode.")
        problem = None
        if isinstance(item, (dict, list, tuple)):
            ident = id(item)
            if ident in active:
                problem = "forms a cycle; JSON values cannot contain cycles"
            elif ident not in checked:
                active.add(ident)
                children = iter(item.items()) if isinstance(item, dict) else enumerate(item)
                stack.append((item, key, children))
        elif isinstance(item, str):
            if _SURROGATE.search(item):
                problem = "contains a surrogate that UTF-8 cannot encode"
        elif isinstance(item, int):
            if not -_SAFE_INTEGER <= int.__int__(item) <= _SAFE_INTEGER:
                problem = f"must be within the inclusive JSON safe integer range [-{_SAFE_INTEGER}, {_SAFE_INTEGER}]"
        elif isinstance(item, float):
            if not math.isfinite(float.__float__(item)):
                problem = "must be finite for JSON"
        elif item is not None:
            problem = "is not a JSON value"
        if problem is not None:
            raise fail(f"{_json_path(where, stack, key)} ({type(item).__name__}) {problem}.")


def encode_rows(rows, fail):
    """Each row as its JSON Lines line; the first bad row raises `fail(message)` naming its index and field."""
    if not isinstance(rows, (list, tuple)) or len(rows) == 0:
        raise fail("rows is a non-empty list of rows.")
    lines, checked = [], {}
    for index, row in enumerate(rows):
        where = f"rows[{index}]"
        if type(row) is not dict:
            raise fail(f"{where} is a JSON object.")
        for key in row:
            if not isinstance(key, str):
                raise fail(f"{where} has a {type(key).__name__} key; JSON object keys must be strings.")
            if _SURROGATE.search(key):
                raise fail(f"{where}{_path_part(key)} has a str key containing a surrogate that UTF-8 cannot encode.")
            if key not in _ROW_FIELDS:
                raise fail(f"{where} has no field {key}.")
        if "input" not in row:
            raise fail(f"{where}.input is required.")
        line = {"input": row["input"]}
        _check_json_shape(row["input"], f"{where}.input", checked, fail)
        if row.get("output") is not None:
            _check_json_shape(row["output"], f"{where}.output", checked, fail)
            line["output"] = row["output"]
        if "split" in row:
            split = row["split"]
            if not isinstance(split, str) or not _SPLIT.fullmatch(split):
                raise fail(f"{where}.split is a split name: 1 to 64 letters, digits or . _ : -, starting with a letter or digit.")
            line["split"] = split
        try:
            data = json.dumps(line, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except RecursionError:
            raise fail(f"{where} (dict) exceeds this runtime's JSON encoding depth.") from None
        except (TypeError, ValueError, OverflowError):
            raise fail(f"{where} (dict) could not be encoded as JSON in UTF-8.") from None
        size = len(data) + 1
        if size > BODY_LIMIT_BYTES:
            raise fail(f"{where} is {size} bytes; a request carries at most {BODY_LIMIT_BYTES} bytes.")
        lines.append(data)
    return lines


def batch_size_of(value, fail):
    if type(value) is not int or not 1 <= value <= BATCH_LIMIT:
        raise fail(f"batch_size is a whole number from 1 to {BATCH_LIMIT}.")
    return value


def _upload_id(value, fail):
    if value is None:
        return uuid4().hex
    if not isinstance(value, str) or not _UPLOAD_ID.fullmatch(value):
        raise fail("idempotency_key must be 1 to 200 visible ASCII characters without spaces.")
    return str.__str__(value)


def is_acknowledgement(value, name, row_count, location_matches):
    if not isinstance(value, dict) or value.get("protocol") != _PROTOCOL:
        return False
    echoed = value.get("dataset")
    if echoed != name and not (isinstance(echoed, str) and "[redacted]" in echoed and location_matches):
        return False
    written, total = value.get("added"), value.get("rows")
    return (isinstance(written, list) and len(written) == row_count
            and all(isinstance(row, dict) and "input" in row for row in written)
            and type(total) is int and row_count <= total <= _SAFE_INTEGER)


def _batch_failure(error, batch):
    response = error.response
    status = response.status_code if response is not None else None
    code = response._dataset_issue if response is not None else None
    # Only an explicit invalid_dataset reply establishes refusal for a 409.
    refused = status is not None and 400 <= status < 500 and (status != 409 or code == "invalid_dataset")
    if status == 422 and code == "idempotency_conflict":
        return refused, ("This Idempotency-Key was used for a different dataset batch. "
                         "Restore the saved dataset, rows, row order, and batch size, then replay with the same "
                         "upload ID. A new upload ID appends a second copy of rows already stored.")
    if status == 409 and code == "idempotency_in_flight":
        return refused, ("A dataset batch with this Idempotency-Key is still in flight. Wait, then replay with the same "
                         "upload ID, dataset, rows, row order, and batch size.")
    return refused, str(error) if refused else f"Dataset batch {batch} outcome unknown: may have been stored."


def add_rows(name, rows, batch_size, idempotency_key, send, fail, mask, error_type) -> DatasetRowsAdded:
    """Send each batch in order; `send(body, key, row_count)` returns the acknowledged dataset total and replay flag."""
    size = batch_size_of(batch_size, fail)
    upload_id = _upload_id(idempotency_key, fail)
    lines = encode_rows(rows, fail)
    added, total, batches, replayed, not_sent = 0, None, 0, 0, 0
    errors: list[DatasetRowsBatchError] = []
    start = 0
    while start < len(lines):
        end, used = start, 0
        while end < len(lines) and end - start < size and used + len(lines[end]) + 1 <= BODY_LIMIT_BYTES:
            used += len(lines[end]) + 1
            end += 1
        count = end - start
        body = RawBody(b"\n".join(lines[start:end]), BULK_CONTENT_TYPE)
        try:
            total, was_replayed = send(body, f"dataset-bulk:{upload_id}:{batches}", count)
        except error_type as error:
            refused, message = _batch_failure(error, batches)
            outcome = "refused" if refused else "unknown"
            shown_id = mask(upload_id)
            if batches == 0:
                if error.response is not None:
                    error.response._mask_body(mask)
                error.args = (message,)
                error.batch, error.first_row, error.row_count = batches, start, count
                error.refused, error.outcome, error.idempotency_key = refused, outcome, shown_id
                raise
            detail: DatasetRowsBatchErrorDetail = {"name": type(error).__name__, "message": message, "status": error.status,
                                                   "code": error.code, "outcome": outcome}
            errors.append({"batch": batches, "firstRow": start, "rowCount": count, "refused": refused,
                           "idempotencyKey": shown_id, "error": detail})
            not_sent = len(lines) - start - (0 if refused else count)
            break
        added += count
        batches += 1
        replayed += int(was_replayed)
        start = end
    return {"protocol": _PROTOCOL, "dataset": name, "added": added, "rows": total, "batches": batches,
            "replayed": replayed, "complete": not errors, "errors": errors, "notSent": not_sent}


def check_filter(rows, fail):
    """The rows filter as given, or a refusal before any request."""
    if type(rows) is not dict:
        raise fail("rows is a filter object with split, input or output.")
    extra = next((key for key in rows if key not in _FILTER_FIELDS), None)
    if extra is not None:
        raise fail(f"rows has no field {extra}.")
    split = rows.get("split")
    if "split" in rows and not (isinstance(split, str) or (isinstance(split, (list, tuple)) and len(split) > 0
                                                           and all(isinstance(one, str) for one in split))):
        raise fail("rows.split is a split name or a non-empty list of split names.")
    return rows


def contains(value, wanted):
    """Whether value holds wanted: every key of a wanted object with a held value, every item of a wanted list held by
    some item of the list, anything else equal."""
    if isinstance(wanted, dict):
        return isinstance(value, dict) and all(key in value and contains(value[key], item) for key, item in wanted.items())
    if isinstance(wanted, (list, tuple)):
        return isinstance(value, (list, tuple)) and all(any(contains(one, item) for one in value) for item in wanted)
    return type(value) is type(wanted) and value == wanted if isinstance(wanted, bool) or isinstance(value, bool) else value == wanted


def filter_dataset(dataset, rows):
    """A copy of the dataset with only the rows the filter keeps (applied here, on the rows the server sent)."""
    if not isinstance(dataset, dict) or not isinstance(dataset.get("rows"), list):
        return dataset
    splits = rows.get("split")
    splits = None if "split" not in rows else {splits} if isinstance(splits, str) else set(splits)
    kept = [row for row in dataset["rows"] if isinstance(row, dict)
            and (splits is None or row.get("split") in splits)
            and ("input" not in rows or contains(row.get("input"), rows["input"]))
            and ("output" not in rows or contains(row.get("output"), rows["output"]))]
    return {**dataset, "rows": kept}

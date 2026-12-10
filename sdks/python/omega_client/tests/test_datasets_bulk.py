"""Bulk dataset rows (add_rows) and the client-side rows filter of datasets.get, over deterministic loopback HTTP."""
import argparse
import asyncio
import importlib
import importlib.util
import json
import re
from pathlib import Path
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote
from uuid import uuid4

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
JsonResult, TOKEN, BASE_PATH = _helpers.JsonResult, _helpers.TOKEN, _helpers.BASE_PATH
ROOT = BASE_PATH + "/studio/v1"
NAME = "support-set"
BULK = f"{ROOT}/datasets/{NAME}/rows:bulk"
BODY_LIMIT = 200_000  # the server's request body limit; test_the_body_limit_is_the_protocols_constant checks it against the protocol


def stored(index, row):
    return {"id": f"r{index}", "input": row["input"], "output": row.get("output"), "source": None, "createdAt": None,
            **({"split": row["split"]} if "split" in row else {})}


def refusal(status, code, message="Server refusal"):
    return status, {"error": {"code": code, "message": message}}


class RawFixture:
    """A 127.0.0.1 server that records each request's raw body (a JSON Lines body is not one JSON document)."""

    def __init__(self, answer):
        self.calls, self.total = [], 0
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def _handle(self):
                raw = self.rfile.read(int(self.headers.get("content-length", "0")))
                call = {"method": self.command, "path": self.path, "raw": raw.decode("utf-8"),
                        "headers": {key.lower(): value for key, value in self.headers.items()}}
                owner.calls.append(call)
                response = answer(owner, call)
                if response is None:
                    self.close_connection = True
                    return
                status, value, *extra_headers = response
                raw = isinstance(value, bytes)
                body = value if raw else json.dumps(value).encode()
                headers = {"Content-Type": "application/json", "Content-Length": str(len(body) + (30 if raw else 0)),
                           **(extra_headers[0] if extra_headers else {})}
                self.send_response(status)
                for name, field in headers.items():
                    self.send_header(name, field)
                self.end_headers()
                self.wfile.write(body)
                if raw:
                    self.close_connection = True

            do_GET = do_POST = _handle

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}{BASE_PATH}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def bulk_answer(fail_at=None):
    """Answers each bulk request as the server does; the batch numbered fail_at (0-based) gets a 422."""
    def answer(owner, call):
        batch = len(owner.calls) - 1
        if fail_at is not None and batch == fail_at:
            return refusal(422, "invalid_rows", "1 line is not a usable row; nothing was added")
        rows = [json.loads(line) for line in call["raw"].split("\n")]
        added = [stored(owner.total + offset, row) for offset, row in enumerate(rows)]
        owner.total += len(rows)
        return 201, {"protocol": "studio-datasets/1", "dataset": NAME, "added": added, "rows": owner.total}
    return answer


ROWS = [{"input": {"q": "one"}, "output": "1", "split": "train"}, {"input": {"q": "two"}},
        {"input": "three", "output": None}, {"input": ["four"], "output": {"a": 4}, "split": "test"}, {"input": 5}]
DATASET_ROWS = [
    {"id": "a", "input": {"q": "hi", "lang": "en", "tags": ["x", "y"]}, "output": {"label": "greet", "score": 1}, "source": None, "createdAt": None, "split": "train"},
    {"id": "b", "input": {"q": "bye", "lang": "en"}, "output": {"label": "leave"}, "source": None, "createdAt": None, "split": "test"},
    {"id": "c", "input": {"q": "hola", "lang": "es", "tags": ["y"]}, "output": None, "source": None, "createdAt": None},
]
DATASET = {"protocol": "studio-datasets/1", "name": NAME, "location": None, "rows": DATASET_ROWS}


class DatasetBulkContracts(_helpers.RemoteClientTests):
    def raw(self, answer):
        server = RawFixture(answer)
        self.addCleanup(server.close)
        return server

    def test_add_rows_sends_batches_of_json_lines_in_order(self):
        server = self.raw(bulk_answer())
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
        self.assertEqual([(call["method"], call["path"]) for call in server.calls], [("POST", BULK)] * 3)
        for call in server.calls:
            self.assertEqual(call["headers"].get("content-type"), "application/x-ndjson")
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
        lines = [line for call in server.calls for line in call["raw"].split("\n")]
        self.assertEqual([json.loads(line) for line in lines],
                         [{"input": {"q": "one"}, "output": "1", "split": "train"}, {"input": {"q": "two"}}, {"input": "three"},
                          {"input": ["four"], "output": {"a": 4}, "split": "test"}, {"input": 5}])
        self.assertEqual(result, {"protocol": "studio-datasets/1", "dataset": NAME, "added": 5, "rows": 5, "batches": 3,
                                  "replayed": 0, "complete": True, "errors": [], "notSent": 0})

    def test_replay_count_prefers_body_and_falls_back_to_header(self):
        markers = [(True, {}), (None, {"Idempotent-Replayed": "true"}), (False, {"Idempotent-Replayed": "true"})]

        def answer(owner, call):
            status, value = bulk_answer()(owner, call)
            marker, headers = markers[len(owner.calls) - 1]
            if marker is not None:
                value["replayed"] = marker
            return status, value, headers

        server = self.raw(answer)
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
        self.assertEqual((result["added"], result["rows"], result["batches"], result.get("replayed")), (5, 5, 3, 2))

    def test_replay_count_includes_only_acknowledged_batches(self):
        def answer(owner, call):
            status, value = bulk_answer()(owner, call)
            if len(owner.calls) == 2:
                value["added"] = []
            value["replayed"] = True
            return status, value

        server = self.raw(answer)
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
        self.assertEqual((result["added"], result["rows"], result["batches"], result.get("replayed"), result["notSent"]),
                         (2, 2, 1, 1, 1))

    def test_add_rows_sends_one_hundred_rows_per_batch_by_default(self):
        server = self.raw(bulk_answer())
        rows = [{"input": index} for index in range(250)]
        result = self.client(server).datasets.add_rows(NAME, rows)
        self.assertEqual([len(call["raw"].split("\n")) for call in server.calls], [100, 100, 50])
        self.assertEqual((result["added"], result["rows"], result["batches"], result["complete"]), (250, 250, 3, True))

    def test_exact_replay_reuses_each_batch_key(self):
        server = self.raw(bulk_answer())
        client = self.client(server)

        def upload(caller, **options):
            start = len(server.calls)
            result = caller.datasets.add_rows(NAME, ROWS, batch_size=2, **options)
            self.assertTrue(result["complete"])
            return [(call["headers"].get("idempotency-key"), call["raw"]) for call in server.calls[start:]]

        original = upload(client, idempotency_key="A")
        self.assertEqual(upload(self.client(server), idempotency_key="A"), original)
        independent = (original, upload(client, idempotency_key="!~" * 100), upload(client), upload(client))
        for batches in independent:
            self.assertEqual(len(batches), 3)
            self.assertTrue(all(key for key, _body in batches))
        self.assertEqual(len({key for batches in independent for key, _body in batches}), 12)

    def test_invalid_upload_identifiers_are_refused_before_any_request(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        for key in ("", "a" * 201, "a b", "\t", "a\nb", "\x7f", "é", 1):
            with self.subTest(key=key):
                error = self.error(lambda: client.datasets.add_rows(NAME, ROWS, idempotency_key=key), "invalid_request")
                self.assertRegex(str(error), r"(?i)idempotency[ _-]key")
        self.assertEqual(server.calls, [])

    def test_a_later_refusal_is_reported_as_plain_json_data(self):
        server = self.raw(bulk_answer(fail_at=1))
        upload_id = uuid4().hex
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2, idempotency_key=upload_id)
        self.assertEqual(len(server.calls), 2)
        self.assertEqual((result["added"], result["rows"], result["batches"], result["complete"], result["notSent"]), (2, 2, 1, False, 3))
        self.assertEqual(json.loads(json.dumps(result)), result)
        self.assertEqual(len(result["errors"]), 1)
        error = result["errors"][0]
        self.assertEqual((error["batch"], error["firstRow"], error["rowCount"], error["refused"]), (1, 2, 2, True))
        self.assertTrue(error.get("idempotencyKey") == upload_id, "The error should carry the upload ID")
        detail = error["error"]
        self.assertEqual(set(detail), {"name", "message", "status", "code", "outcome"})
        self.assertEqual((detail["name"], detail["status"], detail["code"], detail["outcome"]),
                         ("UnprocessableEntityError", 422, "invalid_rows", "refused"))
        self.assertRegex(detail["message"], r"not a usable row")

    def test_outcome_of_a_later_batch_with_an_http_failure_or_disconnect(self):
        given = [{"input": index} for index in range(5)]
        cases = (
            (refusal(500, "internal_error"), 500, "internal_error", False),
            ((502, {"message": "Bad gateway"}), 502, "http_502", False),
            (refusal(504, "gateway_timeout"), 504, "gateway_timeout", False),
            (refusal(409, "idempotency_in_flight"), 409, "idempotency_in_flight", False),
            ((409, b'{"error":{"code":'), 409, "http_409", False),
            (refusal(409, "invalid_dataset"), 409, "invalid_dataset", True),
            ((201, b'{"added":'), 201, "network_error", False),
            (refusal(422, "idempotency_conflict"), 422, "idempotency_conflict", True),
            (refusal(413, "body_too_large"), 413, "body_too_large", True),
            (None, None, "network_error", False),
        )
        for response, status, code, refused in cases:
            with self.subTest(status=status, code=code):
                received, saved = [], []

                def answer(_owner, call):
                    batch = [json.loads(line) for line in call["raw"].splitlines()]
                    received.append(batch)
                    later = len(received) == 2
                    if not later or not refused:
                        saved.extend(batch)
                    if later:
                        return response
                    return 201, {"protocol": "studio-datasets/1", "dataset": NAME, "added": batch, "rows": len(saved)}

                server = self.raw(answer)
                result = self.client(server).datasets.add_rows(NAME, given, batch_size=2)
                self.assertEqual([(call["method"], call["path"]) for call in server.calls], [("POST", BULK)] * 2)
                self.assertEqual(received, [given[:2], given[2:4]])
                self.assertEqual(saved, given[:2 if refused else 4])
                self.assertEqual((result["added"], result["rows"], result["batches"], result["complete"]), (2, 2, 1, False))
                self.assertEqual(json.loads(json.dumps(result)), result)
                self.assertEqual(len(result["errors"]), 1)
                error = result["errors"][0]
                self.assertEqual((error["batch"], error["firstRow"], error["rowCount"]), (1, 2, 2))
                self.assertEqual((error["refused"], result["notSent"]), (refused, 3 if refused else 1))
                detail = error["error"]
                self.assertEqual(set(detail), {"name", "message", "status", "code", "outcome"})
                self.assertEqual((detail["status"], detail["code"], detail["outcome"]),
                                 (status, code, "refused" if refused else "unknown"))
                self.assertIsInstance(detail["name"], str)
                self.assertIsInstance(detail["message"], str)
                self.assertTrue(detail["name"] and detail["message"])
                if not refused and code != "idempotency_in_flight":
                    self.assertEqual(detail["message"], "Dataset batch 1 outcome unknown: may have been stored.")
                if code == "idempotency_in_flight":
                    self.assertEqual(detail["message"], "A dataset batch with this Idempotency-Key is still in flight. "
                                     "Wait, then replay with the same upload ID, dataset, rows, row order, and batch size.")
                if code == "idempotency_conflict":
                    self.assertEqual(detail["message"], "This Idempotency-Key was used for a different dataset batch. "
                                     "Restore the saved dataset, rows, row order, and batch size, then replay with the same "
                                     "upload ID. A new upload ID appends a second copy of rows already stored.")

    def test_deep_error_details_do_not_discard_acknowledged_progress(self):
        depth = 700 if sys.version_info < (3, 12) else 1100
        details = b'{"x":' * depth + b'null' + b'}' * depth
        response = b'{"error":{"code":"invalid_rows","message":"Invalid rows","details":' + details + b'}}'

        def answer(owner, call):
            if len(owner.calls) == 2:
                return 422, response, {"Content-Length": str(len(response))}
            return bulk_answer()(owner, call)

        server = self.raw(answer)
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
        self.assertEqual((result["added"], result["batches"], result["notSent"]), (2, 1, 3))
        self.assertEqual(result["errors"][0]["error"], {"name": "UnprocessableEntityError", "message": "Invalid rows",
                                                        "status": 422, "code": "invalid_rows", "outcome": "refused"})

    def test_masked_dataset_is_acknowledged_if_location_identifies_it(self):
        def answer(owner, call):
            status, value = bulk_answer()(owner, call)
            value["dataset"] = "support-[redacted]"
            return status, value, {"Location": f"/studio/v1/datasets/{NAME}"}

        server = self.raw(answer)
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
        self.assertEqual((result["dataset"], result["added"], result["complete"]), (NAME, 5, True))

    def test_wrong_dataset_in_acknowledgement_is_an_unknown_outcome(self):
        def answer(owner, call):
            status, value = bulk_answer()(owner, call)
            if len(owner.calls) == 2:
                value["dataset"] = "a-different-dataset"
            return status, value

        server = self.raw(answer)
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
        self.assertEqual((len(server.calls), server.total), (2, 4))
        self.assertEqual((result["added"], result["rows"], result["batches"], result["notSent"]), (2, 2, 1, 1))
        detail = result["errors"][0]["error"]
        self.assertEqual((detail["status"], detail["code"], detail["outcome"]), (201, "invalid_response", "unknown"))
        self.assertIn("outcome unknown: may have been stored", detail["message"])

    def test_an_in_flight_first_batch_raises_an_unknown_outcome(self):
        server = self.raw(lambda _owner, _call: refusal(409, "idempotency_in_flight", "This batch is still in flight"))
        error = self.error(lambda: self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2), "idempotency_in_flight", status=409)
        self.assertEqual((error.status, len(server.calls)), (409, 1))
        self.assertEqual(str(error), "A dataset batch with this Idempotency-Key is still in flight. Wait, then replay "
                         "with the same upload ID, dataset, rows, row order, and batch size.")
        self.assertEqual((error.batch, error.first_row, error.row_count, error.refused, error.outcome),
                         (0, 0, 2, False, "unknown"))
        self.assertTrue(server.calls[0]["headers"]["idempotency-key"] == f"dataset-bulk:{error.idempotency_key}:0",
                        "The exception should carry the generated upload ID")

    def test_predecessor_conflict_keeps_reconciliation_message(self):
        server = self.raw(lambda _owner, _call: refusal(422, "idempotency_conflict", "Please reconcile the earlier request"))
        error = self.error(lambda: self.client(server).datasets.add_rows(NAME, ROWS), "idempotency_conflict", status=422)
        self.assertEqual(str(error), "Please reconcile the earlier request")

    def test_first_server_failure_keeps_status_class_and_masked_details(self):
        module = importlib.import_module("omega_client")
        spelling = quote(TOKEN, safe="")
        upload_id = "entry-" + spelling
        body = {"error": {"code": "internal_error", "message": TOKEN, "details": {"diagnostic": [TOKEN, spelling]}}}
        server = self.raw(lambda _owner, _call: (503, body))
        with self.assertRaises(module.InternalServerError) as caught:
            self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2, idempotency_key=upload_id)
        error = caught.exception
        self.assertEqual(str(error), "Dataset batch 0 outcome unknown: may have been stored.")
        self.masked(error)
        self.assertEqual((error.status, error.code, error.details), (503, "internal_error", {"diagnostic": ["[redacted]"] * 2}))
        self.assertTrue(error.response.json()["error"]["details"] == error.details, "The parsed error body must be masked")
        self.assertEqual((error.batch, error.first_row, error.row_count, error.refused, error.outcome, error.idempotency_key),
                         (0, 0, 2, False, "unknown", "entry-[redacted]"))
        self.assertTrue(server.calls[0]["headers"]["idempotency-key"] == f"dataset-bulk:{upload_id}:0",
                        "Masking should not change the request key")

    def test_later_error_masks_upload_id_without_serializing_response(self):
        upload_id = "entry-" + json.dumps(TOKEN)[1:-1]

        def answer(owner, call):
            if len(owner.calls) == 2:
                return 422, {"error": {"code": "invalid_rows", "message": TOKEN, "details": {"diagnostic": TOKEN}}}
            return bulk_answer()(owner, call)

        server = self.raw(answer)
        result = self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2, idempotency_key=upload_id)
        error = result["errors"][0]
        self.assertEqual(error.get("idempotencyKey"), "entry-[redacted]")
        self.assertEqual(error["error"], {"name": "UnprocessableEntityError", "message": "[redacted]", "status": 422,
                                          "code": "invalid_rows", "outcome": "refused"})

    def test_a_refused_first_batch_raises_the_typed_error(self):
        module = importlib.import_module("omega_client")
        for status, code, kind in ((401, "unauthorized", module.AuthenticationError), (403, "forbidden", module.PermissionDeniedError),
                                   (404, "dataset_not_found", module.NotFoundError)):
            with self.subTest(status=status):
                server = self.raw(lambda owner, call, status=status, code=code: refusal(status, code, f"Refused with {TOKEN}"))
                with self.assertRaises(kind) as caught:
                    self.client(server).datasets.add_rows(NAME, ROWS, batch_size=2)
                self.assertEqual((caught.exception.status, caught.exception.code), (status, code))
                self.assertEqual(len(server.calls), 1)
                self.masked(caught.exception)

    def test_bad_rows_are_refused_with_the_index_and_field_before_any_request(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        cases = ((None, "rows is a non-empty list of rows."), ([], "rows is a non-empty list of rows."),
                 ("rows", "rows is a non-empty list of rows."),
                 ([{"input": 1}, {"input": 2}, 3], "rows[2] is a JSON object."),
                 ([{"input": 1}, {"input": 2}, {"input": 3, "label": "x"}], "rows[2] has no field label."),
                 ([{"input": 1}, {"input": 2}, {"output": 3}], "rows[2].input is required."),
                 ([{"input": 1}, {"input": 2}, {"input": 3, "split": "-bad"}],
                  "rows[2].split is a split name: 1 to 64 letters, digits or . _ : -, starting with a letter or digit."),
                 ([{"input": 1}, {"input": 2}, {"input": 3, "split": 7}],
                  "rows[2].split is a split name: 1 to 64 letters, digits or . _ : -, starting with a letter or digit."))
        for rows, message in cases:
            with self.subTest(message=message):
                error = self.error(lambda: client.datasets.add_rows(NAME, rows), "invalid_request")
                self.assertEqual(str(error), message)
                for attr in ("batch", "first_row", "row_count", "refused", "outcome", "idempotency_key"):
                    self.assertFalse(hasattr(error, attr), f"Local validation errors should not carry {attr}")
        self.assertEqual(server.calls, [])

    def test_batch_size_is_a_whole_number_from_1_to_1000(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        for size in (0, 1001, -1, 1.5, True, "2", None):
            with self.subTest(size=size):
                error = self.error(lambda: client.datasets.add_rows(NAME, ROWS, batch_size=size), "invalid_request")
                self.assertEqual(str(error), "batch_size is a whole number from 1 to 1000.")
        self.assertEqual(server.calls, [])
        client.datasets.add_rows(NAME, ROWS, batch_size=1000)
        self.assertEqual(len(server.calls), 1)

    def test_get_filters_rows_by_split_on_the_client(self):
        server = self.raw(lambda owner, call: (200, DATASET))
        client = self.client(server)
        self.assertEqual([row["id"] for row in client.datasets.get(NAME, rows={"split": "train"})["rows"]], ["a"])
        self.assertEqual([row["id"] for row in client.datasets.get(NAME, rows={"split": ["train", "test"]})["rows"]], ["a", "b"])
        self.assertEqual([call["path"] for call in server.calls], [f"{ROOT}/datasets/{NAME}"] * 2)

    def test_get_filters_rows_whose_input_or_output_contains_the_given_values(self):
        server = self.raw(lambda owner, call: (200, DATASET))
        client = self.client(server)
        ids = lambda found: [row["id"] for row in found["rows"]]
        self.assertEqual(ids(client.datasets.get(NAME, rows={"input": {"lang": "en"}})), ["a", "b"])
        self.assertEqual(ids(client.datasets.get(NAME, rows={"input": {"tags": ["y"]}})), ["a", "c"])
        self.assertEqual(ids(client.datasets.get(NAME, rows={"output": {"label": "greet"}})), ["a"])
        self.assertEqual(ids(client.datasets.get(NAME, rows={"input": {"lang": "en"}, "split": "test"})), ["b"])
        self.assertEqual(ids(client.datasets.get(NAME, rows={"input": {"missing": 1}})), [])
        found = client.datasets.get(NAME, rows={"split": "train"})
        self.assertEqual({key: value for key, value in found.items() if key != "rows"},
                         {key: value for key, value in DATASET.items() if key != "rows"})
        self.assertEqual(client.datasets.get(NAME), DATASET)

    def test_a_bad_rows_filter_is_refused_before_any_request(self):
        server = self.raw(lambda owner, call: (200, DATASET))
        client = self.client(server)
        error = self.error(lambda: client.datasets.get(NAME, rows={"metadata": {}}), "invalid_request")
        self.assertEqual(str(error), "rows has no field metadata.")
        for bad in ("train", ["train"], 1):
            with self.subTest(rows=bad):
                error = self.error(lambda: client.datasets.get(NAME, rows=bad), "invalid_request")
                self.assertEqual(str(error), "rows is a filter object with split, input or output.")
        self.assertEqual(server.calls, [])

    def test_the_rows_filter_reads_tuples_as_arrays_and_refuses_an_empty_split_list(self):
        server = self.raw(lambda owner, call: (200, DATASET))
        client = self.client(server)
        self.assertEqual(client.datasets.get(NAME, rows={"split": ("train",)})["rows"], client.datasets.get(NAME, rows={"split": "train"})["rows"])
        self.assertEqual([row["id"] for row in client.datasets.get(NAME, rows={"input": {"tags": ("x",)}})["rows"]], ["a"])
        error = self.error(lambda: client.datasets.get(NAME, rows={"split": []}), "invalid_request")
        self.assertEqual(str(error), "rows.split is a split name or a non-empty list of split names.")

    def test_add_rows_cuts_batches_by_encoded_body_bytes_so_no_request_is_over_the_servers_limit(self):
        server = self.raw(bulk_answer())
        rows = [{"input": {"n": index, "text": "t" * 3000}} for index in range(100)]
        result = self.client(server).datasets.add_rows(NAME, rows)
        self.assertGreater(len(server.calls), 1)
        for call in server.calls:
            self.assertLessEqual(len(call["raw"].encode("utf-8")), BODY_LIMIT)
        sent = [json.loads(line)["input"]["n"] for call in server.calls for line in call["raw"].split("\n")]
        self.assertEqual(sent, list(range(100)))
        self.assertEqual((result["added"], result["complete"], result["batches"], result["notSent"]), (100, True, len(server.calls), 0))

    def test_add_rows_counts_a_rows_bytes_in_utf8_not_its_characters(self):
        server = self.raw(bulk_answer())
        rows = [{"input": {"n": index, "text": "\u00e9" * 2500}} for index in range(40)]
        self.client(server).datasets.add_rows(NAME, rows, batch_size=1000)
        self.assertGreater(len(server.calls), 1)
        for call in server.calls:
            self.assertLessEqual(len(call["raw"].encode("utf-8")), BODY_LIMIT)

    def test_a_row_over_the_limit_alone_is_refused_with_its_index_before_any_request(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        rows = [{"input": "fine"}, {"input": "x" * BODY_LIMIT}, {"input": "also fine"}]
        error = self.error(lambda: client.datasets.add_rows(NAME, rows), "invalid_request")
        self.assertRegex(str(error), r"^rows\[1\] is \d+ bytes; a request carries at most 200000 bytes\.$")
        self.assertEqual(server.calls, [])

    def test_the_body_limit_is_the_protocols_constant(self):
        info = (HERE.parents[3] / "packages" / "studio-protocol" / "src" / "info.ts").read_text(encoding="utf-8")
        declared = re.search(r"export const STUDIO_DEFAULT_MAX_BODY_BYTES = ([0-9_]+);", info)
        self.assertIsNotNone(declared)
        limit = int(declared.group(1).replace("_", ""))
        self.assertEqual(limit, BODY_LIMIT)
        self.assertEqual(importlib.import_module("omega_client._datasets_bulk").BODY_LIMIT_BYTES, limit)

    def test_invalid_nested_values_report_the_path_class_and_rule_before_any_request(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        cases = (
            ("input surrogate", {"input": {"list": ["ok", {"deep": "\ud83d"}]}},
             r"rows\[1\]\.input\.list\[1\]\.deep", r"str(?:ing)?", r"UTF-?8|surrogate"),
            ("output surrogate", {"input": "ok", "output": "bad\udc80"},
             r"rows\[1\]\.output", r"str(?:ing)?", r"UTF-?8|surrogate"),
            ("key surrogate", {"input": {"map": {"key\udfff": 1}}},
             r"rows\[1\]\.input\.map", r"key|str(?:ing)?", r"UTF-?8|surrogate"),
            ("integer key", {"input": [{"map": {1: "number", "1": "text"}}]},
             r"rows\[1\]\.input\[0\]\.map", r"int(?:eger)?", r"keys?.*str(?:ing)?s?|non-string key"),
            ("null key", {"input": "ok", "output": {"map": {None: "value"}}},
             r"rows\[1\]\.output\.map", r"None(?:Type)?|null", r"keys?.*str(?:ing)?s?|non-string key"),
            ("bytes", {"input": "ok", "output": {"odd.key": [b"data"]}},
             r"""rows\[1\]\.output\[['"]odd\.key['"]\]\[0\]""", r"bytes", r"JSON"),
            ("set", {"input": {"value": {1j}}}, r"rows\[1\]\.input\.value", r"set", r"JSON"),
            ("positive unsafe integer", {"input": (2**53,)},
             r"rows\[1\]\.input\[0\]", r"int(?:eger)?", r"\bsafe\b|9007199254740991"),
            ("negative unsafe integer", {"input": "ok", "output": {"value": -(2**53)}},
             r"rows\[1\]\.output\.value", r"int(?:eger)?", r"\bsafe\b|9007199254740991"),
            ("large integer", {"input": {"value": 10**400}},
             r"rows\[1\]\.input\.value", r"int(?:eger)?", r"\bsafe\b|9007199254740991"),
            ("NaN", {"input": float("nan")}, r"rows\[1\]\.input", r"float|NaN", r"finite"),
            ("Infinity", {"input": "ok", "output": {"score": float("inf")}},
             r"rows\[1\]\.output\.score", r"float|inf(?:inity)?", r"finite"),
            ("negative infinity", {"input": [float("-inf")]},
             r"rows\[1\]\.input\[0\]", r"float|inf(?:inity)?", r"finite"),
        )
        for label, row, path, kind, rule in cases:
            with self.subTest(value=label):
                given = [{"input": "ok"}, row]
                error = self.error(lambda: client.datasets.add_rows(NAME, given, batch_size=1), "invalid_request")
                self.assertRegex(str(error), path)
                self.assertRegex(str(error), rf"(?i)\b(?:{kind})\b")
                self.assertRegex(str(error), rf"(?i){rule}")
        self.assertEqual(server.calls, [])

    def test_invalid_split_and_top_level_key_are_refused_before_any_request(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        for row, pattern in (({"input": "ok", "split": "tr\ud800ain"}, r"rows\[1\]\.split.*split name"),
                             ({"input": "ok", None: "value"}, r"rows\[1\].*(?:None|(?:non-string|str(?:ing)?s?) key)")):
            with self.subTest(pattern=pattern):
                error = self.error(lambda: client.datasets.add_rows(NAME, [{"input": "ok"}, row], batch_size=1), "invalid_request")
                self.assertRegex(str(error), pattern)
        self.assertEqual(server.calls, [])

    def test_a_row_with_one_thousand_list_levels_is_sent(self):
        # Older Python versions and the pure-Python encoder use the interpreter's recursion limit.
        if (sys.version_info < (3, 12) or json.encoder.c_make_encoder is None) and sys.getrecursionlimit() < 1200:
            self.addCleanup(sys.setrecursionlimit, sys.getrecursionlimit())
            sys.setrecursionlimit(1200)
        value = "leaf"
        for _ in range(1000):
            value = [value]
        server = self.raw(bulk_answer())
        result = self.client(server).datasets.add_rows(NAME, [{"input": "first"}, {"input": value}], batch_size=1)
        self.assertEqual((result["added"], result["batches"], result["complete"]), (2, 2, True))
        self.assertEqual(len(server.calls), 2)
        sent = json.loads(server.calls[1]["raw"])["input"]
        for _ in range(1000):
            self.assertIsInstance(sent, list)
            self.assertEqual(len(sent), 1)
            sent = sent[0]
        self.assertEqual(sent, "leaf")

    def test_a_cycle_in_a_later_row_is_refused_before_any_request(self):
        server = self.raw(bulk_answer())
        client = self.client(server)
        cycle = {}
        cycle["back"] = ([cycle],)
        given = [{"input": "first"}, {"input": "second", "output": cycle}]
        error = self.error(lambda: client.datasets.add_rows(NAME, given, batch_size=1), "invalid_request")
        self.assertRegex(str(error), r"rows\[1\]\.output\.back\[0\]\[0\]")
        self.assertRegex(str(error), r"(?i)\b(?:cycl\w*|circular)\b")
        self.assertEqual(server.calls, [])

    def test_a_shared_container_is_sent_in_each_branch(self):
        server = self.raw(bulk_answer())
        shared = [{"answer": 42}]
        self.client(server).datasets.add_rows(NAME, [{"input": [shared, shared]}])
        self.assertEqual(json.loads(server.calls[0]["raw"]), {"input": [[{"answer": 42}], [{"answer": 42}]]})

    def test_tuples_carry_both_safe_integer_boundaries(self):
        server = self.raw(bulk_answer())
        limit = 2**53 - 1
        result = self.client(server).datasets.add_rows(NAME, ({"input": (-limit, (), {"n": limit, "float": 1e300})},))
        self.assertEqual(result["added"], 1)
        sent = json.loads(server.calls[0]["raw"])
        self.assertEqual(sent, {"input": [-limit, [], {"n": limit, "float": 1e300}]})
        self.assertIs(type(sent["input"][0]), int)
        self.assertIs(type(sent["input"][2]["n"]), int)

    def test_a_pair_of_surrogates_written_as_one_character_is_accepted(self):
        server = self.raw(bulk_answer())
        self.client(server).datasets.add_rows(NAME, [{"input": "pair \U0001F600"}])
        self.assertEqual(json.loads(server.calls[0]["raw"]), {"input": "pair \U0001F600"})

    def test_async_client_adds_rows_and_filters(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.raw(bulk_answer())
        client = self.client(server)

        async def run():
            facade = aio.AsyncClient(client)
            return await facade.datasets.add_rows(NAME, ROWS, batch_size=3, idempotency_key="async-upload")
        result = asyncio.run(run())
        self.assertEqual((result["added"], result["batches"], result["complete"]), (5, 2, True))
        reads = self.raw(lambda owner, call: (200, DATASET))

        async def read():
            return await aio.AsyncClient(self.client(reads)).datasets.get(NAME, rows={"split": "test"})
        self.assertEqual([row["id"] for row in asyncio.run(read())["rows"]], ["b"])


def new_suite():
    return unittest.TestSuite(DatasetBulkContracts(name) for name in sorted(DatasetBulkContracts.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())

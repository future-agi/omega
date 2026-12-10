"""Prompt client contracts over deterministic loopback HTTP, without external services."""
import argparse
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, JsonResult = _helpers.json_reply, _helpers.JsonResult
ROOT = _helpers.BASE_PATH + "/studio/v1"
PROTOCOL = "studio-prompt/1"


def version(number, template="Hello {{name}}, welcome to {{place}}.", **extra):
    return {"id": f"pv_{number}", "promptId": "greeting", "version": number, "fingerprint": f"fp{number}", "name": "greeting", "role": "template",
            "template": template, "tags": [], "createdAt": "2026-11-20T00:00:00.000Z",
            "variables": [{"name": "name", "type": "string", "required": True},
                          {"name": "place", "type": "string", "required": False, "defaultValue": "Omega"}], **extra}


V1, V2, V3 = version(1), version(2), version(3)
LIST = {"protocol": PROTOCOL, "items": [{"promptId": "greeting", "name": "greeting", "latestVersion": 3, "latestVersionId": "pv_3",
                                         "tags": {"prod": "pv_2"}, "updatedAt": "2026-11-20T00:00:00.000Z"}], "nextCursor": None}


def versions(*items, cursor=None):
    return {"protocol": PROTOCOL, "items": list(items), "nextCursor": cursor}


def answer(item, created=None):
    return {"protocol": PROTOCOL, "version": item, **({} if created is None else {"created": created})}


class PromptContracts(_helpers.RemoteClientTests):
    def one(self, operation, reply):
        server = self.fixture([reply])
        result = operation(self.client(server))
        self.assertEqual(len(server.calls), 1)
        return result, server.calls[0]

    def test_list_sends_one_get_with_its_filters_and_returns_the_page(self):
        result, call = self.one(lambda c: c.prompts.list(tag="prod", limit=5), json_reply(LIST))
        self.assertEqual(result, LIST)
        self.assertEqual((call["method"], call["path"]), ("GET", ROOT + "/prompts?limit=5&tag=prod"))
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + self.client(self.fixture())._token)

    def test_get_without_a_pin_reads_the_newest_version(self):
        prompt, call = self.one(lambda c: c.prompts.get("greeting"), json_reply(versions(V3, V2)))
        self.assertEqual((call["method"], call["path"]), ("GET", ROOT + "/prompts/greeting/versions?limit=1"))
        self.assertEqual(prompt["version"], 3)
        self.assertEqual(prompt["template"], V3["template"])
        self.assertEqual(prompt.compile(name="Ada"), "Hello Ada, welcome to Omega.")

    def test_get_pinned_by_version_id_tag_or_number(self):
        prompt, call = self.one(lambda c: c.prompts.get("greeting", version="pv_2"), json_reply(answer(V2)))
        self.assertEqual(call["path"], ROOT + "/prompts/greeting/versions/pv_2")
        self.assertEqual(prompt["id"], "pv_2")
        prompt, call = self.one(lambda c: c.prompts.get("greeting", tag="prod"), json_reply(answer(V2)))
        self.assertEqual(call["path"], ROOT + "/prompts/greeting/tags/prod")
        server = self.fixture([json_reply(versions(V3, V2, cursor="c1")), json_reply(versions(V1))])
        prompt = self.client(server).prompts.get("greeting", version=1)
        self.assertEqual(prompt["id"], "pv_1")
        self.assertEqual([call["path"] for call in server.calls],
                         [ROOT + "/prompts/greeting/versions?limit=200", ROOT + "/prompts/greeting/versions?limit=200&cursor=c1"])

    def test_a_version_number_nobody_wrote_is_a_not_found_error_naming_it(self):
        server = self.fixture([json_reply(versions(V3, V2))])
        error = self.error(lambda: self.client(server).prompts.get("greeting", version=9), "version_not_found", 404)
        self.assertIn("9", str(error))
        self.assertIn("greeting", str(error))

    def test_pull_is_get(self):
        prompt, call = self.one(lambda c: c.prompts.pull("greeting", tag="prod"), json_reply(answer(V2)))
        self.assertEqual(call["path"], ROOT + "/prompts/greeting/tags/prod")

    def test_a_prompt_with_no_versions_is_a_not_found_error(self):
        server = self.fixture([json_reply(versions())])
        self.error(lambda: self.client(server).prompts.get("greeting"), "prompt_not_found", 404)

    def test_pin_conflicts_and_bad_ids_are_refused_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        self.error(lambda: client.prompts.get("greeting", version="pv_1", tag="prod"), "invalid_request")
        self.error(lambda: client.prompts.get("greeting", version=0), "invalid_request")
        self.error(lambda: client.prompts.get("greeting", version=True), "invalid_request")
        for bad in (None, "", 1, ".", "..", "a\ud800", b"x", "x" * 201):
            self.error(lambda: client.prompts.get(bad), "invalid_request")
            self.error(lambda: client.prompts.push(bad, "t"), "invalid_request")
        self.error(lambda: client.prompts.get("greeting", tag="Bad Tag"), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_push_reads_the_newest_version_sends_the_next_one_on_top_of_it_and_finds_the_variables(self):
        template = "Hi {{ name }}, {{name}} and {{city}}"
        server = self.fixture([json_reply(versions(V3, V2)), json_reply(answer(version(4, template), True), 201)])
        prompt = self.client(server).prompts.push("greeting", template, tags=["draft"])
        self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                         [("GET", ROOT + "/prompts/greeting/versions?limit=1"), ("POST", ROOT + "/prompts/greeting/versions")])
        self.assertEqual(server.calls[1]["body"], {"name": "greeting", "role": "template", "template": template, "tags": ["draft"],
                                                   "previousVersionId": "pv_3",
                                                   "variables": [{"name": "name", "type": "string", "required": True},
                                                                 {"name": "city", "type": "string", "required": True}]})
        self.assertEqual(server.calls[1]["headers"].get("content-type"), "application/json")
        self.assertIs(prompt.created, True)

    def test_push_of_a_prompt_that_does_not_exist_yet_sends_the_first_version_without_a_previous_one(self):
        missing = {"error": {"code": "prompt_not_found", "message": "No prompt has this id."}}
        server = self.fixture([json_reply(missing, 404), json_reply(answer(V1, True), 201)])
        self.client(server).prompts.push("greeting", "Hello {{name}}")
        self.assertEqual(len(server.calls), 2)
        self.assertNotIn("previousVersionId", server.calls[1]["body"])
        refused = self.fixture([json_reply({"error": {"code": "forbidden", "message": "no"}}, 403)])
        self.error(lambda: self.client(refused).prompts.push("greeting", "x"), "forbidden", 403)
        self.assertEqual(len(refused.calls), 1)

    def test_push_passes_the_given_fields_through_without_a_read_and_create_is_push(self):
        given = {"name": "Greeting", "role": "system", "model": "m", "label": "v2", "previous_version_id": "pv_3", "metadata": {"a": 1},
                 "variables": [{"name": "who", "type": "string", "required": False, "defaultValue": "x"}]}
        _, call = self.one(lambda c: c.prompts.create("greeting", "Hi {{who}}", **given), json_reply(answer(V1, False)))
        self.assertEqual(call["body"], {"name": "Greeting", "role": "system", "template": "Hi {{who}}", "model": "m", "label": "v2",
                                        "previousVersionId": "pv_3", "metadata": {"a": 1}, "variables": given["variables"]})
        # A prompt's first version: the read finds no prompt, so the push sends no previousVersionId.
        missing = json_reply({"error": {"code": "prompt_not_found", "message": "No prompt greeting."}}, 404)
        server = self.fixture([missing, json_reply(answer(V1, True), 201)])
        self.client(server).prompts.push("greeting", "Hi", previous_version_id=None)
        self.assertEqual(len(server.calls), 2)
        self.assertNotIn("previousVersionId", server.calls[1]["body"])

    def test_tag_moves_a_pointer_and_untag_removes_it(self):
        reply = {"protocol": PROTOCOL, "promptId": "greeting", "tag": "prod", "versionId": "pv_3"}
        result, call = self.one(lambda c: c.prompts.tag("greeting", "prod", "pv_3"), json_reply(reply))
        self.assertEqual((call["method"], call["path"], call["body"]), ("PUT", ROOT + "/prompts/greeting/tags/prod", {"versionId": "pv_3"}))
        self.assertEqual(result, reply)
        gone = {"protocol": PROTOCOL, "promptId": "greeting", "tag": "prod", "deleted": True}
        result, call = self.one(lambda c: c.prompts.untag("greeting", "prod"), json_reply(gone))
        self.assertEqual((call["method"], call["path"], call["has_body"]), ("DELETE", ROOT + "/prompts/greeting/tags/prod", False))

    def test_tags_preserves_the_server_order_and_pointer_fields(self):
        payload = {"protocol": PROTOCOL, "promptId": "greeting", "tags": [
            {"tag": "beta", "versionId": "pv_2", "updatedAt": "2026-11-20T00:00:01.000Z"},
            {"tag": "prod", "versionId": "pv_1", "updatedAt": "2026-11-20T00:00:00.000Z"},
        ]}
        result, call = self.one(lambda c: c.prompts.tags("greeting"), json_reply(payload))
        self.assertEqual(result, payload)
        self.assertEqual((call["method"], call["path"]), ("GET", ROOT + "/prompts/greeting/tags"))
        self.assertFalse(call["has_body"])

    def test_tags_returns_an_empty_list_for_a_prompt_without_tags(self):
        payload = {"protocol": PROTOCOL, "promptId": "untagged", "tags": []}
        result, call = self.one(lambda c: c.prompts.tags("untagged"), json_reply(payload))
        self.assertEqual(result, payload)
        self.assertEqual(call["path"], ROOT + "/prompts/untagged/tags")

    def test_tags_surfaces_the_404_and_the_server_text_for_an_unknown_prompt(self):
        server = self.fixture([json_reply({"error": {"code": "prompt_not_found", "message": "No prompt has this id."}}, 404)])
        error = self.error(lambda: self.client(server).prompts.tags("missing"), "prompt_not_found", 404)
        self.assertEqual(str(error), "GET /studio/v1/prompts/missing/tags was refused with 404 prompt_not_found: No prompt has this id.")

    def test_tags_encodes_the_prompt_id_as_one_path_segment(self):
        prompt_id = "team/a? b"
        payload = {"protocol": PROTOCOL, "promptId": prompt_id, "tags": []}
        result, call = self.one(lambda c: c.prompts.tags(prompt_id), json_reply(payload))
        self.assertEqual(result, payload)
        self.assertEqual((call["method"], call["path"]), ("GET", ROOT + "/prompts/team%2Fa%3F%20b/tags"))

    def test_versions_lists_a_prompts_history(self):
        page = versions(V3, V2)
        result, call = self.one(lambda c: c.prompts.versions("greeting", limit=2), json_reply(page))
        self.assertEqual(result, page)
        self.assertEqual(call["path"], ROOT + "/prompts/greeting/versions?limit=2")

    def test_a_push_that_loses_a_race_says_to_pull_re_apply_and_push_again(self):
        conflict = json_reply({"error": {"code": "version_conflict", "message": "previousVersionId is not the latest version of this prompt; nothing was written.",
                                         "details": {"latestVersionId": "pv_9"}}}, 409)
        server = self.fixture([json_reply(versions(V3)), conflict])
        with self.assertRaises(importlib.import_module("omega_client").ConflictError) as caught:
            self.client(server).prompts.push("greeting", "Hello {{name}}")
        error = caught.exception
        self.assertEqual((error.status, error.code, error.details), (409, "version_conflict", {"latestVersionId": "pv_9"}))
        self.assertIn("pv_9", str(error))
        self.assertIn("prompts.get()", str(error))
        self.assertIn("push again", str(error))
        self.masked(error)

    def test_a_non_ascii_placeholder_stays_text_as_in_the_typescript_client(self):
        module = importlib.import_module("omega_client")
        plain = version(1, "Hi {{café}} and {{name}}", variables=[])
        self.assertEqual(module.compile_prompt(plain, {"name": "Ada"}), "Hi {{café}} and Ada")

    def test_a_template_of_only_whitespace_is_refused_before_any_request(self):
        server = self.fixture([])
        client = self.client(server)
        for blank in ("   ", "\n\t "):
            with self.assertRaises(importlib.import_module("omega_client").RemoteAgentError) as caught:
                client.prompts.push("greeting", blank)
            self.assertEqual(caught.exception.code, "invalid_request")
        self.assertEqual(server.calls, [])

    def test_a_placeholder_pads_with_the_same_whitespace_as_the_typescript_client(self):
        module = importlib.import_module("omega_client")
        padded = version(1, "A{{ name }}B{{\tname\t}}C{{\u00a0name\u00a0}}D", variables=[])
        self.assertEqual(module.compile_prompt(padded, {"name": "x"}), "AxBxCxD")

    def test_a_blank_template_is_one_the_server_refuses_as_blank_as_in_the_typescript_client(self):
        server = self.fixture([])
        client = self.client(server)
        for blank in ("\ufeff", "\u00a0\u3000", " \u2028 "):
            with self.assertRaises(importlib.import_module("omega_client").RemoteAgentError) as caught:
                client.prompts.push("greeting", blank)
            self.assertEqual(caught.exception.code, "invalid_request")
        self.assertEqual(server.calls, [])
        for kept in ("\x1c", "\x85"):
            _, call = self.one(lambda c: c.prompts.push("greeting", kept, previous_version_id="pv_1"), json_reply(answer(V1, True)))
            self.assertEqual(call["body"]["template"], kept)

    def test_compile_fills_variables_applies_defaults_and_coerces_by_type(self):
        item = version(1, "{{name}} is {{age}} ({{ok}}) {{data}}", variables=[
            {"name": "name", "type": "string", "required": True}, {"name": "age", "type": "number", "required": True},
            {"name": "ok", "type": "boolean", "required": False, "defaultValue": True}, {"name": "data", "type": "json", "required": False}])
        prompt, _ = self.one(lambda c: c.prompts.get("greeting", version="pv_1"), json_reply(answer(item)))
        self.assertEqual(prompt.compile({"name": "Ada", "age": "36", "data": {"b": 1, "a": 2}}), 'Ada is 36 (true) {"a":2,"b":1}')
        self.assertEqual(prompt.compile(name="Ada", age=36, ok="false"), "Ada is 36 (false) ")

    def test_compile_names_every_missing_required_variable(self):
        prompt, _ = self.one(lambda c: c.prompts.get("greeting", version="pv_1"), json_reply(answer(V1)))
        module = importlib.import_module("omega_client")
        with self.assertRaises(module.PromptCompileError) as caught:
            prompt.compile()
        self.assertEqual(caught.exception.missing, ["name"])
        self.assertIn("name", str(caught.exception))
        with self.assertRaises(module.PromptCompileError) as caught:
            version_item = version(1, "{{a}} {{b}}", variables=[{"name": "a", "type": "string", "required": True}, {"name": "b", "type": "string", "required": True}])
            module.compile_prompt(version_item, {})
        self.assertEqual(caught.exception.missing, ["a", "b"])
        with self.assertRaises(module.PromptCompileError):
            module.compile_prompt(version(1, "{{n}}", variables=[{"name": "n", "type": "number", "required": True}]), {"n": "x"})

    def test_a_placeholder_the_version_does_not_declare_is_required(self):
        module = importlib.import_module("omega_client")
        with self.assertRaises(module.PromptCompileError) as caught:
            module.compile_prompt(version(1, "{{ghost}}", variables=[]), {})
        self.assertEqual(caught.exception.missing, ["ghost"])
        self.assertEqual(module.compile_prompt(version(1, "{{ghost}}", variables=[]), {"ghost": "boo"}), "boo")

    def test_a_previous_version_id_of_none_is_not_given_and_the_push_builds_on_the_newest(self):
        server = self.fixture([json_reply(versions(V3)), json_reply(answer(version(4), created=True), 201)])
        module = importlib.import_module("omega_client")
        try:
            prompt = self.client(server).prompts.push("greeting", "Hello {{name}}.", previous_version_id=None)
        except module.RemoteAgentError:
            prompt = None
        self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                         [("GET", ROOT + "/prompts/greeting/versions?limit=1"), ("POST", ROOT + "/prompts/greeting/versions")])
        self.assertEqual(server.calls[1]["body"]["previousVersionId"], "pv_3")
        self.assertEqual(prompt and prompt["version"], 4)

    def test_a_refused_token_names_the_request_and_next_step_as_the_typescript_client_does(self):
        cases = ((lambda c: c.prompts.list(), "GET", "/studio/v1/prompts"),
                 (lambda c: c.prompts.versions("greeting"), "GET", "/studio/v1/prompts/greeting/versions"),
                 (lambda c: c.prompts.push("greeting", "x", previous_version_id="pv_3"), "POST", "/studio/v1/prompts/greeting/versions"))
        for operation, method, path in cases:
            server = self.fixture([json_reply({"error": {"code": "unauthorized", "message": "Refused " + _helpers.TOKEN}}, 401)])
            with self.assertRaises(importlib.import_module("omega_client").AuthenticationError) as caught:
                operation(self.client(server))
            self.assertEqual((caught.exception.status, caught.exception.code), (401, "unauthorized"))
            self.assertIn(f"The agent server refused the token for {method} {path} (401 unauthorized). "
                          "Pass the bearer token this server was started with", str(caught.exception))
            self.masked(caught.exception)

    def test_a_refused_request_says_what_the_typescript_client_says_with_the_servers_text(self):
        secret = "The template contains an OpenAI API key marker (sk-\u2026); remove it and push again. Nothing was written."
        cases = ((lambda c: c.prompts.get("greeting", tag="prod"), "GET", "/studio/v1/prompts/greeting/tags/prod", 404, "version_not_found", "No version has this tag."),
                 (lambda c: c.prompts.get("greeting", version="pv_9"), "GET", "/studio/v1/prompts/greeting/versions/pv_9", 404, "version_not_found", "No such version."),
                 (lambda c: c.prompts.versions("greeting"), "GET", "/studio/v1/prompts/greeting/versions", 403, "forbidden", "This token may not read prompts."),
                 (lambda c: c.prompts.push("greeting", "x", previous_version_id="pv_3"), "POST", "/studio/v1/prompts/greeting/versions", 422, "secret_in_prompt", secret),
                 (lambda c: c.prompts.untag("greeting", "prod"), "DELETE", "/studio/v1/prompts/greeting/tags/prod", 404, "prompt_not_found", "No prompt has this id."))
        for operation, method, path, status, code, said in cases:
            server = self.fixture([json_reply({"error": {"code": code, "message": said}}, status)])
            with self.assertRaises(self.error_type) as caught:
                operation(self.client(server))
            self.assertEqual((caught.exception.status, caught.exception.code), (status, code))
            self.assertEqual(str(caught.exception), f"{method} {path} was refused with {status} {code}: {said}")
            self.assertEqual(caught.exception.response.status_code, status)

    def test_a_refused_request_without_the_servers_text_ends_after_the_code(self):
        server = self.fixture([json_reply({"error": {"code": "prompt_not_found"}}, 404)])
        with self.assertRaises(self.error_type) as caught:
            self.client(server).prompts.tag("greeting", "prod", "pv_1")
        self.assertEqual(str(caught.exception), "PUT /studio/v1/prompts/greeting/tags/prod was refused with 404 prompt_not_found.")

    def test_server_refusals_map_to_typed_errors_with_a_next_step_and_no_token(self):
        operations = (lambda c: c.prompts.list(), lambda c: c.prompts.get("greeting"), lambda c: c.prompts.push("greeting", "x"),
                      lambda c: c.prompts.tag("greeting", "prod", "pv_1"), lambda c: c.prompts.untag("greeting", "prod"))
        types = {401: "AuthenticationError", 403: "PermissionDeniedError", 404: "NotFoundError"}
        module = importlib.import_module("omega_client")
        for index, operation in enumerate(operations):
            for status, code in ((401, "unauthorized"), (403, "forbidden"), (404, "prompt_not_found")):
                refusal = json_reply({"error": {"code": code, "message": "Refused " + _helpers.TOKEN}}, status)
                server = self.fixture([refusal, refusal, json_reply(LIST)])
                client = self.client(server)
                with self.assertRaises(getattr(module, types[status])) as caught:
                    operation(client)
                self.assertEqual((caught.exception.status, caught.exception.code), (status, code))
                self.masked(caught.exception)
                # A push that finds no prompt to build on goes on to write the first version; that write is the refused call.
                self.assertEqual(len(server.calls), 2 if index == 2 and status == 404 else 1)


def new_suite():
    return unittest.TestSuite(PromptContracts(name) for name in sorted(PromptContracts.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser()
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

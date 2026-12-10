#!/usr/bin/env python3
"""Official Berkeley Function-Calling Leaderboard AST grader, invoked as a subprocess.

This is a thin shim over the OFFICIAL BFCL grading code from the pinned gorilla
checkout -- it is not a reimplementation. It:

  1. decodes the model's textual final answer with the official
     ``bfcl_eval.model_handler.utils.default_decode_ast_prompting`` +
     ``is_function_calling_format_output``; and
  2. grades the decoded call(s) against the possible-answer ground truth with the
     official ``bfcl_eval.eval_checker.ast_eval.ast_checker.ast_checker``.

The only thing stubbed is ``bfcl_eval.constants.model_config.MODEL_CONFIG_MAPPING``:
importing the real one pulls in every provider handler (anthropic/openai/google/...
API clients) that are irrelevant to AST grading and not installed. The stub maps
the synthetic prompting model name to ``underscore_to_dot = False``, which is the
exact official behaviour for a prompting model that emits function names verbatim
(the interface this adapter presents). No grading logic is stubbed.

The shim -- not the Node side -- is the sole reader of the possible-answer files
and the sole authority for the content hash, so ground-truth values never enter
the Node process, corpus records, or any public artifact.

Modes (argv[1]):
  manifest : stdin {bfclRoot, categories:[...]} ->
             stdout {ok, categories:{cat:{sourceId:contentSha256,...}}}
  grade    : stdin {bfclRoot, category, sourceId, answer, modelName,
                    lockedContentSha256?} ->
             stdout {ok, valid, errorType, contentSha256, driftOk, decodePreview}

Every failure path prints {"ok": false, "error": ...} and exits non-zero so the
caller fails closed; a pass is never fabricated.
"""
import hashlib
import json
import os
import sys
import types

MODEL_NAME_DEFAULT = "omega-prompting"


def _fail(message):
    sys.stdout.write(json.dumps({"ok": False, "error": str(message)}))
    sys.stdout.flush()
    sys.exit(1)


def _install_model_config_stub(model_name):
    """Faithful no-op name conversion for a literal-name prompting model."""
    module = types.ModuleType("bfcl_eval.constants.model_config")
    module.MODEL_CONFIG_MAPPING = {
        # ast_checker.convert_func_name reads .underscore_to_dot; False == verbatim.
        model_name.replace("_", "/"): types.SimpleNamespace(underscore_to_dot=False),
    }
    sys.modules["bfcl_eval.constants.model_config"] = module


def _load_official(bfcl_root, model_name):
    if not os.path.isdir(bfcl_root):
        _fail("bfclRoot does not exist: %s" % bfcl_root)
    if bfcl_root not in sys.path:
        sys.path.insert(0, bfcl_root)
    _install_model_config_stub(model_name)
    try:
        from bfcl_eval.constants.enums import Language, ReturnFormat
        from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker
        from bfcl_eval.model_handler.utils import (
            default_decode_ast_prompting,
            is_function_calling_format_output,
        )
        from bfcl_eval.utils import is_java, is_js
    except Exception as error:  # noqa: BLE001 - surface the exact missing prerequisite
        _fail(
            "could not import the official BFCL checker from %s "
            "(is the pinned checkout present and the grading venv installed?): %s: %s"
            % (bfcl_root, type(error).__name__, error)
        )
    return {
        "Language": Language,
        "ReturnFormat": ReturnFormat,
        "ast_checker": ast_checker,
        "decode": default_decode_ast_prompting,
        "is_fc_format": is_function_calling_format_output,
        "is_java": is_java,
        "is_js": is_js,
    }


def _language_for(api, category):
    if api["is_js"](category):
        return api["Language"].JAVASCRIPT, api["ReturnFormat"].JAVASCRIPT
    if api["is_java"](category):
        return api["Language"].JAVA, api["ReturnFormat"].JAVA
    return api["Language"].PYTHON, api["ReturnFormat"].PYTHON


def _canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def _data_paths(bfcl_root, category):
    data = os.path.join(bfcl_root, "bfcl_eval", "data")
    return (
        os.path.join(data, "BFCL_v4_%s.json" % category),
        os.path.join(data, "possible_answer", "BFCL_v4_%s.json" % category),
    )


def _load_jsonl(path):
    if not os.path.isfile(path):
        raise FileNotFoundError("missing BFCL data file: %s" % path)
    rows = {}
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            entry = json.loads(line)
            rows[entry["id"]] = entry
    return rows


def _content_sha256(question_entry, possible_answer_entry):
    material = _canonical(question_entry) + "\x00" + _canonical(possible_answer_entry)
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def _mode_manifest(request):
    bfcl_root = request["bfclRoot"]
    categories = request.get("categories") or []
    out = {}
    for category in categories:
        question_path, answer_path = _data_paths(bfcl_root, category)
        questions = _load_jsonl(question_path)
        answers = _load_jsonl(answer_path)
        hashes = {}
        for source_id, question_entry in questions.items():
            answer_entry = answers.get(source_id)
            if answer_entry is None:
                raise KeyError("%s: no possible_answer for id %s" % (category, source_id))
            hashes[source_id] = _content_sha256(question_entry, answer_entry)
        out[category] = hashes
    sys.stdout.write(json.dumps({"ok": True, "categories": out}))


def _mode_grade(request):
    bfcl_root = request["bfclRoot"]
    category = request["category"]
    source_id = request["sourceId"]
    answer = request.get("answer")
    model_name = request.get("modelName") or MODEL_NAME_DEFAULT
    locked = request.get("lockedContentSha256")

    api = _load_official(bfcl_root, model_name)
    question_path, answer_path = _data_paths(bfcl_root, category)
    question_entry = _load_jsonl(question_path).get(source_id)
    answer_entry = _load_jsonl(answer_path).get(source_id)
    if question_entry is None or answer_entry is None:
        _fail("no BFCL task %s in category %s" % (source_id, category))

    content_sha256 = _content_sha256(question_entry, answer_entry)
    drift_ok = locked is None or locked == content_sha256
    if not drift_ok:
        sys.stdout.write(json.dumps({
            "ok": True,
            "valid": False,
            "errorType": "material_drift",
            "contentSha256": content_sha256,
            "driftOk": False,
            "decodePreview": "",
        }))
        return

    language, return_format = _language_for(api, category)
    func_description = question_entry["function"]
    ground_truth = answer_entry["ground_truth"]

    if not isinstance(answer, str) or answer.strip() == "":
        sys.stdout.write(json.dumps({
            "ok": True,
            "valid": False,
            "errorType": "empty_answer",
            "contentSha256": content_sha256,
            "driftOk": True,
            "decodePreview": "",
        }))
        return

    try:
        decoded = api["decode"](answer, return_format, False)
    except Exception as error:  # noqa: BLE001 - official decoder failure == invalid
        sys.stdout.write(json.dumps({
            "ok": True,
            "valid": False,
            "errorType": "ast_decoder:decoder_failed",
            "contentSha256": content_sha256,
            "driftOk": True,
            "decodePreview": ("%s: %s" % (type(error).__name__, error))[:400],
        }))
        return

    if not api["is_fc_format"](decoded):
        sys.stdout.write(json.dumps({
            "ok": True,
            "valid": False,
            "errorType": "ast_decoder:decoder_wrong_output_format",
            "contentSha256": content_sha256,
            "driftOk": True,
            "decodePreview": str(decoded)[:400],
        }))
        return

    checker_result = api["ast_checker"](
        func_description,
        decoded,
        ground_truth,
        language,
        # format_sensitivity is out of scope; all in-scope categories pass through verbatim.
        category,
        model_name,
    )
    sys.stdout.write(json.dumps({
        "ok": True,
        "valid": bool(checker_result.get("valid")),
        "errorType": checker_result.get("error_type"),
        "contentSha256": content_sha256,
        "driftOk": True,
        # decoded is the MODEL's own call, never ground truth; safe + truncated.
        "decodePreview": str(decoded)[:400],
    }))


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        request = json.loads(sys.stdin.read() or "{}")
    except Exception as error:  # noqa: BLE001
        _fail("invalid request JSON: %s" % error)
    try:
        if mode == "manifest":
            _mode_manifest(request)
        elif mode == "grade":
            _mode_grade(request)
        else:
            _fail("unknown mode: %r (expected 'manifest' or 'grade')" % mode)
    except SystemExit:
        raise
    except Exception as error:  # noqa: BLE001 - never fabricate a pass
        _fail("%s: %s" % (type(error).__name__, error))
    sys.stdout.flush()


if __name__ == "__main__":
    main()

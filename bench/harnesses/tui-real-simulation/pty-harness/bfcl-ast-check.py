#!/usr/bin/env python3
"""BFCL official-checker shim: a thin subprocess boundary around the pinned
gorilla/berkeley-function-call-leaderboard checkout. One concern: route a raw
model answer (or an operator-side request) through the OFFICIAL bfcl_eval
code paths and print one JSON line. No checking logic is reimplemented here;
every decode/format/grade decision is delegated to bfcl_eval functions, the
same ones eval_runner.py::ast_file_runner / relevance_file_runner call.

Modes (JSON on stdin, one JSON object on stdout):
  {"mode":"probe"}
      -> {"ok":true, "checkout":..., "categories":{...counts...}}
  {"mode":"prompts","testCategory":"simple_python"}
      -> {"ok":true, "entries":[{"sourceId","turnMessages","systemPrompt","functionCount"}]}
         (uses the OFFICIAL generation-side prompt: load_dataset_entry with
         language-specific hints + system_prompt_pre_processing_chat_model)
  {"mode":"check","testCategory":...,"sourceId":...,"modelResultRaw":"[f(a=1)]"}
      -> {"ok":true,"valid":bool,"errorType":str|null,"decodedCallCount":int|null}
         (never echoes ground-truth values)
  {"mode":"gold","testCategory":...,"sourceId":...}
      -> flag-gated by the caller; synthesizes a call string from the official
         possible-answer entry (python-language categories only) and routes it
         through the exact "check" path. Prints pass/fail only, never the
         synthesized call or ground-truth values.

Environment:
  BFCL_CHECKOUT  absolute path to .../gorilla/berkeley-function-call-leaderboard
                 (prepended to sys.path so the pinned checkout wins).
"""

import json
import os
import sys


AST_CATEGORIES = {
    "simple_python": "python",
    "simple_java": "java",
    "simple_javascript": "javascript",
    "multiple": "python",
    "parallel": "python",
    "parallel_multiple": "python",
    "live_simple": "python",
    "live_multiple": "python",
    "live_parallel": "python",
    "live_parallel_multiple": "python",
}
RELEVANCE_CATEGORIES = {
    "irrelevance": "python",
    "live_irrelevance": "python",
    "live_relevance": "python",
}
ALL_CATEGORIES = {**AST_CATEGORIES, **RELEVANCE_CATEGORIES}

# A prompting-mode (non-FC) entry in the official MODEL_CONFIG_MAPPING with
# underscore_to_dot=False, so convert_func_name never rewrites dotted names.
CHECKER_MODEL_NAME = "claude-opus-4-5-20251101"


def fail(message):
    print(json.dumps({"ok": False, "error": str(message)[:2000]}))
    sys.exit(1)


def import_bfcl():
    checkout = os.environ.get("BFCL_CHECKOUT", "").strip()
    if checkout:
        if not os.path.isdir(os.path.join(checkout, "bfcl_eval")):
            fail(f"BFCL_CHECKOUT does not contain bfcl_eval: {checkout}")
        sys.path.insert(0, checkout)
    try:
        import bfcl_eval  # noqa: F401
    except Exception as error:  # pragma: no cover - environment failure path
        fail(f"cannot import bfcl_eval (is the bfcl venv provisioned?): {error}")


def language_enum(test_category):
    from bfcl_eval.constants.enums import Language

    if ALL_CATEGORIES[test_category] == "java":
        return Language.JAVA
    if ALL_CATEGORIES[test_category] == "javascript":
        return Language.JAVASCRIPT
    return Language.PYTHON


def return_format_enum(test_category):
    from bfcl_eval.constants.enums import ReturnFormat

    if ALL_CATEGORIES[test_category] == "java":
        return ReturnFormat.JAVA
    if ALL_CATEGORIES[test_category] == "javascript":
        return ReturnFormat.JAVASCRIPT
    return ReturnFormat.PYTHON


def load_entry(test_category, source_id):
    from bfcl_eval.utils import load_dataset_entry

    entries = load_dataset_entry(
        test_category, include_prereq=False, include_language_specific_hint=False
    )
    for entry in entries:
        if entry["id"] == source_id:
            return entry
    fail(f"no {test_category} entry with id {source_id}")


def load_ground_truth(test_category, source_id):
    from bfcl_eval.utils import load_ground_truth_entry

    for entry in load_ground_truth_entry(test_category):
        if entry["id"] == source_id:
            return entry["ground_truth"]
    fail(f"no {test_category} possible-answer entry with id {source_id}")


def check_relevance(test_category, model_result_raw):
    """Mirror eval_runner._evaluate_single_relevance_entry exactly."""
    from bfcl_eval.constants.enums import ReturnFormat
    from bfcl_eval.model_handler.utils import default_decode_ast_prompting
    from bfcl_eval.utils import is_empty_output

    contain_func_call = False
    error_type = None
    try:
        decoded = default_decode_ast_prompting(
            model_result_raw, ReturnFormat.PYTHON, has_tool_call_tag=False
        )
        contain_func_call = True
        if is_empty_output(decoded):
            contain_func_call = False
    except Exception:
        contain_func_call = False

    if "irrelevance" in test_category:
        valid = not contain_func_call
        if not valid:
            error_type = "irrelevance_error:decoder_success"
    else:
        valid = contain_func_call
        if not valid:
            error_type = "relevance_error:decoder_failed"
    return {
        "ok": True,
        "valid": valid,
        "checkerFamily": "relevance",
        "errorType": error_type,
        "decodedCallCount": None,
    }


def check_ast(test_category, source_id, model_result_raw):
    """Mirror eval_runner._evaluate_single_ast_entry exactly (prompting decode)."""
    from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker
    from bfcl_eval.model_handler.utils import default_decode_ast_prompting
    from bfcl_eval.utils import is_function_calling_format_output

    entry = load_entry(test_category, source_id)
    ground_truth = load_ground_truth(test_category, source_id)

    try:
        decoded = default_decode_ast_prompting(
            model_result_raw, return_format_enum(test_category), has_tool_call_tag=False
        )
    except Exception:
        return {
            "ok": True,
            "valid": False,
            "checkerFamily": "ast",
            "errorType": "ast_decoder:decoder_failed",
            "decodedCallCount": None,
        }

    if not is_function_calling_format_output(decoded):
        return {
            "ok": True,
            "valid": False,
            "checkerFamily": "ast",
            "errorType": "ast_decoder:decoder_wrong_output_format",
            "decodedCallCount": None,
        }

    result = ast_checker(
        entry["function"],
        decoded,
        ground_truth,
        language_enum(test_category),
        test_category,
        CHECKER_MODEL_NAME,
    )
    return {
        "ok": True,
        "valid": result.get("valid") is True,
        "checkerFamily": "ast",
        # error_type only (a short taxonomy label); error strings can quote
        # expected parameter values, so they never leave this process.
        "errorType": None if result.get("valid") is True else str(result.get("error_type", "unknown")),
        "decodedCallCount": len(decoded),
    }


def mode_check(request):
    test_category = request.get("testCategory")
    if test_category not in ALL_CATEGORIES:
        fail(f"unsupported BFCL test category: {test_category}")
    raw = request.get("modelResultRaw")
    if not isinstance(raw, str) or len(raw.strip()) == 0:
        fail("modelResultRaw must be a non-empty string")
    if test_category in RELEVANCE_CATEGORIES:
        # The official relevance runner never consults ground truth, but the
        # entry must exist so a bad sourceId cannot silently grade against
        # nothing.
        load_entry(test_category, request.get("sourceId"))
        return check_relevance(test_category, raw)
    return check_ast(test_category, request.get("sourceId"), raw)


def synthesize_gold_call(ground_truth):
    """Operator-side only: derive one concrete call string from the official
    possible-answer alternatives (first non-optional alternative per param)."""

    def pick(alternatives):
        if not isinstance(alternatives, list) or len(alternatives) == 0:
            raise ValueError("possible-answer alternatives must be a non-empty list")
        for candidate in alternatives:
            if candidate == "":
                continue
            if isinstance(candidate, dict):
                return {key: pick(value) if isinstance(value, list) else value for key, value in candidate.items()}
            return candidate
        raise ValueError("all alternatives optional")

    calls = []
    for call in ground_truth:
        (name, params), = call.items()
        rendered = []
        for param, alternatives in params.items():
            if isinstance(alternatives, list) and "" in alternatives:
                continue  # optional parameter: omit
            rendered.append(f"{param}={pick(alternatives)!r}")
        calls.append(f"{name}({', '.join(rendered)})")
    return "[" + ", ".join(calls) + "]"


def mode_gold(request):
    test_category = request.get("testCategory")
    if test_category not in AST_CATEGORIES:
        fail(f"gold self-check supports AST categories only, got: {test_category}")
    if AST_CATEGORIES[test_category] != "python":
        fail(f"gold self-check synthesizes python-syntax calls only, got: {test_category}")
    source_id = request.get("sourceId")
    ground_truth = load_ground_truth(test_category, source_id)
    try:
        gold_call = synthesize_gold_call(ground_truth)
    except Exception as error:
        print(json.dumps({
            "ok": True,
            "synthesized": False,
            "valid": None,
            "reason": f"could not synthesize a concrete call: {type(error).__name__}",
        }))
        return None
    result = check_ast(test_category, source_id, gold_call)
    result["synthesized"] = True
    return result


def mode_prompts(request):
    import copy

    from bfcl_eval.model_handler.utils import system_prompt_pre_processing_chat_model
    from bfcl_eval.utils import load_dataset_entry

    test_category = request.get("testCategory")
    if test_category not in ALL_CATEGORIES:
        fail(f"unsupported BFCL test category: {test_category}")
    entries = load_dataset_entry(
        test_category, include_prereq=False, include_language_specific_hint=True
    )
    out = []
    for entry in entries:
        if len(entry["question"]) != 1:
            fail(f"entry {entry['id']} is not single-turn")
        messages = system_prompt_pre_processing_chat_model(
            copy.deepcopy(entry["question"][0]), entry["function"], entry["id"]
        )
        out.append({
            "sourceId": entry["id"],
            "systemPrompt": messages[0]["content"],
            "turnMessages": [
                {"role": message["role"], "content": message["content"]}
                for message in messages[1:]
            ],
            "functionCount": len(entry["function"]),
        })
    return {"ok": True, "testCategory": test_category, "entries": out}


def mode_probe():
    from bfcl_eval.utils import load_dataset_entry

    counts = {}
    for category in sorted(ALL_CATEGORIES):
        counts[category] = len(
            load_dataset_entry(category, include_prereq=False, include_language_specific_hint=False)
        )
    return {
        "ok": True,
        "checkout": os.environ.get("BFCL_CHECKOUT", "") or "venv-resolved",
        "checkerModelName": CHECKER_MODEL_NAME,
        "categories": counts,
    }


def main():
    try:
        request = json.loads(sys.stdin.read() or "{}")
    except json.JSONDecodeError as error:
        fail(f"stdin is not JSON: {error}")
    import_bfcl()
    mode = request.get("mode")
    if mode == "probe":
        result = mode_probe()
    elif mode == "prompts":
        result = mode_prompts(request)
    elif mode == "check":
        result = mode_check(request)
    elif mode == "gold":
        result = mode_gold(request)
    else:
        fail(f"unsupported mode: {mode}")
        return
    if result is not None:
        print(json.dumps(result))


if __name__ == "__main__":
    main()

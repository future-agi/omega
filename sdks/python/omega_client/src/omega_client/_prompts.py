"""The prompt library of a deployed agent (studio-prompt/1): list, read, push and tag versions of a prompt, and fill a
version's ``{{variables}}`` locally. A version is not changed once written; a tag (such as ``prod``) points to one."""
import json
import math
import re
from typing import Any, Dict, List, Optional

from . import RemoteAgentError

# The whitespace of JavaScript's \s and String.prototype.trim: the set the TypeScript client pads placeholders with and
# the server strips to find a blank template, so both clients fill and refuse the same templates.
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680" + "".join(chr(code) for code in range(0x2000, 0x200B)) + "\u2028\u2029\u202f\u205f\u3000\ufeff"
_PAD = "[" + re.escape(_JS_SPACE) + "]*"
_PLACEHOLDER = re.compile(r"\{\{" + _PAD + r"([a-zA-Z_][a-zA-Z0-9_.-]*)" + _PAD + r"\}\}")
_TAG = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}\Z")
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f  ]")
_ID_MAX = 200
_MISSING = object()


class PromptCompileError(ValueError):
    """``compile`` was given values that do not fit the template. ``missing`` names each required variable with no value."""

    def __init__(self, message: str, missing: Optional[List[str]] = None):
        super().__init__(message)
        self.missing = list(missing or [])


def _blank(value: str) -> bool:
    return value.strip(_JS_SPACE) == ""


def _placeholders(template: str) -> List[str]:
    return list(dict.fromkeys(_PLACEHOLDER.findall(template)))


def _stable(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _stable(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [_stable(item) for item in value]
    return value


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if value is None or isinstance(value, (bool, int, float)):
        return "null" if value is None else ("true" if value is True else "false" if value is False else json.dumps(value))
    return json.dumps(_stable(value), separators=(",", ":"), ensure_ascii=False)


def _coerce(variable: Dict[str, Any], value: Any) -> Any:
    name, kind = variable["name"], variable.get("type", "string")
    if kind == "json":
        if isinstance(value, str):
            try:
                return json.loads(value)
            except ValueError:
                return value
        return value
    if kind == "string":
        if isinstance(value, (dict, list)):
            raise PromptCompileError(f"Prompt variable '{name}' must be a string, number or boolean.")
        return _text(value)
    if kind == "number":
        number = value if isinstance(value, (int, float)) and not isinstance(value, bool) else None
        if isinstance(value, str) and not _blank(value):
            try:
                number = float(value)
            except ValueError:
                number = None
        if number is None or not math.isfinite(number):
            raise PromptCompileError(f"Prompt variable '{name}' must be a number.")
        return int(number) if float(number).is_integer() else number
    if isinstance(value, bool):
        return value
    if isinstance(value, str) and value.lower() in ("true", "false"):
        return value.lower() == "true"
    raise PromptCompileError(f"Prompt variable '{name}' must be true or false.")


def compile_prompt(version: Dict[str, Any], values: Optional[Dict[str, Any]] = None) -> str:
    """Fill the ``{{variables}}`` of a version's template. A declared variable takes its value coerced to its type, or its
    default; a placeholder the version does not declare is a required string. Raises ``PromptCompileError`` naming every
    required variable left without a value."""
    values = values or {}
    template = version["template"]
    declared = {variable["name"] for variable in version.get("variables", [])}
    every = [dict(variable) for variable in version.get("variables", [])]
    every += [{"name": name, "type": "string", "required": True} for name in _placeholders(template) if name not in declared]
    filled: Dict[str, Any] = {}
    for variable in every:
        given = values.get(variable["name"])
        if given is not None:
            filled[variable["name"]] = _coerce(variable, given)
        elif "defaultValue" in variable:
            filled[variable["name"]] = variable["defaultValue"]
    missing = [variable["name"] for variable in every if variable.get("required") and variable["name"] not in filled]
    if missing:
        plural = len(missing) != 1
        raise PromptCompileError(f"Missing required prompt variable{'s' if plural else ''}: {', '.join(missing)}. "
                                 f"Pass {'values' if plural else 'a value'} to compile().", missing)
    return _PLACEHOLDER.sub(lambda match: "" if filled.get(match.group(1)) is None else _text(filled[match.group(1)]), template)


class Prompt(dict):
    """A version of a prompt: the dict the server sent, plus ``compile``. The result of a push also holds ``created``
    (False when the template matched the newest version), as a key and as an attribute."""
    @property
    def created(self) -> Optional[bool]:
        return self.get("created")

    def compile(self, values: Optional[Dict[str, Any]] = None, **named: Any) -> str:
        """The template with ``{{variables}}`` filled from ``values`` and keyword arguments."""
        return compile_prompt(self, {**(values or {}), **named})


def _wrap(version: Dict[str, Any], created: Optional[bool] = None) -> Prompt:
    prompt = Prompt(version)
    if created is not None:
        prompt["created"] = created
    return prompt


class _Prompts:
    """The prompt library; one request per call (a version number reads pages and stops at the version), not retried."""

    def __init__(self, client):
        self._c = client

    def _refuse(self, message):
        return self._c._error(None, "invalid_request", message)

    def _request(self, method: str, path: str, body=None):
        """Send the request and match the TypeScript client's wording for a refused token."""
        try:
            return self._c.request(method, path) if body is None else self._c.request(method, path, body)
        except RemoteAgentError as error:
            if error.status == 401:
                raise self._c._error(401, error.code, f"The agent server refused the token for {method} {path} (401 {error.code}). "
                                     "Pass the bearer token this server was started with: connect(url, token).", error.details) from error
            if not isinstance(error.status, int) or error.status < 400 or error.code == "redirect_refused":
                raise
            raise self._refused(method, path, error) from error

    def _refused(self, method: str, path: str, error: RemoteAgentError):
        """A refusal in the TypeScript client's form: the request, the status and code, then the server's own text when it sent one."""
        said = None
        try:
            body = error.response.json()
            said = body["error"]["message"]
        except (AttributeError, ValueError, KeyError, TypeError):
            pass
        text = f": {said}" if isinstance(said, str) else "."
        failure = self._c._error(error.status, error.code, f"{method} {path} was refused with {error.status} {error.code}{text}", error.details)
        if hasattr(error, "response"):
            failure.response = error.response
        return failure

    def _segment(self, value, what):
        if (not isinstance(value, str) or _blank(value) or _LONE_SURROGATE.search(value) or _CONTROL.search(value)):
            raise self._refuse(f"{what} is a nonblank string without control characters.")
        if value in (".", ".."):
            raise self._refuse(f"{what} cannot be a dot segment.")
        if len(value) > _ID_MAX:
            raise self._refuse(f"{what} is at most {_ID_MAX} characters.")
        from urllib.parse import quote
        return quote(value, safe="")

    def _tag(self, value):
        if not isinstance(value, str) or not _TAG.match(value):
            raise self._refuse("A tag is lowercase letters, digits, dots, dashes and underscores, 1 to 64 characters, starting with a letter or digit.")
        return value

    def _paging(self, limit=None, cursor=None, tag=None):
        from urllib.parse import urlencode
        params = []
        if limit is not None:
            if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
                raise self._refuse("limit is a whole number of at least 1.")
            params.append(("limit", limit))
        if cursor is not None:
            if not isinstance(cursor, str) or cursor == "":
                raise self._refuse("cursor is a string a previous page gave.")
            params.append(("cursor", cursor))
        if tag is not None:
            params.append(("tag", self._tag(tag)))
        return "?" + urlencode(params) if params else ""

    def _version(self, answer, path):
        version = answer.get("version") if isinstance(answer, dict) else None
        if not isinstance(version, dict) or not isinstance(version.get("template"), str) or not isinstance(version.get("variables"), list):
            raise self._c._error(None, "invalid_answer", f"{path} did not answer with a prompt version.")
        return version

    def list(self, *, tag: Optional[str] = None, limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        """The deployment's prompts, each with its newest version number and its tag pointers (``tags``: tag to version id);
        ``tag`` keeps those that have it."""
        return self._request("GET", "/studio/v1/prompts" + self._paging(limit, cursor, tag))

    def versions(self, prompt_id: str, *, limit: Optional[int] = None, cursor: Optional[str] = None) -> Dict[str, Any]:
        """A prompt's versions, newest first. Each one's ``tags`` are the tags given at push; ``list()`` shows where each tag
        pointer points."""
        path = "/studio/v1/prompts/" + self._segment(prompt_id, "A prompt id")
        return self._request("GET", path + "/versions" + self._paging(limit, cursor))

    def get(self, prompt_id: str, *, version=None, tag: Optional[str] = None) -> Prompt:
        """A version of a prompt: the newest, the one ``tag`` points to, or the one ``version`` names (a version id such as
        ``promptv_...``, or the version number 1, 2, ...). Its ``tags`` are the tags given at push; ``list()`` shows where each tag
        pointer points."""
        path = "/studio/v1/prompts/" + self._segment(prompt_id, "A prompt id")
        if version is not None and tag is not None:
            raise self._refuse("Give a version or a tag, not both.")
        if tag is not None:
            url = f"{path}/tags/{self._tag(tag)}"
            return _wrap(self._version(self._request("GET", url), url))
        if isinstance(version, str):
            url = f"{path}/versions/{self._segment(version, 'A version id')}"
            return _wrap(self._version(self._request("GET", url), url))
        if version is None:
            url = f"{path}/versions?limit=1"
            items = (self._request("GET", url) or {}).get("items") or []
            if not items:
                raise self._c._error(404, "prompt_not_found", f"Prompt {prompt_id} has no versions. Push one with prompts.push().")
            return _wrap(self._version({"version": items[0]}, url))
        if isinstance(version, bool) or not isinstance(version, int) or version < 1:
            raise self._refuse("version is a version id, or a version number of at least 1.")
        cursor = None
        while True:
            page = self._request("GET", f"{path}/versions?limit=200" + (f"&cursor={self._cursor(cursor)}" if cursor else ""))
            for item in page["items"]:
                if item.get("version") == version:
                    return _wrap(item)
            cursor = page.get("nextCursor")
            if cursor is None:
                raise self._c._error(404, "version_not_found", f"Prompt {prompt_id} has no version {version}. List its versions with prompts.versions().")

    @staticmethod
    def _cursor(cursor):
        from urllib.parse import quote
        return quote(cursor, safe="")

    def pull(self, prompt_id: str, *, version=None, tag: Optional[str] = None) -> Prompt:
        """``get``, under the LangSmith name."""
        return self.get(prompt_id, version=version, tag=tag)

    def push(self, prompt_id: str, template: str, *, name: Optional[str] = None, role: str = "template", variables=None,
             model: Optional[str] = None, label: Optional[str] = None, tags=None, metadata=None, previous_version_id=_MISSING) -> Prompt:
        """Write the next version of a prompt on top of its newest (one extra read unless ``previous_version_id`` is given;
        None for a first version). Without ``variables``, each ``{{name}}`` of the template is a required string.
        ``created`` on the result is False when the template matched the newest version."""
        path = "/studio/v1/prompts/" + self._segment(prompt_id, "A prompt id") + "/versions"
        if not isinstance(template, str) or _blank(template):
            raise self._refuse("A prompt template is a nonblank string.")
        body: Dict[str, Any] = {"name": prompt_id if name is None else name, "role": role, "template": template,
                                "variables": variables if variables is not None else
                                [{"name": item, "type": "string", "required": True} for item in _placeholders(template)]}
        for key, value in (("model", model), ("label", label), ("tags", tags), ("metadata", metadata)):
            if value is not None:
                body[key] = value
        if previous_version_id is None:  # None is not given, as in every other keyword here.
            previous_version_id = _MISSING
        if previous_version_id is _MISSING:
            # The server takes a push only on top of the newest version, so the newest is read first.
            try:
                items = (self._request("GET", path + "?limit=1") or {}).get("items") or []
                previous_version_id = items[0]["id"] if items else _MISSING
            except RemoteAgentError as error:
                if not (error.status == 404 and error.code == "prompt_not_found"):
                    raise
        if previous_version_id is not _MISSING:
            body["previousVersionId"] = previous_version_id
        try:
            answer = self._request("POST", path, body)
        except RemoteAgentError as error:
            if error.status == 409 and error.code == "version_conflict":
                details = error.details if isinstance(error.details, dict) else {}
                latest = details.get("latestVersionId")
                newest = f" (version id {latest})" if isinstance(latest, str) else ""
                raise self._c._error(409, "version_conflict", f"Another push wrote a newer version of prompt {prompt_id}{newest} first. "
                                     "Read the newest with prompts.get(), apply your change to it, and push again.", error.details) from error
            raise
        return _wrap(self._version(answer, path), answer.get("created") is True)

    def create(self, prompt_id: str, template: str, **options) -> Prompt:
        """``push``, under the Langfuse name."""
        return self.push(prompt_id, template, **options)

    def tags(self, prompt_id: str) -> Dict[str, Any]:
        """Return ``protocol``, ``promptId`` and ``tags``: the current pointers in tag order, each with
        ``tag``, ``versionId`` and ``updatedAt``. An untagged prompt has an empty list."""
        return self._request("GET", f"/studio/v1/prompts/{self._segment(prompt_id, 'A prompt id')}/tags")

    def tag(self, prompt_id: str, tag: str, version_id: str) -> Dict[str, Any]:
        """Point ``tag`` at a version, moving it when it exists."""
        path = f"/studio/v1/prompts/{self._segment(prompt_id, 'A prompt id')}/tags/{self._tag(tag)}"
        self._segment(version_id, "A version id")
        return self._request("PUT", path, {"versionId": version_id})

    def untag(self, prompt_id: str, tag: str) -> Dict[str, Any]:
        """Remove a tag; the version stays."""
        return self._request("DELETE", f"/studio/v1/prompts/{self._segment(prompt_id, 'A prompt id')}/tags/{self._tag(tag)}")

"""LangGraph's keyword form of assistants.create and assistants.update, as the preset requests this server takes.

One concern: map the keywords to a request body, or refuse a malformed one by name. Nothing here touches the network.
"""
from __future__ import annotations

# The server's rules for a new preset's id (its thread id rule) and for an entry id, as character checks.
_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"


def _is_preset_id(value):
    return (isinstance(value, str) and 1 <= len(value) <= 128 and value[0] not in ".-"
            and all(char in _ID_CHARS + "_:.-" for char in value))


def _is_entry_id(value):
    return (isinstance(value, str) and 1 <= len(value) <= 64 and value[0] in _ID_CHARS
            and all(char in _ID_CHARS + "_.-" for char in value))


def _check_context(context):
    if context is not None and not isinstance(context, dict):
        raise ValueError("context is a dict.")

# Settings an assistant version has of its own; they are set through config["configurable"] under the same names.
_LIFTED = ("model", "instructions", "tools", "nodes")


def preset_config(config, metadata, context=None):
    """The preset config for a LangGraph config and metadata; raise ValueError naming what is not supported."""
    if config is not None and not isinstance(config, dict):
        raise ValueError("config is a dict with an optional configurable.")
    extra = [key for key in (config or {}) if key != "configurable"]
    if extra:
        raise ValueError(f"config.{extra[0]} is not supported by this server; only config.configurable is.")
    configurable = (config or {}).get("configurable")
    if configurable is not None and not isinstance(configurable, dict):
        raise ValueError("config.configurable is a dict.")
    if metadata is not None and not isinstance(metadata, dict):
        raise ValueError("metadata is a dict.")
    result = {key: value for key, value in (configurable or {}).items() if key in _LIFTED}
    rest = {key: value for key, value in (configurable or {}).items() if key not in _LIFTED}
    if rest:
        result["configurable"] = rest
    if metadata is not None:
        result["metadata"] = metadata
    if context is not None:
        result["context"] = context
    return result


def create_body(graph_id, *, config, metadata, name, description, context=None, assistant_id=None, if_exists=None):
    """The create body: the caller's id as id with its conflict policy, and context as the version's config.context."""
    if not isinstance(graph_id, str) or graph_id == "":
        raise ValueError("graph_id is an entry id: a non-empty string.")
    if assistant_id is not None and not _is_preset_id(assistant_id):
        raise ValueError("assistant_id must be 1–128 ASCII id characters, without a leading dot or dash.")
    if if_exists is not None and if_exists not in ("raise", "do_nothing"):
        raise ValueError("if_exists is raise or do_nothing.")
    name = graph_id if name is None else name
    if not isinstance(name, str) or name == "":
        raise ValueError("name is a non-empty string.")
    if description is not None and not isinstance(description, str):
        raise ValueError("description is a string.")
    _check_context(context)
    config = preset_config(config, metadata, context)
    # Without an id there is nothing to clash with: the server makes the id, so if_exists is not sent.
    chosen = {} if assistant_id is None else {"id": assistant_id, **({} if if_exists is None else {"ifExists": if_exists})}
    return {**chosen, "name": name, **({} if description is None else {"description": description}), "config": config}


def update_body(*, config, metadata, name=None, description=None, graph_id=None, context=None):
    """The next version's body. With config it is the whole configuration and metadata goes into it; without, the
    server keeps the latest version's and sets metadata on it. graph_id is sent as entryId."""
    if graph_id is not None and not _is_entry_id(graph_id):
        raise ValueError("graph_id is the entry id: 1–64 ASCII letters, digits, _, . or -, starting with a letter or digit.")
    if name is not None and (not isinstance(name, str) or name == ""):
        raise ValueError("name is a non-empty string.")
    if description is not None and not isinstance(description, str):
        raise ValueError("description is a string.")
    _check_context(context)
    body = {}
    if config is not None:
        body["config"] = preset_config(config, metadata)
    elif metadata is not None:
        if not isinstance(metadata, dict):
            raise ValueError("metadata is a dict.")
        body["metadata"] = metadata
    for key, value in (("context", context), ("name", name), ("description", description), ("entryId", graph_id)):
        if value is not None:
            body[key] = value
    return body

"""The one closed allowlist of LangGraph checkpoint metadata the bridge passes on.

LangGraph stores `source`, `step` and `parents` on every checkpoint, and also
copies scalar values from a run's config (`configurable` and `metadata`) into
it. Those copied values are the caller's, not the graph's, and can hold
anything, so only the keys below leave the child, each only with its type.
Every other key is dropped, never passed on. A ThreadState row, a debug or
tasks payload, or any other surface built from checkpoint metadata takes it
through `allowed_metadata` only. Studio masks secret values in what it shows
on top of this (studio-adapter-bridge events.ts and Studio's reply masker).

Who sees each allowed key (docs/public-docs/deploy/frameworks/langgraph.md):
the thread's own tenant and members, through Studio's thread state and
history routes (`native`). Public shares, exports and webhooks carry none of
them.
"""
from __future__ import annotations

# source: what wrote the checkpoint ("input", "loop", "update" or "fork").
METADATA_SOURCES = ("input", "loop", "update", "fork")
# The closed allowlist: key -> what its value must be.
ALLOWED_METADATA_KEYS = ("source", "step", "parents")
# Which surfaces may show each allowed key.
METADATA_SURFACES = {
    key: {"tenant_members": True, "public_shares": False, "exports": False, "webhooks": False}
    for key in ALLOWED_METADATA_KEYS
}


def allowed_metadata(metadata):
    """The allowlisted keys of one checkpoint's metadata; anything else, or a wrong type, is dropped."""
    if not isinstance(metadata, dict):
        return {}
    allowed = {}
    if metadata.get("source") in METADATA_SOURCES:
        allowed["source"] = metadata["source"]
    if type(metadata.get("step")) is int:
        allowed["step"] = metadata["step"]
    parents = metadata.get("parents")
    if isinstance(parents, dict) and all(isinstance(key, str) and isinstance(value, str) for key, value in parents.items()):
        allowed["parents"] = dict(parents)
    return allowed

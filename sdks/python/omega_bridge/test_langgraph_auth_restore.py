"""Restoring a deleted tracing project under a langgraph_sdk.Auth (langgraph_auth.authorize).

omega serve asks restoreProject as a projects delete (actions.ts SERVE_ACTION_TABLE), because a restore undoes a delete. With
no projects delete handler, the projects write handler decides it, so a policy that refuses a caller's project writes refuses
their restores too. A projects delete handler decides on its own. Deterministic; needs langgraph_sdk (the LangGraph fixture venv).

    python -m unittest test_langgraph_auth_restore -v
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import langgraph_auth  # noqa: E402
from langgraph_sdk import Auth  # noqa: E402

FORBIDDEN = {"allow": False, "status": 403, "reason": "Forbidden"}


def restore(auth, identity):
    """The ask omega serve sends for POST /studio/v1/projects/{projectId}/restore."""
    request = {"operationId": "restoreProject", "resource": "projects", "action": "delete", "method": "POST",
               "pathname": "/studio/v1/projects/p1/restore", "principal": {"kind": "user", "id": identity, "attributes": {}}}
    return langgraph_auth.authorize(auth, request)


def handler(body):
    async def decide(ctx, value):
        return body(ctx)
    return decide


def policy(**handlers):
    """A global allow, plus handlers keyed "resource:action" ("*" for any)."""
    auth = Auth()
    auth.on(handler(lambda ctx: None))
    for key, body in handlers.items():
        resource, action = key.split(":")
        auth.on(resources=None if resource == "*" else resource, actions=None if action == "*" else action)(handler(body))
    return auth


def refuse_bob(ctx):
    return False if ctx.user.identity == "bob" else None


class RestoreDecidedAsDelete(unittest.TestCase):
    def test_restore_is_asked_as_a_projects_delete(self):
        self.assertEqual(langgraph_auth.target({"operationId": "restoreProject", "resource": "projects", "action": "delete"}),
                         ("projects", "delete"))

    def test_a_projects_write_refusal_refuses_restore_with_no_delete_handler(self):
        auth = policy(**{"projects:write": refuse_bob})
        self.assertEqual(restore(auth, "bob"), FORBIDDEN)
        self.assertEqual(restore(auth, "alice"), {"allow": True})

    def test_a_projects_write_http_refusal_keeps_its_detail(self):
        def refuse(ctx):
            raise Auth.exceptions.HTTPException(status_code=403, detail="No project writes for you.")
        auth = policy(**{"projects:write": refuse})
        self.assertEqual(restore(auth, "bob"), {"allow": False, "status": 403, "reason": "No project writes for you."})

    def test_a_projects_write_filter_scopes_restore(self):
        auth = policy(**{"projects:write": lambda ctx: {"owner": ctx.user.identity}})
        self.assertEqual(restore(auth, "carol"), {"allow": True, "filter": {"owner": "carol"}})

    def test_an_any_resource_write_refusal_refuses_restore_with_no_delete_handler(self):
        auth = policy(**{"*:write": refuse_bob})
        self.assertEqual(restore(auth, "bob"), FORBIDDEN)
        self.assertEqual(restore(auth, "alice"), {"allow": True})

    def test_a_projects_delete_handler_that_allows_decides_restore(self):
        auth = policy(**{"projects:write": refuse_bob, "projects:delete": lambda ctx: None})
        self.assertEqual(restore(auth, "bob"), {"allow": True})

    def test_a_projects_delete_handler_that_refuses_refuses_restore(self):
        auth = policy(**{"projects:write": lambda ctx: None, "projects:delete": refuse_bob})
        self.assertEqual(restore(auth, "bob"), FORBIDDEN)
        self.assertEqual(restore(auth, "alice"), {"allow": True})


if __name__ == "__main__":
    unittest.main()

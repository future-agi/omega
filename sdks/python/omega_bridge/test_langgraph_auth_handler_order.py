"""Which langgraph_sdk.Auth handler decides an omega serve ask (langgraph_auth.handler_for).

The order follows omega serve's resolver (actions.ts serveHandlerOf): (resource, action), (resource, "*"), ("*", action),
then the global handler. A projects or annotationQueues delete with no (resource, "delete") handler is decided by the
(resource, "write") handler before the resource-level and global ones (and ("*", "write") before the global one). A prices
ask is never decided by an any-resource or global handler. Deterministic; needs langgraph_sdk (the LangGraph fixture venv).

    python -m pytest sdks/python/omega_bridge/test_langgraph_auth_handler_order.py
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import langgraph_auth  # noqa: E402
from langgraph_sdk import Auth  # noqa: E402


def policy(*keys, global_handler=True):
    """An Auth whose handlers are named by their key, so a lookup's answer says which one it found."""
    auth = Auth()
    for resource, action in keys:
        async def handler(ctx, value):
            return None
        handler.__name__ = f"{resource}:{action}"
        auth.on(resources=None if resource == "*" else resource, actions=None if action == "*" else action)(handler)
    if global_handler:
        async def everything(ctx, value):
            return None
        everything.__name__ = "global"
        auth.on(everything)
    return auth


def found(auth, resource, action):
    handler = langgraph_auth.handler_for(auth, resource, action)
    return None if handler is None else handler.__name__


class DeleteDecidedByWrite(unittest.TestCase):
    def test_write_decides_a_delete_with_no_delete_handler(self):
        for resource in ("projects", "annotationQueues"):
            auth = policy((resource, "write"), (resource, "*"), ("*", "delete"))
            self.assertEqual(found(auth, resource, "delete"), f"{resource}:write")

    def test_write_decides_over_the_global_handler(self):
        for resource in ("projects", "annotationQueues"):
            self.assertEqual(found(policy((resource, "write")), resource, "delete"), f"{resource}:write")

    def test_an_explicit_delete_handler_decides_on_its_own(self):
        for resource in ("projects", "annotationQueues"):
            auth = policy((resource, "delete"), (resource, "write"), (resource, "*"))
            self.assertEqual(found(auth, resource, "delete"), f"{resource}:delete")

    def test_the_resource_handler_decides_with_no_delete_or_write_handler(self):
        for resource in ("projects", "annotationQueues"):
            self.assertEqual(found(policy((resource, "*"), ("*", "delete")), resource, "delete"), f"{resource}:*")

    def test_any_resource_delete_then_any_resource_write_then_global(self):
        for resource in ("projects", "annotationQueues"):
            self.assertEqual(found(policy(("*", "delete"), ("*", "write")), resource, "delete"), "*:delete")
            self.assertEqual(found(policy(("*", "write")), resource, "delete"), "*:write")
            self.assertEqual(found(policy(), resource, "delete"), "global")
            self.assertIsNone(found(policy(global_handler=False), resource, "delete"))

    def test_other_resources_keep_langgraph_order(self):
        # Only projects and annotationQueues deletes fall back to write; LangGraph's own resources keep their order.
        auth = policy(("threads", "write"), ("datasets", "write"))
        self.assertEqual(found(auth, "threads", "delete"), "global")
        self.assertEqual(found(auth, "datasets", "delete"), "global")
        self.assertEqual(found(policy(("projects", "write")), "projects", "read"), "global")


class AnyResourceDeleteAlsoNeedsAnyResourceWrite(unittest.TestCase):
    """A ("*", "delete") handler deciding a projects or annotationQueues delete does not lift a ("*", "write") refusal."""

    def ask(self, auth, resource, identity="bob"):
        request = {"operationId": "deleteProject" if resource == "projects" else "deleteAnnotationQueue", "resource": resource,
                   "action": "delete", "principal": {"kind": "user", "id": identity, "attributes": {}}}
        return langgraph_auth.authorize(auth, request)

    def gated(self, write_body, delete_body):
        auth = Auth()

        async def writes(ctx, value):
            return write_body(ctx)

        async def deletes(ctx, value):
            return delete_body(ctx)
        auth.on(actions="write")(writes)
        auth.on(actions="delete")(deletes)
        return auth

    def test_any_resource_write_refusal_refuses_the_delete(self):
        auth = self.gated(lambda ctx: ctx.user.identity != "bob", lambda ctx: None)
        for resource in ("projects", "annotationQueues"):
            self.assertEqual(self.ask(auth, resource), {"allow": False, "status": 403, "reason": "Forbidden"})
            self.assertEqual(self.ask(auth, resource, "alice"), {"allow": True})

    def test_any_resource_delete_refusal_still_refuses(self):
        auth = self.gated(lambda ctx: None, lambda ctx: False)
        for resource in ("projects", "annotationQueues"):
            self.assertEqual(self.ask(auth, resource, "alice"), {"allow": False, "status": 403, "reason": "Forbidden"})

    def test_both_filters_apply(self):
        auth = self.gated(lambda ctx: {"team": "red"}, lambda ctx: {"owner": ctx.user.identity})
        for resource in ("projects", "annotationQueues"):
            self.assertEqual(self.ask(auth, resource, "alice"), {"allow": True, "filter": {"owner": "alice", "team": "red"}})

    def test_a_resource_handler_decides_alone(self):
        auth = self.gated(lambda ctx: False, lambda ctx: None)

        async def own(ctx, value):
            return None
        auth.on(resources="projects", actions="delete")(own)
        self.assertEqual(self.ask(auth, "projects"), {"allow": True})


class PricesNotCoveredByAnyResource(unittest.TestCase):
    def test_global_and_any_resource_handlers_do_not_decide_prices(self):
        self.assertIsNone(found(policy(("*", "write")), "prices", "write"))
        self.assertIsNone(found(policy(), "prices", "write"))

    def test_a_prices_handler_decides(self):
        self.assertEqual(found(policy(("prices", "write"), ("prices", "*")), "prices", "write"), "prices:write")
        self.assertEqual(found(policy(("prices", "*")), "prices", "write"), "prices:*")

    def test_an_unhandled_price_write_is_refused(self):
        self.assertFalse(langgraph_auth.covered_without_handler("prices", "write"))


if __name__ == "__main__":
    unittest.main()

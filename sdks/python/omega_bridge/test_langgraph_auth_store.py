"""What a LangGraph auth handler decides about the Store under omega serve: it sees the namespace and the key, and only a handler of the
Store itself can allow. Everything it cannot check or apply stays refused (an error here is a 500 there), as before.

Deterministic; needs langgraph_sdk (the LangGraph fixture venv):  python test_langgraph_auth_store.py
"""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from langgraph_sdk import Auth

from omega_bridge import langgraph_auth

OPERATIONS = {"getStoreItem": "read", "putStoreItem": "create", "deleteStoreItem": "delete", "searchStoreItems": "search",
              "listStoreNamespaces": "search"}


def ask(auth, namespace=("alice", "prefs"), key="color", operation="getStoreItem", who="alice", **more):
    request = {"operationId": operation, "resource": "store", "action": OPERATIONS[operation], "method": "GET", "pathname": "/store/items",
               "principal": {"kind": "user", "id": who, "attributes": {}}, **more}
    if namespace is not None:
        request["storeTarget"] = {"namespace": list(namespace), **({} if key is None else {"key": key})}
    return langgraph_auth.authorize(auth, request)


def own_namespace(register="store"):
    auth = Auth()
    seen = []

    async def handler(ctx, value):
        seen.append(dict(value))
        assert value["namespace"] and value["namespace"][0] == ctx.user.identity, "hunter2"

    (auth.on.store if register == "store" else auth.on)(handler)
    return auth, seen


class StoreHandlers(unittest.TestCase):
    refused = {"allow": False, "status": 403, "reason": "Forbidden"}

    def test_a_handler_sees_the_namespace_and_allows_its_own(self):
        auth, seen = own_namespace()
        for operation in OPERATIONS:
            key = None if operation in ("searchStoreItems", "listStoreNamespaces") else "color"
            self.assertEqual(ask(auth, operation=operation, key=key), {"allow": True}, operation)
            self.assertEqual(seen[-1], {"namespace": ("alice", "prefs"), **({} if key is None else {"key": key})})

    def test_another_users_namespace_and_the_whole_store_are_refused_without_the_words_of_the_assertion(self):
        auth, _ = own_namespace()
        for operation in OPERATIONS:
            for namespace in (("bob", "prefs"), ("prefs", "alice"), ()):
                self.assertEqual(ask(auth, namespace, operation=operation), self.refused)
        self.assertEqual(ask(auth, who="bob"), self.refused)

    def test_an_allow_without_a_known_namespace_stays_an_error(self):
        auth = Auth()

        @auth.on.store
        async def everything(ctx, value):
            return True

        self.assertEqual(ask(auth), {"allow": True})
        for target in (None, {}, {"namespace": "alice"}, {"namespace": ["alice", 1]}, {"namespace": ["alice"], "key": 1}):
            with self.assertRaises(ValueError):
                ask(auth, None, storeTarget=target)

    def test_a_handler_of_everything_does_not_open_the_store(self):
        def allows(ctx, value):
            return None

        def owner(ctx, value):
            value.setdefault("metadata", {}).update({"owner": ctx.user.identity})
            return {"owner": ctx.user.identity}

        for handler in (allows, owner):
            async def decide(ctx, value, handler=handler):
                return handler(ctx, value)

            for add in (lambda auth: auth.on(decide), lambda auth: auth.on(actions="get")(decide)):
                auth = Auth()
                try:
                    add(auth)
                except Exception:
                    continue  # This form of @auth.on is not one of the installed SDK.
                with self.assertRaises(ValueError):
                    ask(auth)
        auth, _ = own_namespace("global")
        with self.assertRaises(ValueError):
            ask(auth)
        self.assertEqual(ask(auth, ("bob",)), self.refused)

    def test_a_filter_or_a_changed_value_is_not_dropped(self):
        def filters(ctx, value):
            return {"owner": ctx.user.identity}

        def rewrites(ctx, value):
            value["namespace"] = (ctx.user.identity, *value["namespace"])

        def adds(ctx, value):
            value["metadata"] = {"owner": ctx.user.identity}

        def renames(ctx, value):
            value["key"] = "other"

        for change in (filters, rewrites, adds, renames, lambda ctx, value: {}):
            auth = Auth()

            @auth.on.store
            async def decide(ctx, value):
                return change(ctx, value)

            with self.assertRaises(ValueError):
                ask(auth, ("prefs",))

    def test_the_namespace_written_back_as_it_was_is_no_change(self):
        auth = Auth()

        @auth.on.store
        async def scoped(ctx, value):
            namespace = tuple(value["namespace"])
            if not namespace or namespace[0] != ctx.user.identity:
                namespace = (ctx.user.identity, *namespace)
            value["namespace"] = list(namespace)

        self.assertEqual(ask(auth), {"allow": True})
        with self.assertRaises(ValueError):
            ask(auth, ("bob", "prefs"))

    def test_an_assertion_elsewhere_stays_an_error(self):
        auth = Auth()

        @auth.on.threads
        async def broken(ctx, value):
            assert False

        with self.assertRaises(AssertionError):
            langgraph_auth.authorize(auth, {"operationId": "getThread", "resource": "threads", "action": "read", "method": "GET", "pathname": "/x",
                                            "principal": {"kind": "user", "id": "alice", "attributes": {}}})


if __name__ == "__main__":
    unittest.main()

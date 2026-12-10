# Use an already-connected, authorized omega_client.Client.
from omega_client.langgraph_store import OmegaStore


def connect_store(client):
    return OmegaStore(client)


def choose_namespace():
    return ("users", "example-user", "preferences"), "tea"


def put_preference(store, namespace, key):
    return store.put(namespace, key, {"text": "I prefer green tea", "kind": "preference"})


def get_preference(store, namespace, key):
    return store.get(namespace, key)


def search_preferences(store, namespace_prefix):
    return store.search(namespace_prefix, filter={"kind": "preference"}, limit=10)


def delete_preference(store, namespace, key):
    return store.delete(namespace, key)

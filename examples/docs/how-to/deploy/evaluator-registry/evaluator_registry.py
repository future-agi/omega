# Keep evaluators in a deployed registry. This saves definitions; it does not run any judges.
# Use a scratch deployment: this demo creates and deletes docs-answer-check and docs-z-summary.
import json
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.environ['OMEGA_PY_CLIENT'])
from omega_client import connect, RemoteAgentError


# Step 1: create two named definitions. Names identify evaluators; versions identify their payloads.
def create_definitions(client):
    # Create in reverse name order so the list's name ordering is visible later.
    second = client.evaluators.create({
        "name": "docs-z-summary",
        "judge": {"kind": "output.contains", "params": {"text": "summary"}},
    })
    first = client.evaluators.create({
        "name": "docs-answer-check",
        "judge": {"kind": "output.contains", "params": {"text": "order"}},
        "description": "Checks the answer mentions the order.",
    })
    return {"first": first, "second": second}


# Step 2: create under the SAME name with a changed judge, then repeat the new payload.
def revise_definition(client, first):
    body = {
        "name": first["name"],
        "judge": {"kind": "output.contains", "params": {"text": "shipping"}},
        **({"description": first["description"]} if "description" in first else {}),
    }
    changed = client.evaluators.create(body)
    unchanged = client.evaluators.create(body)  # Same version, not another increment.
    # Object key order is irrelevant; omitted defaults are not filled in by the registry.
    reordered = client.evaluators.create({
        **body,
        "judge": {"params": {"text": "shipping"}, "kind": "output.contains"},
    })
    return {"changed": changed, "unchanged": unchanged, "reordered": reordered}


# Step 3: read the latest version and the immutable version saved before the change.
def read_versions(client, first):
    latest = client.evaluators.get(first["name"])
    older = client.evaluators.get_version(first["name"], first["version"])
    return {"latest": latest, "older": older}


# Step 4: page over names, not versions. Each item is that name's latest version.
def list_pages(client):
    pages, offset = [], 0
    while True:
        page = client.evaluators.list(limit=1, offset=offset)
        pages.append(page)
        offset += len(page["evaluators"])
        if not page["evaluators"] or offset >= page["total"]:
            return pages


# Step 5: delete every version of both demo names, then verify latest AND pinned reads fail.
def delete_definitions(client, definitions):
    deleted, missing = [], []

    def not_found(request):
        try:
            request()
        except RemoteAgentError as error:
            if error.status == 404 and error.code == "evaluator_not_found":
                return {"status": error.status, "code": error.code}
            raise
        raise RuntimeError("Deleted evaluator was still readable")

    for definition in definitions:
        name = definition["name"]
        deleted.append(client.evaluators.delete(name))
        missing.append({
            "name": name,
            "latest": not_found(lambda: client.evaluators.get(name)),
            "older": not_found(lambda: client.evaluators.get_version(name, definition["version"])),
        })
    remaining = client.evaluators.list()
    return {"deleted": deleted, "missing": missing, "remaining": remaining}


# Step 6: connect with the deployment's URL and bearer token, not its digest, and run the steps.
def main():
    client = connect(os.environ["OMEGA_URL"], token=os.environ["OMEGA_TOKEN"])
    created = create_definitions(client)
    revised = revise_definition(client, created["first"])
    read = read_versions(client, created["first"])
    pages = list_pages(client)
    removed = delete_definitions(client, [created["first"], created["second"]])
    result = {
        "created": created, "revised": revised, "read": read, "pages": pages, "removed": removed,
    }
    print(json.dumps(result))
    return result


if __name__ == "__main__":
    main()

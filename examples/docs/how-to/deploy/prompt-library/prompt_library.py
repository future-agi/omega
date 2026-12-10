# Keep prompts in a deployment's library. This pushes versions of the prompt docs-greeting.
# Prompts are not deleted: use a scratch deployment, or set OMEGA_PROMPT_ID to an unused id.
import json
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.environ['OMEGA_PY_CLIENT'])
from omega_client import connect, PromptCompileError


# Step 1: push two versions of one prompt. Pushing the newest template again returns that version.
def push_versions(client, prompt_id):
    first = client.prompts.push(prompt_id, "Hello {{name}}, welcome to {{place}}.")
    repeated = client.prompts.push(prompt_id, "Hello {{name}}, welcome to {{place}}.")
    second = client.prompts.push(prompt_id, "Hi {{name}}! Welcome to {{place}}.", variables=[
        {"name": "name", "type": "string", "required": True},
        {"name": "place", "type": "string", "required": False, "defaultValue": "Omega"},
    ])
    return {"first": first, "repeated": repeated, "second": second}


# Step 2: set two tags, list their pointers and read versions.
def read_versions(client, prompt_id, first, second):
    untagged = client.prompts.tags(prompt_id)
    tagged = client.prompts.tag(prompt_id, "prod", first["id"])
    client.prompts.tag(prompt_id, "beta", second["id"])
    pointers = client.prompts.tags(prompt_id)
    prod = client.prompts.get(prompt_id, tag="prod")
    one = client.prompts.get(prompt_id, version=1)
    latest = client.prompts.get(prompt_id)
    return dict(
        untagged=untagged, tagged=tagged, pointers=pointers, prod=prod, one=one, latest=latest,
    )


# Step 3: fill a prompt's variables. A default fills a variable you leave out.
def compile_examples(prod, latest):
    return {"prod": prod.compile(name="Ada", place="the lab"), "latest": latest.compile(name="Ada")}


# Step 4: a variable with no value and no default is named in the error.
def missing_variable(prod):
    try:
        prod.compile(name="Ada")
    except PromptCompileError as error:
        return {"message": str(error), "missing": error.missing}
    raise RuntimeError("compile should have refused a missing variable")


# Step 5: list the library and a prompt's versions, newest first.
def list_library(client, prompt_id):
    return {"prompts": client.prompts.list(), "versions": client.prompts.versions(prompt_id)}


# Step 6: connect with the deployment's URL and bearer token, not its digest, and run the steps.
def main():
    client = connect(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
    prompt_id = os.environ.get("OMEGA_PROMPT_ID", "docs-greeting")
    pushed = push_versions(client, prompt_id)
    read = read_versions(client, prompt_id, pushed["first"], pushed["second"])
    filled = compile_examples(read["prod"], read["latest"])
    missing = missing_variable(read["prod"])
    library = list_library(client, prompt_id)
    report = {"pushed": pushed, "read": read, "filled": filled, "missing": missing}
    print(json.dumps({**report, "library": library}))


if __name__ == "__main__":
    main()

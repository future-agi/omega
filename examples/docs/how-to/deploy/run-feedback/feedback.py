import json
import os
import uuid

from omega_client import connect


def connect_to(url, token):
    # Connect with the deployment's URL and token.
    return connect(url, token)


def start_run(client, entry, prompt):
    # Get a run id first: runs.wait runs the entry to the end and answers the finished run.
    return client.runs.wait({"entry": entry, "input": prompt})["id"]


def score(client, run_id):
    return client.runs.feedback.create(
        run_id, key="correctness", score=1,
        comment="The answer names the right order.",
        idempotency_key=str(uuid.uuid4()),
    )


def review(client, run_id, feedback_id):
    page = client.runs.feedback.list(run_id, key="correctness", limit=10)
    deleted = client.runs.feedback.delete(run_id, feedback_id)
    return page, deleted


def next_page(client, run_id, page):
    # A page answers {"protocol", "feedback", "nextCursor"}; nextCursor is None on the last page.
    if page["nextCursor"] is None:
        return None
    return client.runs.feedback.list(run_id, key="correctness", limit=10, cursor=page["nextCursor"])


async def review_async(url, token, run_id):
    from omega_client.aio import async_connect
    async with async_connect(url, token) as client:
        return await client.runs.feedback.list(run_id, key="correctness", limit=10)


def main():
    client = connect_to(os.environ["OMEGA_URL"], os.environ["OMEGA_TOKEN"])
    run_id = os.environ["OMEGA_RUN_ID"]
    stored = score(client, run_id)
    page, deleted = review(client, run_id, stored["id"])
    return {"stored": stored, "page": page, "next": next_page(client, run_id, page), "deleted": deleted}


if __name__ == "__main__":
    print(json.dumps(main()))

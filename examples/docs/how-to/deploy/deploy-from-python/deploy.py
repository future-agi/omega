# Deploy from Python: create, read, roll back and choose a region with omega_client.deployments.
import os
import time

from omega_client.bundle import bundle_project
from omega_client.deployments import DeploymentClient, DeploymentClientError


def control_plane(region=None):
    token = os.environ["OMEGA_CONTROL_PLANE_TOKEN"]
    if region is None:
        return DeploymentClient(os.environ["CONTROL_PLANE"], token)
    # The endpoint comes from OMEGA_DEPLOY_REGION_ENDPOINTS, never from a server's answer.
    return DeploymentClient(None, token, region=region)


def deploy_folder(client, name, folder, save_access_token, poll_seconds=2.0):
    view = client.create_from_directory(name, folder, on_access_token=save_access_token)
    while view["status"] not in ("live", "failed"):
        time.sleep(poll_seconds)
        view = client.get(view["id"])
    return view


def deploy_bundle(client, name, folder, save_access_token):
    bundle = bundle_project(folder)
    print(f"{len(bundle.files)} files, content sha256 {bundle.content_sha256[:12]}")
    return client.create(
        name, bundle.archive, content_sha256=bundle.content_sha256,
        env={"LOG_LEVEL": "info"}, secret_refs=["OPENAI_API_KEY"],
        on_access_token=save_access_token,
    )


def show_deployments(client):
    for item in client.list():
        live = item["liveRevision"] or "-"
        print(f'{item["name"]:<16} {item["status"]:<9} revision {item["revision"]}, live {live}')


def roll_back(client, deployment_id, reason):
    history = client.revisions(deployment_id)
    live = history["liveRevision"]
    before = [item["revision"] for item in history["revisions"] if item["status"] == "superseded"]
    if live is None or not before:
        raise SystemExit(f"{history['name']}: no earlier revision to roll back to")
    try:
        return client.rollback(deployment_id, before[0], expect_live=live, reason=reason)
    except DeploymentClientError as error:
        if error.server_code == "revision_conflict" and error.live_revision is not None:
            print(f"Revision {error.live_revision} went live first: read it again, then decide.")
        raise


def next_step(error):
    """What to do after a refusal. The client never repeats a request, and neither does this."""
    if error.server_code == "wrong_region":
        asked = error.requested_region
        region = "the requested region" if asked is None else f"region {asked}"
        if error.endpoint is None:
            return f"{region.capitalize()} is served elsewhere: ask its operator for the endpoint."
        return f"Check {error.endpoint}, then add it for {region} to OMEGA_DEPLOY_REGION_ENDPOINTS."
    if error.code == "conflict":
        return "Read the deployment again, then decide again."
    if error.code == "rate_limited":
        wait = error.retry_after_seconds
        return "Try again later." if wait is None else f"Try again in {wait} s."
    return str(error)

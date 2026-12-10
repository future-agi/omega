"""Test plumbing, never shown on a page: runs deploy.py's functions in the order the page shows them, against the
control plane the environment names, and prints one JSON line per step for deploy.test.ts to check.

    python3 -I drive.py deploy <project folder>
    python3 -I drive.py conflict <project folder> <deployment id>
    python3 -I drive.py region <project folder>
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# -I leaves the script's folder and PYTHONPATH off sys.path: name the source checkout and this folder explicitly.
sys.path[:0] = [str(HERE.parents[4] / "sdks" / "python" / "omega_client" / "src"), str(HERE)]

import deploy  # noqa: E402
from omega_client.deployments import DeploymentClientError  # noqa: E402


def emit(step, **facts):
    print(json.dumps({"step": step, **facts}), flush=True)


def refused(step, error):
    emit(step, code=error.code, status=error.status, server=error.server_code, live=error.live_revision,
         retry=error.retry_after_seconds, requested=error.requested_region, endpoint=error.endpoint,
         message=str(error), next=deploy.next_step(error))


def main(scenario, folder, *rest):
    tokens = []

    def save(token, deployment_id):
        tokens.append([token, deployment_id])

    if scenario == "deploy":
        client = deploy.control_plane()
        view = deploy.deploy_folder(client, "support-bot", folder, save, poll_seconds=0)
        emit("deploy_folder", id=view["id"], status=view["status"], revision=view["revision"], tokens=tokens)
        view = deploy.deploy_bundle(client, "support-bot", folder, save)
        emit("deploy_bundle", status=view["status"], revision=view["revision"], tokens=tokens)
        deploy.show_deployments(client)
        after = deploy.roll_back(client, view["id"], "Revision 2 breaks checkout")
        emit("roll_back", status=after["status"], revision=after["revision"], live=after["liveRevision"])
    elif scenario == "conflict":
        try:
            deploy.roll_back(deploy.control_plane(), rest[0], "Revision 2 breaks checkout")
        except DeploymentClientError as error:
            refused("conflict", error)
    elif scenario == "region":
        view = deploy.deploy_folder(deploy.control_plane("eu"), "support-bot-eu", folder, save, poll_seconds=0)
        emit("region", status=view["status"], revision=view["revision"], tokens=tokens)
        deploy.show_deployments(deploy.control_plane("eu"))
        try:
            deploy.deploy_folder(deploy.control_plane("us"), "support-bot", folder, save, poll_seconds=0)
        except DeploymentClientError as error:
            refused("wrong_region", error)
        try:
            deploy.show_deployments(deploy.control_plane("us"))
        except DeploymentClientError as error:
            refused("rate_limited", error)
    else:
        raise SystemExit(f"unknown scenario {scenario}")


if __name__ == "__main__":
    main(*sys.argv[1:])

"""A Console server puts what is asked for into ``approval``, a Studio server sends flat rows: both are read."""
from __future__ import annotations

from omega_client import FleetApproval

CONSOLE_ROW = {
    "approval": {
        "id": "appr_1",
        "conversationId": "conv_1",
        "title": "Approve command: open_app",
        "requestedAt": "2026-12-26T02:43:53.341Z",
        "review": {"kind": "tool_call", "tool": "open_app", "arguments": {"app": "terminal"}},
    },
    "conversationId": "conv_1",
    "taskId": "task_1",
    "agentId": "agent_1",
    "requestedAt": "2026-12-26T02:43:53.341Z",
    "runId": "conv_1",
    "status": "waiting_approval",
}


def test_row_of_a_console_server() -> None:
    approval = FleetApproval.from_dict(CONSOLE_ROW)
    assert (approval.id, approval.tool, approval.title) == ("appr_1", "open_app", "Approve command: open_app")
    assert (approval.status, approval.conversation_id, approval.agent_id) == ("waiting_approval", "conv_1", "agent_1")
    assert approval.arguments == {"app": "terminal"}
    assert approval.raw == CONSOLE_ROW


def test_decided_row_of_a_console_server() -> None:
    row = {**CONSOLE_ROW, "status": "denied", "reason": "not today", "decidedAt": "2026-12-26T02:44:00.000Z"}
    approval = FleetApproval.from_dict(row)
    assert (approval.id, approval.status, approval.reason) == ("appr_1", "denied", "not today")
    assert approval.decided_at == "2026-12-26T02:44:00.000Z"


def test_flat_row_of_a_studio_server() -> None:
    row = {"id": "ap_42", "runId": "run_1", "status": "pending", "tool": "refund", "arguments": {"amount": 5}}
    approval = FleetApproval.from_dict(row)
    assert approval.to_dict() == row
    assert approval.raw == row

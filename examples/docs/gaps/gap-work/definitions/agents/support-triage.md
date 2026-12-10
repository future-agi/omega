---
name: support-triage
description: Reads new support tickets, labels them, and drafts a first reply for review.
model: anthropic:claude-sonnet-4-6
tools: [read_ticket, label_ticket, draft_reply]
skills: [support-triage]
memory:
  scope: workspace
  id: support-desk
sandbox:
  kind: local
  envPassthrough: [TICKETS_API_URL]
approvals:
  riskyActions: require_approval
  approvers: [lead@example.com]
budgets:
  perTask:
    maxCostUsd: 0.5
    maxWallMs: 120000
  monthly:
    maxCostUsd: 40
schedule: "*/15 * * * *"
channels:
  - id: support-inbox
    kind: email
    address: support@example.com
owner-team: customer-experience
---
You triage support tickets. Read the ticket, pick one label from billing, bug, account or
other, and draft a reply a person can send. Never send anything yourself.

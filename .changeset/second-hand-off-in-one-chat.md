---
"@omega/core": patch
---

Fixed: one `delegate_to_society` tool now runs every new hand-off. Until now it ran the first proposal of lanes and refused every later one, also in a later turn, in another person's session on the same served agent, and with a different task in the same turn. The same proposal is still refused in one run while the first one runs or after it succeeded; when it did not succeed, because a part failed or could not be confirmed, it runs again and is paid again (in `omega chat` it runs again in any case, as before; helpers that the host refused to start may be sent again only once and with no others), and a durable run that resumes replays a finished hand-off instead of paying for it again. A hand-off that failed no longer makes the next one ask for approval: the tool's own instruction to the lead was read as an injection attempt.

Upgrade: nothing to do. Each hand-off counts against the budgets you set, so a long chat can now spend more on them than one. To keep one hand-off per task, pass `fanOutAdmissionGate` and answer `false` once it has run. The tool's `maxDelegations` metadata is now `"unlimited"` instead of `1`, and is left out when a gate decides.

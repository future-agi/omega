# Agent signed webhooks
<!-- page: type=reference status=ready applies-to=web -->

An agent's signed webhooks let another app start the agent by sending a signed event. You manage them in the Console.

## Find an agent's signed webhooks

Open **Workspace Agents**, choose the agent, and open **Settings**. **Signed webhooks** lists the agent's webhooks.

## Rotate a signing secret

1. Select **Rotate secret** on the webhook.
2. Under **Previous secret keeps working for**, choose **Immediately**, **1 hour** or **24 hours**.
3. Select **Confirm rotation**. The new signing secret is shown once; save it before you leave the page.

With a grace period, the panel says `The previous secret is accepted until <local time>.` An immediate rotation shows no such line.

## Stop accepting the previous secret early

Select `Stop accepting the previous secret now`, then **Confirm**; **Cancel** keeps the grace period. The same control is offered later from the webhook's row while its grace period lasts. If the change is refused, the panel shows an error and keeps the deadline.

## Related

- [Deployment operations](deployment-operations.md)
- [Verify signed webhooks](../how-to/deploy/verify-signed-webhooks.md): the `@omega/gateway` check for signed calls into a server you run yourself

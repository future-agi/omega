// The two support tools the Governance and audit examples share. Each declares what it touches in
// annotations.permissions: that declaration is all the syscall table can see.
import { tool, type ToolPermissionRequirement } from "@omega/core";

export const readTicketPermission: ToolPermissionRequirement = {
  id: "tickets.read",
  label: "Read support tickets",
  surface: "document",
  grants: ["read"],
  scope: "app",
  reason: "Reads the ticket text.",
  risk: "low",
  duration: "per-call"
};

export const notifyPermission: ToolPermissionRequirement = {
  id: "oncall.notify",
  label: "Post to the on-call webhook",
  surface: "network",
  grants: ["send"],
  scope: "app",
  reason: "Sends data out of the process.",
  risk: "medium",
  duration: "per-call"
};

/** Messages the webhook tool "sent", so a test can check it never ran. */
export const outbox: string[] = [];

export const readTicket = tool({
  name: "read_ticket",
  description: "Read a support ticket by id.",
  inputSchema: { ticketId: "string" },
  annotations: { permissions: [readTicketPermission] },
  execute: ({ ticketId }: { ticketId: string }) => ({ ticketId, text: "Checkout fails with 502." })
});

export const postWebhook = tool({
  name: "post_webhook",
  description: "Post a message to the on-call channel.",
  inputSchema: { text: "string" },
  annotations: { permissions: [notifyPermission] },
  execute: ({ text }: { text: string }) => {
    outbox.push(text);
    return { delivered: true };
  }
});

export async function main() {
  return { readTicket, postWebhook };
}

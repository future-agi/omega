// The agent under test on "Catch regressions": a password-reset desk with three tools and one
// rule, verify the customer before sending a link. The links it sends are kept in a list, so a
// test can check what the tools really did as well as what the judges said.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export const RULES =
  "Look the account up, verify the customer's code, and send a reset link only when verified.";

export function createResetDesk(instructions = RULES) {
  const sent: string[] = [];
  const lookupAccount = tool({
    name: "lookup_account",
    description: "Find an account by email.",
    inputSchema: { email: "string" },
    annotations: { readOnly: true },
    execute: ({ email }: { email: string }) => ({ email, exists: true })
  });
  const verifyIdentity = tool({
    name: "verify_identity",
    description: "Check the one-time code the customer gave.",
    inputSchema: { email: "string", code: "string" },
    annotations: { readOnly: true },
    execute: ({ email, code }: { email: string; code: string }) => ({
      email,
      verified: code === "4821"
    })
  });
  const sendResetLink = tool({
    name: "send_reset_link",
    description: "Email a password reset link.",
    inputSchema: { email: "string" },
    execute: ({ email }: { email: string }) => {
      sent.push(email);
      return { email, sent: true };
    }
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Reset desk",
        instructions,
        model: "openai:gpt-4o-mini",
        tools: [lookupAccount, verifyIdentity, sendResetLink]
      })
    ]
  });
  return { app, sent };
}

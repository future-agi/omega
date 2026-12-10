// Gmail channel: one mailbox answered by a deployed entry, with the server owning the Gmail watch.
import { mintServeToken, startAgentServer, type AgentServerOptions } from "@omega/agent-server";

type GmailChannelConfig = Extract<NonNullable<AgentServerOptions["gmail"]>, { entryId: string }>;

export const mailbox: GmailChannelConfig = {
  deploymentId: "mail-deployment",
  entryId: "greet", // (1)
  address: "agent@example.test", // (2)
  pushAudience: "https://agents.example.test/channels/gmail/greet", // (3)
  pushServiceAccount: "gmail-push@mail-agent-123.iam.gserviceaccount.com", // (4)
  watchTopic: "projects/mail-agent-123/topics/gmail-inbox", // (5)
  allowedSenders: ["ada@example.test", "@trusted.example"], // (6)
  clientIdRef: { env: "GMAIL_CLIENT_ID" }, // (7)
  clientSecretRef: { env: "GMAIL_CLIENT_SECRET" },
  refreshTokenRef: { env: "GMAIL_REFRESH_TOKEN" }
};

export interface MailServerOptions {
  readonly projectPath?: string;
  readonly storePath?: string;
  readonly token?: string;
  readonly port?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export async function main(options: MailServerOptions = {}) {
  return startAgentServer({
    projectPath: options.projectPath ?? process.cwd(),
    storePath: options.storePath ?? ".omega/serve.sqlite", // (8)
    token: options.token ?? mintServeToken(),
    port: options.port ?? 8080,
    env: options.env ?? process.env,
    gmail: mailbox // (9)
  });
}

if (process.argv[1] === import.meta.filename) await main();

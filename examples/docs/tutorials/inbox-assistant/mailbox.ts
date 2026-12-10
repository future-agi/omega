// A stand-in for your mail provider: one JSON file holds the inbox, the drafts, what was sent, and
// each email's triage decision. Every call reads the file, so two processes see the same mailbox.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Email = {
  readonly id: string;
  readonly threadId: string;
  readonly from: string;
  readonly subject: string;
  readonly body: string;
};

export type OutgoingEmail = {
  readonly threadId: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
};

export type Decision = "ignore" | "notify" | "respond";

interface MailboxState {
  inbox: Email[];
  drafts: (OutgoingEmail & { id: string })[];
  sent: OutgoingEmail[];
  triage: Record<string, { decision: Decision; reason: string }>;
}

/** The three emails every step starts with. */
export const SEED: readonly Email[] = [
  {
    id: "e-1",
    threadId: "t-1",
    from: "news@devweekly.example",
    subject: "This week in TypeScript",
    body: "Ten links about TypeScript 5.9. Unsubscribe at any time."
  },
  {
    id: "e-2",
    threadId: "t-2",
    from: "alerts@status.example",
    subject: "Maintenance on Saturday at 02:00 UTC",
    body: "The build servers are down for one hour on Saturday from 02:00 UTC. No action needed."
  },
  {
    id: "e-3",
    threadId: "t-3",
    from: "ana@acme.example",
    subject: "Moving our call",
    body: "Hi Sam, something came up on Tuesday. Could we move our call to Thursday? Ana"
  }
];

export function openMailbox(file: string) {
  const load = (): MailboxState =>
    existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as MailboxState)
      : { inbox: [...SEED], drafts: [], sent: [], triage: {} };
  const save = (state: MailboxState) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
  };
  const change = <T>(edit: (state: MailboxState) => T): T => {
    const state = load();
    const result = edit(state);
    save(state);
    return result;
  };

  return {
    inbox: () => load().inbox,
    read: (emailId: string) => load().inbox.find((email) => email.id === emailId),
    drafts: () => load().drafts,
    sent: () => load().sent,
    triage: () => load().triage,
    receive: (email: Email) => change((state) => void state.inbox.push(email)),
    saveDraft: (draft: OutgoingEmail) =>
      change((state) => {
        const saved = { id: `d-${state.drafts.length + 1}`, ...draft };
        state.drafts.push(saved);
        return saved;
      }),
    send: (email: OutgoingEmail) => change((state) => void state.sent.push(email)),
    record: (emailId: string, decision: Decision, reason: string) =>
      change((state) => {
        state.triage[emailId] = { decision, reason };
      })
  };
}

export type Mailbox = ReturnType<typeof openMailbox>;

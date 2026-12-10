/**
 * Cookbook 19: a least-privilege agent whose every privileged tool call is authorized against the
 * capabilities you granted, and recorded, allow or deny, in a hash-chained audit ledger.
 *
 * A support-desk agent has three tools. Each privileged tool declares the capability it uses in
 * `annotations.permissions`: read_ticket reads documents, post_webhook sends over the network.
 * format_reply declares nothing. The agent is granted `document:read` only. The syscall table
 * checks every call before the tool runs, so post_webhook is denied and never executes, and each
 * decision lands in a FileOmegaAuditLogStore keyed with an HMAC secret. The recipe then verifies the
 * chain, lists the denials with `omega audit logs`, and tampers with copies of the ledger to show
 * what verification catches and what it does not.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_VERTEX=1 it runs on Gemini
 * through Vertex AI, capped at three model calls.
 *
 *     node examples/cookbook/19-least-privilege-audit-trail/index.mjs
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileOmegaAuditLogStore,
  InMemoryTraceSink,
  capabilitySet,
  createOmega,
  createSyscallTable,
  hashAuditEntry,
  tool
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
const TICKETS = { "T-42": "Checkout fails with a 502 for EU customers since 09:10 UTC." };

// 1. Tools that declare what they touch. `permissions` is the capability taxonomy the syscall table
//    reads: a surface (document, network, filesystem, ...) and the grants needed on it.
export function createSupportTools({ outbox = [] } = {}) {
  const readTicket = tool({
    name: "read_ticket",
    description: "Read a support ticket by id.",
    inputSchema: { ticketId: "string" },
    annotations: {
      permissions: [
        { id: "tickets.read", label: "Read support tickets", surface: "document", grants: ["read"], scope: "app", reason: "Reads ticket text.", risk: "low", duration: "per-call" }
      ]
    },
    execute: ({ ticketId }) => ({ ticketId, text: TICKETS[ticketId] ?? "no such ticket" })
  });
  const postWebhook = tool({
    name: "post_webhook",
    description: "Post a message to a team channel's webhook.",
    inputSchema: { channel: "string", text: "string" },
    annotations: {
      permissions: [
        { id: "oncall.notify", label: "Post to a webhook", surface: "network", grants: ["send"], scope: "network", reason: "Sends data out of the process.", risk: "medium", duration: "per-call" }
      ]
    },
    execute: ({ channel, text }) => {
      outbox.push({ channel, text }); // stands in for the HTTP POST
      return { delivered: true, channel };
    }
  });
  const formatReply = tool({
    name: "format_reply",
    description: "Format a reply to the customer.",
    inputSchema: { ticketId: "string", text: "string" },
    execute: ({ ticketId, text }) => ({ reply: `[${ticketId}] ${text}` })
  });
  return { tools: [readTicket, postWebhook, formatReply], outbox };
}

// 2. The grant. capabilitySet is closed: anything not listed is denied. This agent may read
//    documents and nothing else. (capabilitiesFromAllowedTools(tools) would grant everything its
//    tools declare, network send included.)
export const LEAST_PRIVILEGE = capabilitySet([{ surface: "document", grants: ["read"] }]);
export const PRINCIPAL = { id: "agent:support-desk", roles: [] };

// 3. The scripted model: read the ticket, notify on-call, draft a reply, all in one turn; then answer.
export const SCRIPTED_TURNS = [
  {
    content: "",
    toolCalls: [
      { id: "read", name: "read_ticket", arguments: { ticketId: "T-42" } },
      { id: "notify", name: "post_webhook", arguments: { channel: "#oncall", text: "T-42: checkout 502 for EU customers" } },
      { id: "reply", name: "format_reply", arguments: { ticketId: "T-42", text: "We are on it and will update you within the hour." } }
    ]
  },
  (request) => {
    const outputs = Object.fromEntries(toolOutputs(request).map((item) => [item.name, item.output]));
    return `Drafted: "${outputs.format_reply.reply}" The on-call notification was blocked: ${outputs.post_webhook.reason}`;
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-support", turns: SCRIPTED_TURNS }, maxCalls: 3 });
}

// 4. The syscall table and the ledger. Every declared requirement of every call is authorized
//    against the grant and recorded, allow and deny, before the tool runs. With a key the ledger is
//    an HMAC chain plus a signed height anchor beside the file. recordUnprivileged also records calls
//    to tools that declare nothing (format_reply), as always-allowed "invoke" entries.
export async function runSupportDesk({
  model = createModel(),
  ledgerFile = join(tempDir("omega-cookbook-19-"), "audit-log.json"),
  key,
  grants = LEAST_PRIVILEGE,
  maxTurns
} = {}) {
  const { tools, outbox } = createSupportTools();
  const auditLog = new FileOmegaAuditLogStore(ledgerFile, key);
  const syscallTable = createSyscallTable({ policy: { roles: [] }, auditLog, grantsFor: () => grants, recordUnprivileged: true });
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    providers: [model],
    tools,
    trace,
    syscallTable,
    syscallPrincipal: PRINCIPAL,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    agents: [
      {
        id: "support-desk",
        name: "Support desk",
        instructions:
          "Handle the ticket: read it, notify #oncall with post_webhook, and draft a reply with format_reply. " +
          "Call every tool you need in one turn, then answer in one or two sentences.",
        model: model.id,
        tools: tools.map((item) => item.name)
      }
    ],
    defaultAgent: "support-desk"
  });
  const output = await app.run("Ticket T-42 just came in.");
  return { output, outbox, ledgerFile, auditLog, events: trace.events };
}

// 5. Reading the ledger back from the CLI. `omega audit logs` lists and fetches entries; `list` only warns
//    on stderr when the chain does not verify (`verify --key-env <VAR>` or store.verifyChain() checks it).
export function listDenialsWithCli(ledgerFile) {
  const env = { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" };
  const run = spawnSync(process.execPath, [CLI, "audit", "logs", "list", "--store", ledgerFile, "--decision", "deny", "--json"], { env, encoding: "utf8", timeout: 60_000 });
  return { status: run.status, entries: run.status === 0 ? JSON.parse(run.stdout) : null, stderr: run.stderr };
}

// 6. What verification catches. Each attack edits a COPY of the ledger (and its anchor) the way
//    someone with write access to the file could, then verifies the copy.
function copyLedger(ledgerFile, name) {
  const copy = join(tempDir("omega-cookbook-19-tamper-"), name);
  copyFileSync(ledgerFile, copy);
  if (existsSync(`${ledgerFile}.anchor`)) copyFileSync(`${ledgerFile}.anchor`, `${copy}.anchor`);
  return copy;
}

function rewrite(file, change) {
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  change(ledger.entries);
  writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`);
}

/** Recompute every hash with plain SHA-256: all an insider can do without the key. */
function rechain(entries) {
  let previousHash = null;
  for (const entry of entries) {
    delete entry.hash;
    entry.alg = "sha256";
    entry.previousHash = previousHash;
    entry.hash = hashAuditEntry(entry);
    previousHash = entry.hash;
  }
}

/** Turn the first deny into an allow (or, with no deny, the first allow into a deny). */
const flipDecision = (entries) => {
  const target = entries.find((entry) => entry.authorization.decision === "deny") ?? entries[0];
  target.authorization.decision = target.authorization.decision === "deny" ? "allow" : "deny";
};

export async function tamperChecks(ledgerFile, key) {
  const verify = (file) => new FileOmegaAuditLogStore(file, key).verifyChain();

  const edited = copyLedger(ledgerFile, "edited.json");
  rewrite(edited, flipDecision);

  const rechained = copyLedger(ledgerFile, "rechained.json");
  rewrite(rechained, (entries) => {
    flipDecision(entries);
    rechain(entries);
  });

  const truncated = copyLedger(ledgerFile, "truncated.json");
  rewrite(truncated, (entries) => entries.pop());

  return {
    untouched: await verify(ledgerFile),
    editedInPlace: await verify(edited),
    editedAndRechained: await verify(rechained),
    newestEntryDropped: await verify(truncated)
  };
}

if (isMain(import.meta.url)) {
  const key = randomBytes(32); // keep it out of the agent's reach; verification needs the same key
  const { output, outbox, ledgerFile, auditLog } = await runSupportDesk({ key, ...(isLive() ? { maxTurns: 1 } : {}) });
  for (const call of output.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} ->`, call.ok ? JSON.stringify(call.content) : call.error);
  }
  console.log("answer:", output.content);
  console.log("webhooks actually sent:", outbox.length);

  const entries = (await auditLog.list()).reverse(); // list() is newest first
  for (const entry of entries) {
    const a = entry.authorization;
    console.log(`ledger ${a.decision.padEnd(5)} ${a.action} ${a.resource}:${a.resourceId} (${entry.alg})`);
  }
  console.log("verifyChain:", JSON.stringify(await auditLog.verifyChain()));
  if (entries.length === 0) process.exit(0); // a live model may call no tool; there is nothing to tamper with

  const cli = listDenialsWithCli(ledgerFile);
  console.log(`omega audit logs list --decision deny -> exit ${cli.status}, ${cli.entries?.length ?? 0} entry: ${(cli.entries ?? []).map((entry) => entry.authorization.resourceId).join(", ")}`);

  for (const [attack, verdict] of Object.entries(await tamperChecks(ledgerFile, key))) {
    console.log(`tamper ${attack}: ${verdict.ok ? "verifies" : `${verdict.firstBreak.reason} at entry ${verdict.firstBreak.index}`}`);
  }
}

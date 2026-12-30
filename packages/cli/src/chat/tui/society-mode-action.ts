export type TuiSocietyModeReceiptMode = "on" | "off" | "auto" | "elastic";
export type TuiSocietyRoutingReceiptMode = "ON" | "OFF" | "AUTO" | "ELASTIC";

export interface TuiSocietyRoutingReceiptInput {
  readonly mode: TuiSocietyRoutingReceiptMode;
  readonly depth?: number;
  readonly maxAgents?: number;
  readonly addressee?: string;
  /** Shown only when the opt-in member copies are on. */
  readonly memberCopies?: boolean;
}

/** What a person reads about who works from now on. It says what `societyFanOutPlan` decides for each message. */
export function renderSocietyModeSetReceipt(mode: TuiSocietyModeReceiptMode): string {
  return `${WHO_WORKS[mode]}\nWho works now: /agents · what is set: /society-config · change it: /society-mode on, off, auto or elastic`;
}

export const WHO_WORKS: Readonly<Record<TuiSocietyModeReceiptMode, string>> = {
  on: "From now on a team works on questions and research that can be split, and you get one answer. One agent still does small talk, and work that changes files or runs commands (unless /society-config member-copies is on).",
  off: "One agent answers each message from now on. Omega still starts helpers when you ask for them.",
  auto: "Omega decides for each message whether a team works on it.",
  elastic: "From now on a team works on questions and research that can be split, with more agents for more parts, and you get one answer. One agent still does small talk, and work that changes files or runs commands.",
};

export function renderSocietyConfigInspect(input: TuiSocietyRoutingReceiptInput): string {
  return [
    "society config",
    `  routing: ${societyRoutingDescription(input.mode)}${input.addressee !== undefined ? ` | talking to ${input.addressee}` : ""}`,
    `  depth: ${input.depth ?? "engine default"}${input.depth !== undefined ? " recursion levels" : ""}`,
    `  agents: ${input.maxAgents !== undefined ? `up to ${input.maxAgents}` : "engine default"}`,
    ...(input.memberCopies === true ? ["  member copies: on (members work in their own copies; one approval card before the workspace changes)"] : []),
    "  full organism routes: /workflow elastic | /workflow society",
    "  task distribution: /task-tree run <task> --route elastic | /task-tree drive --route elastic",
    "  inspect: /society --json | /agents --json | /route last --json",
    "  change: /society-config depth <0-4> | /society-config agents <n>",
  ].join("\n");
}

export function renderSocietyConfigSetReceipt(input: {
  readonly field: "depth" | "agents";
  readonly value: number;
}): string {
  const label = input.field === "depth" ? "society depth" : "society agent budget";
  const value = input.field === "depth"
    ? `${input.value} recursion level${input.value === 1 ? "" : "s"}`
    : `up to ${input.value} agents`;
  return [
    `${label} -> ${value}`,
    "applies to the next fixed or elastic society turn",
    "full organism routes: /workflow elastic | /workflow society",
    "inspect: /society --json | /agents --json",
  ].join("\n");
}

function societyRoutingDescription(mode: TuiSocietyRoutingReceiptMode): string {
  switch (mode) {
    case "ON":
      return "ON fixed society lane";
    case "OFF":
      return "OFF direct lane unless workflow overrides";
    case "AUTO":
      return "AUTO gate decides direct/fixed/elastic per turn";
    case "ELASTIC":
      return "ELASTIC adaptive fork-join lane";
  }
}

/** The receipt of `/society-config member-copies on|off`. */
export function renderSocietyMemberCopiesSetReceipt(on: boolean): string {
  return [
    `society member copies -> ${on ? "on" : "off"}`,
    on
      ? "the next society turn's members change files and run commands in their own copies under .omega/society-copies; each write and command asks for approval, and one card shows the diff before anything reaches the workspace"
      : "society members are read-only; a task that changes files or runs commands is answered by one agent",
    "applies to the next fixed society turn and to society nodes of /task-tree",
    "inspect: /society-config",
  ].join("\n");
}

/**
 * The typed yes to a large team: `/society-config agents <n>` with more agents than start without a question takes effect
 * when the same command is typed a second time. A yes holds in this chat up to its number, as on the card before many
 * agents start (swarm-question.ts), so nobody is asked twice about the same agents.
 */
export class LargeTeamYes {
  private allowed: number;
  private asked: number | undefined;

  /** `allowed`: the number the chat was started with (`--society-max-agents`), which was typed too. */
  constructor(allowed = 0) {
    this.allowed = allowed;
  }

  /** What to say in place of the change; undefined when `agents` may be set now. */
  question(agents: number, chatLimitUsd?: number): string | undefined {
    if (agents <= Math.max(FEW_AGENTS, this.allowed)) {
      this.asked = undefined;
      return undefined;
    }
    if (this.asked === agents) {
      this.allowed = agents;
      this.asked = undefined;
      return undefined;
    }
    this.asked = agents;
    const cap = swarmSpendCap({ agents, chatLimitUsd });
    const many = agents.toLocaleString("en-US");
    return [
      `Up to ${many} agents would work on one message. Nothing has changed yet.`,
      cap.from === "chat"
        ? `They all stop at your limit of ${spendCapWords(cap)}.`
        : `They all stop at ${spendCapWords(cap)}, as no limit is set. To set one in dollars: /budget <usd>`,
      `To allow it, type the same command again: /society-config agents ${agents}`,
    ].join("\n");
  }
}

import { spendCapWords, swarmSpendCap } from "../hard-budget.js";
import { FEW_AGENTS } from "../swarm-question.js";

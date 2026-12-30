import {
  CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER,
  workflowOverrideSocietyRouting,
  type ChatWorkflowRouteOverride,
} from "../workflow-route-override.js";

/** The name of each mode in plain words. */
const WORKFLOW_ROUTE_PLAIN_LABELS: Readonly<Record<ChatWorkflowRouteOverride, string>> = {
  auto: "smart default",
  direct: "just answer",
  organism: "plan first, then agents",
  society: "fixed team",
  elastic: "team that grows with the work",
};

export interface TuiWorkflowModeGuideItem {
  readonly mode: ChatWorkflowRouteOverride;
  readonly command: string;
  readonly label: string;
  readonly useWhen: string;
  readonly runs: string;
  /** The commands that show what ran. */
  readonly inspect: string;
}

const WORKFLOW_MODE_GUIDE: Readonly<Record<ChatWorkflowRouteOverride, TuiWorkflowModeGuideItem>> = {
  auto: {
    mode: "auto",
    command: "/workflow auto",
    label: WORKFLOW_ROUTE_PLAIN_LABELS.auto,
    useWhen: "mixed work",
    runs: "Omega answers directly. It starts agents when you say \"use the task tree\" or \"use the team\", or when the work needs them.",
    inspect: "/now · /route last",
  },
  direct: {
    mode: "direct",
    command: "/workflow direct",
    label: WORKFLOW_ROUTE_PLAIN_LABELS.direct,
    useWhen: "short questions and small edits",
    runs: "Omega answers alone. No agents start.",
    inspect: "/route last",
  },
  organism: {
    mode: "organism",
    command: "/workflow organism",
    label: WORKFLOW_ROUTE_PLAIN_LABELS.organism,
    useWhen: "large work over many files",
    runs: "Omega splits the work into steps, gives them to agents and puts the results together.",
    inspect: "/task-tree · /tasks · /route last",
  },
  society: {
    mode: "society",
    command: "/workflow society",
    label: WORKFLOW_ROUTE_PLAIN_LABELS.society,
    useWhen: "reviews, debates and second opinions",
    runs: "The same team of agents works on each message and gives one answer.",
    inspect: "/society · /agents · /route last",
  },
  elastic: {
    mode: "elastic",
    command: "/workflow elastic",
    label: WORKFLOW_ROUTE_PLAIN_LABELS.elastic,
    useWhen: "large work whose size nobody knows yet",
    runs: "Omega starts as many agents as the work has parts, side by side, and gives one answer.",
    inspect: "/task-tree · /society · /route last",
  },
};

export function workflowModeGuideItems(): readonly TuiWorkflowModeGuideItem[] {
  return CHAT_WORKFLOW_ROUTE_DISCOVERY_ORDER.map((mode) => WORKFLOW_MODE_GUIDE[mode]);
}

/** The chat writes a line of its own this wide at most: it fits a window of 80 columns with its margins. */
const LINE_COLUMNS = 74;

/** `text` in lines that all begin in the column where `lead` ends. */
function hanging(lead: string, text: string): readonly string[] {
  const lines: string[] = [];
  let line = lead;
  for (const word of text.split(" ")) {
    const isFirst = line.length === lead.length;
    if (!isFirst && line.length + 1 + word.length > LINE_COLUMNS) {
      lines.push(line);
      line = `${" ".repeat(lead.length)}${word}`;
    } else line += isFirst ? word : ` ${word}`;
  }
  return [...lines, line];
}

const nameOf = (mode: ChatWorkflowRouteOverride): string => `${mode} (${WORKFLOW_ROUTE_PLAIN_LABELS[mode]})`;

/** With such a sign-in the model has no tools of Omega, so no mode can start an agent. */
const CHAT_ONLY = "With Claude Code as the provider Omega only chats, so no mode starts agents. /login connects a provider that can.";

const GO_ON_WITH_PARKED = "/task-tree drive --route elastic goes on with work that was parked.";

export function renderWorkflowModeInspect(current: ChatWorkflowRouteOverride | undefined, isChatOnly = false): string {
  const inUse = current ?? "auto";
  return [
    `How your next messages run: ${current === undefined ? "auto (default)" : nameOf(current)}`,
    ...(isChatOnly ? hanging("", CHAT_ONLY) : []),
    ...workflowModeGuideItems().flatMap(({ mode, label, useWhen, runs }) => [
      "",
      `${mode === inUse ? "●" : "○"} ${mode.padEnd(8)} ${label}`,
      ...hanging("           ", `For ${useWhen}. ${runs}`),
    ]),
    "",
    "/workflow <mode> changes it. /route last shows how the last message ran.",
    ...(isChatOnly ? [] : [GO_ON_WITH_PARKED]),
  ].join("\n");
}

export function renderWorkflowModeSetReceipt(mode: ChatWorkflowRouteOverride, isChatOnly = false): string {
  const { runs, inspect } = WORKFLOW_MODE_GUIDE[mode];
  return [
    `✓ Your next messages run with ${nameOf(mode)}.`,
    ...hanging("  ", isChatOnly ? CHAT_ONLY : runs),
    ...(isChatOnly ? [] : [`  To see what ran: ${inspect}`]),
    ...(isChatOnly || mode === "auto" || mode === "direct" ? [] : [`  ${GO_ON_WITH_PARKED}`]),
    ...(mode === "auto" ? [] : ["  /workflow auto goes back to the default."]),
  ].join("\n");
}

export function workflowModeUiRoutingState(mode: ChatWorkflowRouteOverride): {
  readonly societyMode: boolean;
  readonly societyAuto: boolean;
} {
  const routing = workflowOverrideSocietyRouting(mode);
  return {
    // The chip reflects an explicit society route; auto (the launch default) has none.
    societyMode: routing.societyModeOn,
    societyAuto: routing.societyAutoMode,
  };
}

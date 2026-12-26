/** Teams of real runs (fixtures/team-runs.json), played into the screen's own handlers as the chat engine calls them. */
import { readFileSync } from "node:fs";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { TeamWatchEvent } from "../../society/member-watch.js";
import { safeTuiHandlers } from "./error-safety.js";
import { readTeamLogs, TeamLogPlayer, type TeamLogPlace } from "./team-log.js";
import type { TeamBoardModel } from "./team-rows.js";
import type { TuiEventHandlers } from "./types.js";

export type RecordedTeam = "team5" | "teams2b" | "way-children" | "fixed5" | "tree30b";

interface Recording {
  readonly start: string;
  /** Milliseconds since the start, kind, team, metadata. */
  readonly board: readonly (readonly [number, string, string, Record<string, unknown>])[];
  /** Milliseconds, question or answer, team, part, from, to, words. */
  readonly asks: readonly (readonly [
    number,
    "question" | "answer",
    string,
    string,
    string,
    string,
    string,
  ])[];
}

const runs = JSON.parse(
  readFileSync(new URL("./fixtures/team-runs.json", import.meta.url), "utf8"),
) as Record<RecordedTeam, Recording>;

export type TeamHandlers = Pick<TuiEventHandlers, "onSocietyBoardEvent" | "onTeamWatch">;

const nothing = (): void => undefined;

/** `handlers` behind the cleaning every text of the engine goes through. */
export function cleaned(handlers: TeamHandlers): Required<TeamHandlers> {
  const safe = safeTuiHandlers({
    onMessage: nothing,
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onStatus: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onExit: nothing,
    ...handlers,
  });
  return {
    onSocietyBoardEvent: (event) => safe.onSocietyBoardEvent?.(event),
    onTeamWatch: (event) => safe.onTeamWatch?.(event),
  };
}

/** All teams in the files of a chat, whole, the oldest first. */
export function keptTeams(place: TeamLogPlace): readonly TeamBoardModel[] {
  return [...readTeamLogs(place, 20)]
    .flatMap(({ board, part }) => (part === 1 && board !== undefined ? [board] : []))
    .reverse();
}

/** The team whose lines are `text`. */
export function playedLog(text: string): TeamBoardModel | undefined {
  const player = new TeamLogPlayer();
  for (const line of text.split("\n")) player.play(line);
  return player.end();
}

export interface RecordedStep {
  /** Milliseconds since the first event. */
  readonly ms: number;
  readonly kind: string;
  readonly team: string;
  readonly data: Record<string, unknown>;
  readonly play: (to: Required<TeamHandlers>) => void;
}

/** Everything of one recorded team, in order of time. */
export function recordedTeam(name: RecordedTeam): {
  readonly start: number;
  readonly steps: readonly RecordedStep[];
} {
  const { start: iso, board, asks } = runs[name];
  const start = Date.parse(iso);
  const steps: RecordedStep[] = board.map(([ms, kind, team, data], sequence) => ({
    ms,
    kind,
    team,
    data,
    play: (to) =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: name === "tree30b" ? "elastic-recorded" : "recorded",
        sequence,
        timestamp: new Date(start + ms).toISOString(),
        kind: `agent.${kind}`,
        nodeId: team,
        metadata: data,
      } as unknown as SocietyBoardEvent),
  }));
  asks.forEach(([ms, kind, team, part, from, to, words], index) => {
    const [question = "", context = ""] = (
      kind === "question" ? words : (asks[index - 1]?.[6] ?? "")
    ).split("\n\nContext: ");
    const asked = {
      at: start + ms,
      of: { teamId: team, memberId: kind === "question" ? from : to, partId: part, task: "" },
      id: `ask-${kind === "question" ? index : index - 1}`,
      to: kind === "question" ? to : from,
      question,
      context,
    };
    const event: TeamWatchEvent =
      kind === "question"
        ? { kind: "ask", ...asked }
        : { kind: "ask-end", ...asked, ok: true, reply: words };
    steps.push({
      ms,
      kind: `ask.${kind}`,
      team,
      data: {},
      play: (handlers) => handlers.onTeamWatch(event),
    });
  });
  return { start, steps: steps.sort((a, b) => a.ms - b.ms) };
}

/** How long this process has worked on it, in ms: what else a busy machine does is not in it. */
export function workOf(act: () => unknown): number {
  const before = process.cpuUsage();
  act();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1_000;
}

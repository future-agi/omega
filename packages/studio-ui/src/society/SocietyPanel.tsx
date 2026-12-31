// A member's panel (UX spec §4.15 "Society"): Member (its role in each society that formed with it, the task it
// holds now and the bids it made), Messages (the last 20, newest first) and Cost (what its work amounted to, from the
// society's events; a spend no event carried is "Spend not reported", never a zero). Under the tabs: every task of the
// member and, while the run is live, the buttons for its work in each team. It shows the member as of the scrubber's position, so dragging back shows what was known then.

import { useState, type ReactElement } from "react";
import type {
  SocietyBoardMember, SocietyBoardView, StudioSocietyControlAction, StudioSocietyFold, StudioSocietyMemberFold
} from "@omega/studio-protocol/client";
import type { PanelTab, SocietyPanelTab } from "../router/routes.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { PanelTabs, type PanelTabItem } from "../state/PanelTabs.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import type { MemberTeam } from "./society-controls.js";
import { memberSpend, societyMemberDetail, type SocietyMemberTask } from "./society-model.js";
import { bidWords, boardMemberWord, controlWords, countedSpendWords, memberStateWord, messageWords, nodeWord, roleWord } from "./society-words.js";

const TABS: readonly PanelTabItem[] = [{ id: "member", label: "Member" }, { id: "messages", label: "Messages" }, { id: "cost", label: "Cost" }];
const SOCIETY_TABS: ReadonlySet<PanelTab> = new Set(TABS.map((item) => item.id));
/** The Messages tab shows this many, newest first. */
export const SOCIETY_MESSAGES_SHOWN = 20;
/** The most tasks of a member the panel lists. */
export const SOCIETY_TASKS_SHOWN = 20;

export interface SocietyPanelProps {
  readonly memberId: string;
  readonly fold: StudioSocietyFold;
  readonly board?: SocietyBoardView;
  readonly boardMembers?: ReadonlyMap<string, SocietyBoardMember>;
  /** The teams this member had tasks in, the latest first. */
  readonly teams?: readonly MemberTeam[] | undefined;
  readonly position: number;
  readonly tab: PanelTab | undefined;
  readonly selectTab: (tab: PanelTab) => void;
  readonly close: () => void;
  readonly runId?: string;
}

export function SocietyPanel({ memberId, fold, board, boardMembers, teams, position, tab, selectTab, close, runId }: SocietyPanelProps): ReactElement {
  const member = fold.members.find((item) => item.memberId === memberId);
  const boardMember = boardMembers?.get(memberId) ?? board?.needsYouRows.find((item) => item.id === memberId) ?? board?.rows.find((item) => item.id === memberId);
  const title = <><span className="panel-kicker">Member</span> {member?.name ?? memberId}</>;
  if (member === undefined) {
    return (
      <PanelFrame title={title} close={close} testId="society-panel">
        <p className="muted">This member is not in the society at event {position}.</p>
      </PanelFrame>
    );
  }
  const current = (tab !== undefined && SOCIETY_TABS.has(tab) ? tab : "member") as SocietyPanelTab;
  return (
    <PanelFrame title={title} close={close} testId="society-panel">
      <PanelTabs name="society" label="Member views" tabs={TABS} current={current} select={selectTab}>
        {current === "member" && <MemberTab member={member} fold={fold} />}
        {current === "messages" && <MessagesTab member={member} fold={fold} />}
        {current === "cost" && <CostTab member={member} boardMember={boardMember} teams={teams} ended={fold.ended} />}
      </PanelTabs>
      {/* Keyed by society and member, so a half-typed steer note never follows the screen to someone else. */}
      <SocietyControls key={JSON.stringify([fold.society, memberId])} {...(runId === undefined ? {} : { runId })} fold={fold} member={boardMember}
        teams={teams ?? (typeof boardMember?.taskId === "string" ? [{ nodeId: boardMember.nodeId, taskId: boardMember.taskId, paused: boardMember.status === "paused", stopped: false }] : [])} />
    </PanelFrame>
  );
}

/**
 * A member's tasks and its buttons. Pause, Resume and Stop act on the member's work in one team, so a member of several has a
 * line of buttons for each: a Resume goes to the team that is paused, not to the one with the latest task. A paused task has a
 * Resume of its own, and a steer note goes to the task chosen here (at first the paused one, else the latest). The run takes a
 * task's id for a team's work, and the society on screen beside it, because two societies of one run can share task ids: a
 * member with no task yet has none to act on.
 */
function SocietyControls({ runId, fold, member, teams }: {
  readonly runId?: string; readonly fold: StudioSocietyFold; readonly member: SocietyBoardMember | undefined; readonly teams: readonly MemberTeam[];
}): ReactElement | null {
  const session = useOptionalConnection();
  const [note, setNote] = useState("");
  const [status, setStatus] = useState<string | undefined>();
  const [chosen, setChosen] = useState<string | undefined>();
  const detail = member === undefined ? undefined : societyMemberDetail(member);
  const tasks = detail?.tasks ?? [];
  const held = detail?.held === true && !fold.ended;
  const task = tasks.find((item) => taskKey(item) === chosen) ?? tasks.filter((item) => item.paused).at(-1) ?? tasks.at(-1);
  const steered = task === undefined ? teams[0] : workOf(task);
  const live = runId !== undefined && !fold.ended && session !== undefined;
  const { society } = fold;
  const send = async (action: StudioSocietyControlAction, work?: MemberWork): Promise<void> => {
    if (!live) return;
    setStatus("Sending…");
    try {
      const request = { action, ...(note.trim() === "" ? {} : { note: note.trim() }) };
      const result = work === undefined
        ? await session.connection.api.societyControl(runId, request)
        : await session.connection.api.societyMemberControl(runId, work.taskId, society === null ? request : { ...request, society });
      setStatus(controlWords(action, result.status, work === undefined ? "" : nodeWord(fold, work.nodeId), { held, paused: teams.some((team) => team.paused) }));
      if (action === "steer") setNote("");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Control refused");
    }
  };
  const choose = (item: SocietyMemberTask) => { setChosen(taskKey(item)); setStatus(undefined); };
  const shown = shownTasks(tasks);
  const several = teams.length > 1;
  const button = (label: string, testId: string, press: () => void, disabled = false) => (
    <button type="button" className="button" data-variant="secondary" data-testid={testId} disabled={disabled} onClick={press}>{label}</button>
  );
  if (!live && tasks.length === 0) return null;
  return (
    <section className="society-controls" data-testid="society-controls" aria-label="Society controls">
      {tasks.length > 0 && <>
        <h3 className="society-subhead">Tasks</h3>
        <ul className="society-list" aria-label="Tasks of this member">
          {shown.map((item) => {
            const words = taskWords(item);
            const where = nodeWord(fold, item.nodeId);
            const work = workOf(item);
            return (
              <li key={taskKey(item)} className="society-item" data-testid="society-task" data-task-id={item.taskId ?? ""} data-node-id={item.nodeId}
                data-state={item.state} data-paused={item.paused}>
                {live
                  ? <button type="button" className="society-row-button" data-testid="society-task-choose" aria-pressed={item === task} onClick={() => choose(item)}>{words}</button>
                  : <span>{words}</span>}
                <span className="muted"> · in {where} · {taskStateWords(item, fold.ended)}</span>
                {live && item.paused && work !== undefined && (
                  <button type="button" className="button" data-variant="secondary" data-testid="society-task-resume" aria-label={`Resume ${words} in ${where}`}
                    onClick={() => { choose(item); void send("resume", work); }}>Resume</button>
                )}
              </li>
            );
          })}
        </ul>
        {tasks.length > shown.length && <p className="muted">{shown.length} of {tasks.length} tasks: the open ones first, then the latest.</p>}
      </>}
      {live && <>
        <h3 className="society-subhead">Control</h3>
        {held && <p role="status" data-testid="society-held-note">This society is held: nobody gets a new task until Release swarm.</p>}
        {(teams.length === 0 ? [undefined] : teams).map((team) => (
          <div key={team?.nodeId ?? ""} role="group" aria-label={team === undefined ? "This member" : `Work in ${nodeWord(fold, team.nodeId)}`} data-testid="society-team-controls"
            data-node-id={team?.nodeId ?? ""} data-paused={team?.paused === true}>
            {team !== undefined && (several || team.paused || team.stopped) && (
              <p className="society-team">{several && `In ${nodeWord(fold, team.nodeId)}`}{several && (team.stopped || team.paused) && ": "}
                {team.stopped ? <strong>stopped</strong> : team.paused && <strong>paused, no new step until Resume</strong>}</p>
            )}
            <div className="society-control-buttons">
              {button("Pause", "society-pause", () => void send("pause", team), team === undefined || team.stopped)}
              {button("Resume", "society-resume", () => void send("resume", team), team === undefined || team.stopped)}
              {button("Stop", "society-stop", () => void send("stop", team), team === undefined || team.stopped)}
            </div>
          </div>
        ))}
        <div className="society-control-buttons">
          {button("Hold swarm", "society-hold", () => void send("hold"))}
          {button("Release swarm", "society-release", () => void send("release"))}
        </div>
        {task !== undefined && <p className="muted" data-testid="society-control-target">A steer note goes to: {taskWords(task)}, in {nodeWord(fold, task.nodeId)}.</p>}
        <label>Steer note<input value={note} onChange={(event) => setNote(event.target.value)} maxLength={2_000} /></label>
        {button("Steer", "society-steer", () => void send("steer", steered), steered === undefined || note.trim() === "")}
        {teams.length === 0 && (
          <p className="muted" data-testid="society-control-reason">{task === undefined
            ? "This member has no task yet, so it cannot be paused, resumed, stopped or steered."
            : "This member's work has no control id, so it cannot be paused, resumed, stopped or steered."}</p>
        )}
        {status !== undefined && <p role="status" data-testid="society-control-status">{status}</p>}
      </>}
    </section>
  );
}

const taskKey = (task: SocietyMemberTask): string => JSON.stringify([task.nodeId, task.taskId ?? task.subtaskId ?? task.objective]);
/** What a member button names: a team, and a task the member had there. */
type MemberWork = Pick<MemberTeam, "nodeId" | "taskId">;
const workOf = ({ nodeId, taskId }: SocietyMemberTask): MemberWork | undefined => (taskId === null ? undefined : { nodeId, taskId });
const taskWords = (task: SocietyMemberTask): string => task.objective ?? task.subtaskId ?? "A task";
const isOpen = (task: SocietyMemberTask): boolean => task.paused || task.state === "running" || task.state === "stopping";

/** The open tasks, then the latest finished ones, as many as the panel lists. */
function shownTasks(tasks: readonly SocietyMemberTask[]): readonly SocietyMemberTask[] {
  return [...tasks.filter(isOpen), ...tasks.filter((task) => !isOpen(task)).reverse()].slice(0, SOCIETY_TASKS_SHOWN);
}

const TASK_STATES: Readonly<Record<SocietyMemberTask["state"], string>> = {
  running: "Running", done: "Done", failed: "Failed", stopping: "Stopping", stopped: "Stopped", abandoned: "Abandoned"
};

/** A pause waits for the end of a running task and holds back the member's next one in the same society. */
function taskStateWords(task: SocietyMemberTask, ended: boolean): string {
  const state = ended && (task.state === "running" || task.state === "stopping") ? "Not finished" : TASK_STATES[task.state];
  if (!task.paused || ended) return state;
  return task.state === "running" ? "Paused: this task ends, the next one waits for Resume" : `${state}, paused: the next task here waits for Resume`;
}

function MemberTab({ member, fold }: { readonly member: StudioSocietyMemberFold; readonly fold: StudioSocietyFold }): ReactElement {
  return (
    <div className="inspect" data-testid="society-member-tab">
      <dl className="society-facts">
        <dt>Role</dt><dd data-testid="society-role">{member.role === null ? "None yet" : roleWord(member.role)}</dd>
        <dt>Now</dt>
        <dd data-testid="society-holding">
          {member.holding.length === 0 ? memberStateWord(member, fold.ended) : member.holding
            .map((held) => `Holds ${held.objective ?? held.subtaskId ?? "a task"} in ${nodeWord(fold, held.nodeId)}`).join(" · ")}
        </dd>
        {member.roles.length > 0 && (
          <><dt>Formed in</dt><dd>{member.roles.map((item) => `${roleWord(item.role)} in ${nodeWord(fold, item.nodeId)}`).join(" · ")}</dd></>
        )}
      </dl>
      <h3 className="society-subhead">Bids</h3>
      {member.bids.length === 0
        ? <p className="muted">No bids yet.</p>
        : (
          <ol className="society-list">
            {member.bids.map((bid) => (
              <li key={bid.frame} className="society-item" data-testid="society-bid" data-role={bid.role} data-outcome={bid.outcome}
                data-score={bid.fitScore ?? ""}>
                <span>{bidWords(bid)}</span>
                <span className="muted"> · {bid.nodeId === null ? "a forming society" : nodeWord(fold, bid.nodeId)}</span>
              </li>
            ))}
          </ol>
        )}
    </div>
  );
}

function MessagesTab({ member, fold }: { readonly member: StudioSocietyMemberFold; readonly fold: StudioSocietyFold }): ReactElement {
  const shown = member.messages.slice(-SOCIETY_MESSAGES_SHOWN).reverse();
  return (
    <div className="inspect" data-testid="society-messages">
      {shown.length === 0
        ? <p className="muted">No messages yet.</p>
        : (
          <ol className="society-list">
            {shown.map((message) => (
              <li key={`${message.frame}:${message.kind}`} className="society-item" data-testid="society-message" data-sequence={message.sequence}
                data-kind={message.kind}>
                <span className="society-message-text">{messageWords(fold, message, member.memberId)}</span>
                <span className="muted"> · {nodeWord(fold, message.nodeId)} · event {message.frame}</span>
              </li>
            ))}
          </ol>
        )}
      {member.messages.length > shown.length && <p className="muted">The last {shown.length} of {member.messages.length}.</p>}
    </div>
  );
}

function CostTab({ member, boardMember, teams, ended }: {
  readonly member: StudioSocietyMemberFold; readonly boardMember: SocietyBoardMember | undefined; readonly teams: readonly MemberTeam[] | undefined; readonly ended: boolean;
}): ReactElement {
  const { given, completed, failed } = member.tasks;
  const spend = boardMember === undefined ? { tokens: null, usd: null, partial: false } : memberSpend(boardMember);
  return (
    <div className="inspect" data-testid="society-cost">
      <dl className="society-facts">
        <dt>Tasks</dt><dd data-testid="society-tasks">{`${given} given · ${completed} done${failed > 0 ? ` · ${failed} failed` : ""}`}</dd>
        <dt>Output</dt><dd data-testid="society-output">{`${member.outputCharacters.toLocaleString("en-US")} characters`}</dd>
        <dt>Bids</dt><dd>{member.bids.length}</dd>
        {boardMember !== undefined && <>
          <dt>Status</dt><dd data-testid="society-member-status">{boardMemberWord(boardMember, member, ended, teams)}</dd>
          <dt>Spend</dt><dd data-testid="society-member-spend">{countedSpendWords(spend)}</dd>
          <dt>Placement</dt><dd>{boardMember.placement ?? "local"}</dd>
        </>}
      </dl>
      <p className="muted" data-testid="society-spend-note">{spend.usd === null && spend.tokens === null
        ? "The society's events carry no tokens and no cost for this member. If it calls a paid model, that is not counted here."
        : "What this member's model calls reported, by finished task. A call that reported nothing is not counted, and is not free."}</p>
    </div>
  );
}

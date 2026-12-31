import type { ReactElement } from "react";
import {
  societyBoardPlacement,
  type SocietyBoardMember,
  type SocietyBoardView,
  type StudioSocietyMemberFold,
} from "@omega/studio-protocol/client";
import { lastBoardLine } from "./society-model.js";
import type { MemberTeam } from "./society-controls.js";
import { boardMemberWord, spendWords } from "./society-words.js";

export interface SocietyMemberTableProps {
  readonly board: SocietyBoardView;
  /** The society's own members by id: their names, and what a member without a task is doing. */
  readonly folded?: ReadonlyMap<string, StudioSocietyMemberFold>;
  readonly ended?: boolean;
  /** Each member's teams, for a member that is paused in one of them. */
  readonly teams?: ReadonlyMap<string, readonly MemberTeam[]> | undefined;
  readonly selectedMemberId: string | undefined;
  readonly onSelect: (memberId: string) => void;
  readonly onPage?: (offset: number) => void;
}

export function SocietyMemberTable({
  board,
  folded,
  ended = false,
  teams,
  selectedMemberId,
  onSelect,
  onPage,
}: SocietyMemberTableProps): ReactElement {
  return (
    <div
      className="society-table-wrap"
      data-testid="society-member-table"
      data-total-rows={board.totalRows}
    >
      <table className="society-table" aria-label="Society members" aria-rowcount={board.totalRows}>
        <thead>
          <tr>
            <th>Member</th>
            <th>Status</th>
            <th>Team</th>
            <th>Task</th>
            <th>Elapsed</th>
            <th>Spend</th>
            <th>Placement</th>
            <th>Last line</th>
          </tr>
        </thead>
        <tbody>
          {board.rows.map((member) => (
            <MemberRow
              key={member.id}
              member={member}
              folded={folded?.get(member.id)}
              ended={ended}
              teams={teams?.get(member.id)}
              selected={member.id === selectedMemberId}
              onSelect={onSelect}
            />
          ))}
        </tbody>
      </table>
      {board.rows.length === 0 && <p className="canvas-empty">No members match this view.</p>}
      <div className="society-table-footer">
        <p className="society-table-window" data-testid="society-member-window">
          {board.totalRows === 0
            ? "No members"
            : `Showing ${board.offset + 1}–${board.offset + board.rows.length} of ${board.totalRows}`}
        </p>
        {onPage !== undefined && board.totalRows > board.rows.length && (
          <nav className="society-table-pages" aria-label="Member table pages">
            <button
              type="button"
              disabled={board.offset === 0}
              onClick={() => onPage(Math.max(0, board.offset - board.rows.length))}
            >
              Previous
            </button>
            <button
              type="button"
              disabled={!board.hasMore}
              onClick={() => onPage(board.offset + board.rows.length)}
            >
              Next
            </button>
          </nav>
        )}
      </div>
    </div>
  );
}

function MemberRow({
  member,
  folded,
  ended,
  teams,
  selected,
  onSelect,
}: {
  readonly member: SocietyBoardMember;
  readonly folded: StudioSocietyMemberFold | undefined;
  readonly ended: boolean;
  readonly teams: readonly MemberTeam[] | undefined;
  readonly selected: boolean;
  readonly onSelect: (id: string) => void;
}): ReactElement {
  const name = folded?.name ?? member.id;
  return (
    <tr
      data-testid="society-member-row"
      data-member-id={member.id}
      data-role={member.role ?? ""}
      data-status={member.status}
      data-selected={selected}
      tabIndex={0}
      onClick={() => onSelect(member.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect(member.id);
      }}
    >
      <td className="society-row-name" title={name}>
        {name}
      </td>
      <td>
        <button
          type="button"
          data-testid="society-member"
          className="society-row-button"
          aria-pressed={selected}
          onClick={() => onSelect(member.id)}
        >
          {boardMemberWord(member, folded, ended, teams)}
        </button>
      </td>
      <td>{member.role ?? "Unassigned"}</td>
      <td title={member.task ?? ""}>{member.task ?? "—"}</td>
      <td>{elapsed(member)}</td>
      <td>{spendWords(member.spend)}</td>
      <td data-testid="society-member-placement">{societyBoardPlacement(member)}</td>
      <td className="society-last-line" title={lastBoardLine(member)}>
        {lastBoardLine(member)}
      </td>
    </tr>
  );
}

function elapsed(member: SocietyBoardMember): string {
  const start = Date.parse(member.startedAt ?? member.firstEventAt);
  const end = Date.parse(member.endedAt ?? member.lastEventAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "—";
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

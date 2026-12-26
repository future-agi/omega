import { useMemo } from "react";
import { runningNow, type RunningNow } from "./bottom-rows.js";
import type { TrayState } from "./background-tray.js";
import { formatPendingLoginStatus, type PendingLoginView } from "./pending-login.js";
import { openHelpers } from "./team-draw.js";
import type { TeamBoardHandle } from "./use-team-board.js";

export interface BottomSources {
  readonly tray: TrayState;
  readonly scheduled: number;
  readonly broken: readonly string[];
  readonly team: TeamBoardHandle;
  /** Every card that waits, the one on the screen too. */
  readonly cards: number;
  readonly cardShown: boolean;
  readonly onTick: (now: number) => void;
}

/** What the first row at the bottom of the chat says about everything that runs beside the answer. */
export function useBottomRunning({
  tray,
  scheduled,
  broken,
  team,
  cards,
  cardShown,
  onTick,
}: BottomSources): {
  readonly running: RunningNow;
  readonly onTick: (now: number) => void;
} {
  const { boards } = team;
  const atWork = boards.boards.filter((board) => board.exists && board.endedAt === undefined);
  const helpers = atWork.reduce((sum, board) => sum + openHelpers(board), 0);
  const helper =
    helpers !== 1
      ? undefined
      : atWork.flatMap((board) => [...board.current()]).find(({ end }) => end === undefined)?.name;
  // A team that is being put together, or that waits for its next helper, runs too.
  const teams = atWork
    .filter((board) => board.over === undefined && openHelpers(board) === 0)
    .map((board) => board.startedAt)
    .join();
  const running = useMemo(
    () =>
      runningNow({
        tray,
        onBoard: (task) => boards.hasTask(task),
        helpers,
        helper,
        teams: teams === "" ? [] : teams.split(",").map(Number),
        cardsHidden: cards - (cardShown ? 1 : 0),
        cardShown,
        scheduled,
        broken,
      }),
    [tray, boards, helpers, helper, teams, cards, cardShown, scheduled, broken],
  );
  return { running, onTick };
}

/** A sign-in that waits, as the row says it at a moment. */
export function signInWords(view: PendingLoginView, escCancels: boolean): (now: number) => string {
  // Without the key that stops it: Esc does.
  return (now) =>
    formatPendingLoginStatus(view, Math.max(now, view.startedAtMs), escCancels).replace(
      / · [^·]*$/u,
      "",
    );
}

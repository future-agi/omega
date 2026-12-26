import { useState, type ReactNode } from "react";
import { fmtTokens } from "./components/StatusBar.js";
import { BottomList, useListPaste, type BottomChoice } from "./components/BottomList.js";
import { contextNow, levelNow, workWords, type RunningNow } from "./bottom-rows.js";
import type { TrayEntry, TrayState } from "./background-tray.js";
import { openHelpers } from "./team-draw.js";
import type { TuiStatus, WithTheme } from "./types.js";
import type { TeamBoardHandle } from "./use-team-board.js";

type Page =
  | { readonly kind: "all" }
  | { readonly kind: "work"; readonly id: string }
  | { readonly kind: "helpers" }
  | { readonly kind: "context" };

export interface BottomListSeams extends WithTheme {
  readonly status: TuiStatus;
  readonly tray: TrayState;
  readonly running: RunningNow;
  readonly team: TeamBoardHandle;
  readonly columns: number;
  readonly rows: number;
  readonly onText: (text: string) => void;
  readonly onPaste: (text: string) => void;
  readonly openSteps: () => void;
  /** What Omega may do: the levels, and what was allowed in this chat. */
  readonly openPermissions: () => void;
  readonly stopWork: (process: string) => void;
  readonly showWork: (process: string) => void;
  /** Stops the message that is being answered, and its helpers with it. */
  readonly stopMessage: () => void;
  readonly shorten: () => void;
}

export interface BottomListHandle {
  readonly isOpen: boolean;
  readonly open: () => void;
  readonly list: ReactNode;
}

const processOf = ({ id }: TrayEntry): string => id.replace(/^(?:task|shell|mcp|activity):/u, "");

/** The list that Down opens from the message: what runs, the steps, what Omega may do, and how much context is left. */
export function useBottomList(): readonly [Page | undefined, (page: Page | undefined) => void] {
  return useState<Page | undefined>(undefined);
}

export function BottomLists({
  page,
  turnTo,
  ...seams
}: BottomListSeams & { readonly page: Page; readonly turnTo: (page: Page | undefined) => void }) {
  const { theme, status, tray, team, columns, rows } = seams;
  const now = Date.now();
  const works = tray.entries.filter((entry) => entry.status === "running");
  const boards = team.boards.boards.filter((board) => board.exists && board.endedAt === undefined);
  // Helpers in the background are tasks of the tray, each with a line of its own.
  const helpers = boards.reduce((sum, board) => sum + openHelpers(board, "of the message"), 0);
  // Between two helpers, and while it is put together, a team works too.
  const isTeam =
    helpers === 0 && boards.some((board) => board.over === undefined && openHelpers(board) === 0);
  const they = isTeam ? "a team" : helpers === 1 ? "1 helper" : `${helpers} helpers`;
  const close = (then?: () => void) => (): void => {
    turnTo(undefined);
    then?.();
  };
  const paste = useListPaste(
    (text) => {
      turnTo(undefined);
      seams.onText(text);
    },
    (text) => {
      turnTo(undefined);
      seams.onPaste(text);
    },
  );
  const common = {
    theme,
    columns,
    rows,
    paste,
  };
  const work = page.kind === "work" ? works.find((entry) => entry.id === page.id) : undefined;
  if (page.kind === "work" && work !== undefined)
    return (
      <BottomList
        key="work"
        {...common}
        title={workWords(work, now)}
        {...(work.kind === "shell" && work.detail !== undefined ? { facts: [work.detail] } : {})}
        choices={[
          // What cannot be taken back is never marked at the start: Enter held a moment longer would do it.
          ...(work.kind === "task"
            ? [
                {
                  id: "show",
                  text: "Show what it does",
                  onChoose: close(() => seams.showWork(processOf(work))),
                },
              ]
            : []),
          { id: "back", text: "Let it run", onChoose: () => turnTo({ kind: "all" }) },
          ...(work.kind === "task" || work.kind === "shell"
            ? [
                {
                  id: "stop",
                  text: "Stop it",
                  onChoose: close(() => seams.stopWork(processOf(work))),
                },
              ]
            : []),
        ]}
        onBack={() => turnTo({ kind: "all" })}
      />
    );
  if (page.kind === "helpers" && (helpers > 0 || isTeam))
    return (
      <BottomList
        key="helpers"
        {...common}
        title={`${they} ${helpers > 1 ? "work" : "works"}`}
        choices={[
          {
            id: "show",
            text: helpers > 1 || isTeam ? "Show what each one does" : "Show what it does",
            onChoose: close(team.openBoard),
          },
          {
            id: "back",
            text: helpers > 1 ? "Let them work" : "Let it work",
            onChoose: () => turnTo({ kind: "all" }),
          },
          {
            id: "stop",
            text:
              helpers > 1
                ? "Stop them, and the answer they work for"
                : "Stop it, and the answer it works for",
            onChoose: close(seams.stopMessage),
          },
        ]}
        onBack={() => turnTo({ kind: "all" })}
      />
    );
  const context = contextNow(status);
  if (page.kind === "context") {
    const parts = status.contextSegments;
    const fills: readonly (readonly [string, number])[] =
      parts === undefined
        ? []
        : [
            ["this chat", parts.history],
            ["what Omega is told", parts.system],
            ["its tools", parts.toolSchemas],
            ["files you pinned", parts.pins],
          ];
    const about = parts?.estimated === false ? "" : "about ";
    return (
      <BottomList
        key="context"
        {...common}
        title={context?.words ?? "Context"}
        facts={[
          ...(context === undefined
            ? []
            : [
                context.max > 0 && parts?.windowKnown !== false
                  ? `this model holds ${fmtTokens(context.max)} tokens`
                  : "nothing says how many tokens this model holds",
              ]),
          ...fills
            .filter(([, many]) => many > 0)
            .map(([what, many]) => `${what} ${about}${fmtTokens(many)}`),
        ]}
        choices={[
          {
            id: "shorten",
            text: "Shorten the chat: Omega goes on with a summary of the older part",
            onChoose: close(seams.shorten),
          },
          { id: "back", text: "Leave it as it is", onChoose: () => turnTo({ kind: "all" }) },
        ]}
        onBack={() => turnTo({ kind: "all" })}
      />
    );
  }
  const choices: readonly BottomChoice[] = [
    ...works.map((entry) => ({
      id: entry.id,
      text: workWords(entry, now),
      onChoose: () => turnTo({ kind: "work", id: entry.id }),
    })),
    ...(helpers > 0 || isTeam
      ? [{ id: "helpers", text: they, onChoose: () => turnTo({ kind: "helpers" }) }]
      : []),
    { id: "steps", text: "All steps of this chat", onChoose: close(seams.openSteps) },
    {
      id: "level",
      text: `What Omega may do: ${levelNow(status)}`,
      onChoose: close(seams.openPermissions),
    },
    {
      id: "context",
      text: context?.words ?? "Context",
      onChoose: () => turnTo({ kind: "context" }),
    },
  ];
  return (
    <BottomList
      key="all"
      {...common}
      title={works.length + helpers > 0 || isTeam ? "Running now" : "Nothing runs beside this chat"}
      choices={choices}
      onBack={close()}
    />
  );
}

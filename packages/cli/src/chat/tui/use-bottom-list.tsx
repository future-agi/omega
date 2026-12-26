import { nameOnScreen } from "../terminal-text-sanitizer.js";
import { useState, type ReactNode } from "react";
import { cellWidth, headOf } from "../cell-width.js";
import { fmtTokens } from "./components/StatusBar.js";
import { BottomList, useListPaste, type BottomChoice } from "./components/BottomList.js";
import { contextOnScreen, levelNow, workWords, type RunningNow } from "./bottom-rows.js";
import type { FileOfChat, FilesOfChat } from "./answer-files.js";
import type { TrayEntry, TrayState } from "./background-tray.js";
import { openHelpers } from "./team-draw.js";
import type { TuiStatus, WithTheme } from "./types.js";
import type { TeamBoardHandle } from "./use-team-board.js";

type Page =
  /** `at`: the line that the person comes back to. */
  | { readonly kind: "all"; readonly at?: string }
  | { readonly kind: "work"; readonly id: string }
  | { readonly kind: "helpers" }
  | { readonly kind: "files"; readonly list: FilesOfChat; readonly at?: string }
  | { readonly kind: "file"; readonly file: FileOfChat; readonly list: FilesOfChat }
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
  /** The board of the helpers. */
  readonly openHelpers: () => void;
  /** What Omega may do: the levels, and what was allowed in this chat. */
  readonly openPermissions: () => void;
  readonly stopWork: (process: string) => void;
  readonly showWork: (process: string) => void;
  /** Stops the message that is being answered, and its helpers with it. */
  readonly stopMessage: () => void;
  readonly shorten: () => void;
  /** The files that this chat names and that are there. They are looked up when the person asks. */
  readonly files: () => FilesOfChat;
  /** What can be done with one of them here; the first is marked. */
  readonly fileChoices: (
    file: FileOfChat,
  ) => readonly { readonly text: string; readonly run: () => void }[];
}

export interface BottomListHandle {
  readonly isOpen: boolean;
  readonly open: () => void;
  readonly list: ReactNode;
}

const processOf = ({ id }: TrayEntry): string => id.replace(/^(?:task|shell|mcp|activity):/u, "");

/** A path that is too long loses its beginning: the name of the file is what a person looks for. */
function endOf(path: string, cells: number): string {
  if (cellWidth(path) <= cells) return path;
  const signs = [...path];
  let room = cells - 1;
  let from = signs.length;
  while (from > 0 && room >= cellWidth(signs[from - 1]!)) room -= cellWidth(signs[(from -= 1)]!);
  return `…${signs.slice(from).join("")}`;
}

/** A whole path, however long: it is there to be read. */
function inRows(text: string, width: number): readonly string[] {
  const rows: string[] = [];
  for (let rest = text; rest !== ""; ) {
    const row = headOf(rest, width) || rest;
    rows.push(row);
    rest = rest.slice(row.length);
  }
  return rows;
}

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
  const back = (at: string) => (): void => turnTo({ kind: "all", at });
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
          { id: "back", text: "Let it run", onChoose: back(work.id) },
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
        onBack={back(work.id)}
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
            onChoose: close(seams.openHelpers),
          },
          {
            id: "back",
            text: helpers > 1 ? "Let them work" : "Let it work",
            onChoose: back("helpers"),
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
        onBack={back("helpers")}
      />
    );
  if (page.kind === "files") {
    const { files, isCut } = page.list;
    return (
      <BottomList
        key="files"
        {...common}
        title="Files of this chat"
        facts={[
          ...(files.length === 0
            ? ["Omega has not changed or named a file in this chat that is there now."]
            : []),
          ...(isCut ? ["These are the newest. There can be more."] : []),
        ]}
        choices={
          files.length > 0
            ? files.map((file) => ({
                id: file.path,
                text: endOf(nameOnScreen(file.name), columns - 4),
                onChoose: () => turnTo({ kind: "file", file, list: page.list }),
              }))
            : [{ id: "back", text: "Back", onChoose: back("files") }]
        }
        {...(page.at === undefined ? {} : { startAt: page.at })}
        onBack={back("files")}
      />
    );
  }
  if (page.kind === "file") {
    const { file, list } = page;
    return (
      <BottomList
        key={`file ${file.path}`}
        {...common}
        title={endOf(nameOnScreen(file.name), columns - 4)}
        facts={[
          ...inRows(file.path, Math.max(8, columns - 4)),
          ...(file.showsItself
            ? []
            : ["A file of this kind can run something, so Omega shows it only in its folder."]),
        ]}
        choices={seams.fileChoices(file).map(({ text, run }) => ({
          id: text,
          text,
          onChoose: close(run),
        }))}
        onBack={() => turnTo({ kind: "files", list, at: file.path })}
      />
    );
  }
  const context = contextOnScreen(status);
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
          { id: "back", text: "Leave it as it is", onChoose: back("context") },
        ]}
        onBack={back("context")}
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
      id: "files",
      text: "Files of this chat",
      onChoose: () => turnTo({ kind: "files", list: seams.files() }),
    },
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
      {...(page.kind === "all" && page.at !== undefined ? { startAt: page.at } : {})}
      onBack={close()}
    />
  );
}

/**
 * The team board in the chat: keeps the boards, knows when one is open, and does what its keys ask for. The App only
 * passes events in and draws what comes out.
 */
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { SocietyTree } from "../../society/contract.js";
import type { TeamWatchEvent } from "../../society/member-watch.js";
import { ownField } from "../../own-fields.js";
import type { TuiSocietyControl } from "./society-control.js";
import { SOCIETY_TREE_THROTTLE_MS } from "./society-tree-throttle.js";
import { TeamBoards } from "./team-boards.js";
import type { TeamWord } from "./team-command.js";
import type { TeamLogPlace } from "./team-log.js";
import {
  FIRST_VIEW,
  isBackgroundTask,
  openElsewhere,
  openHelpers,
  teamInRun,
  type TeamView,
  type TeamWait,
} from "./team-draw.js";
import type { TeamInRun } from "./run-state.js";
import { openedView, type TeamEffect } from "./team-keys.js";
import type { TeamBoardModel, TeamCard, TeamHelper } from "./team-rows.js";
import type { TuiApprovalRequest, TuiMessage, TuiStatus } from "./types.js";

/** What `/team` says before a team exists. */
export const NO_TEAM_YET = [
  "No team in this chat yet. In a team several helpers work at the same time; that uses more of your plan.",
  "Ask in your own words, for example: use a team to look for mistakes in src, one helper for each file",
].join("\n");
/** For a chat of a version that did not keep its teams. */
export const TEAMS_NOT_KEPT =
  "Nothing is kept of the team in this chat. Teams are kept from this version on.";

/** What `/team help` says. */
export const TEAM_HELP = [
  "On the team board you see who of your helpers does what. /team opens it, /team stop ends them and asks first.",
  "For a new team ask in your own words, or put the job behind it, like /team look for mistakes in src",
].join("\n");
const BOARD_IS_CLOSED =
  "The board is closed, the helpers go on. /team opens it, /team stop ends them.";
const NOBODY_WORKS = "No helper works now.";

/** What `/team <job>` asks Omega for. */
export function teamRequest(job: string): string {
  return `Use a team of helpers for this, several at the same time: ${job}`;
}

/** For a chat that was opened again and has no team in its folder: whether there was one is not known. */
export const NO_TEAM_KEPT = [
  "No team is kept in this chat. Teams are kept from this version on; of an older one only what came out stands above.",
  "For a new team ask in your own words, for example: use a team to look for mistakes in src, one helper for each file",
].join("\n");
/** Rows of a chat that was opened again have such ids. */
const FROM_BEFORE = /^(?:resumed-|tool-output-)/u;
/** Tools whose helpers are on the board. */
const TEAM_TOOLS: ReadonlySet<string> = new Set(["delegate_to_society", "wide_research"]);

/** What the controller of a chat on this machine offers beside its declared surface. */
export function teamLogPlaceOf(controller: unknown): TeamLogPlace | undefined {
  const place =
    typeof controller === "object" && controller !== null
      ? (controller as { readonly teamLog?: unknown }).teamLog
      : undefined;
  return typeof place === "object" &&
    place !== null &&
    typeof (place as Partial<TeamLogPlace>).directory === "function"
    ? (place as TeamLogPlace)
    : undefined;
}

export interface TeamBoardSeams {
  /** The chat that is open now: another one has other teams. */
  readonly chat: () => string | undefined;
  readonly place: TeamLogPlace | undefined;
  readonly messages: () => readonly TuiMessage[];
  readonly control: TuiSocietyControl | undefined;
  readonly say: (text: string) => void;
  /** Requests that the provider sent back and that are sent again. */
  readonly wait?: TeamWait | undefined;
  readonly copy: (text: string) => void;
  /** Stops the message that is being answered, and its helpers with it. */
  readonly stopAll: () => void;
  /** Stops one background task. */
  readonly stopLane: (id: string) => void;
}

/** After something on top of the chat has closed, Esc does nothing in the chat for this long, and each Esc begins it again. */
const ESC_QUIET_MS = 1_000;
/** The Esc that stops counts from this long after the question stands there. */
const STOP_READ_MS = 600;

export interface TeamBoardHandle {
  readonly boards: TeamBoards;
  readonly open: boolean;
  /** The board on the screen, or the one that would open. */
  readonly board: TeamBoardModel | undefined;
  readonly view: { current: TeamView };
  /** The newest message has a team: Ctrl+O opens it, and otherwise the steps. */
  readonly ownsKey: boolean;
  /** What the rows above the input say of that team while Omega works. */
  readonly inRun: TeamInRun | undefined;
  readonly openBoard: () => void;
  /** `/team` with a word about the team that is there. */
  readonly typed: (word: TeamWord | undefined) => void;
  readonly closeBoard: () => void;
  /** How much of the open team's file is read; undefined once it is whole. */
  readonly part: () => number | undefined;
  /** Helpers that work now and stand on other boards than the open one. */
  readonly elsewhere: () => number;
  readonly onEffect: (effect: TeamEffect) => void;
  readonly onEvent: (event: SocietyBoardEvent) => void;
  readonly onWatch: (event: TeamWatchEvent) => void;
  readonly onTree: (tree: SocietyTree | undefined) => void;
  readonly onStatus: (status: Partial<TuiStatus>) => void;
  readonly onMessage: (message: TuiMessage) => void;
  readonly onCards: (cards: readonly TeamCard[]) => void;
  /** What the person answered to a card. */
  readonly onAnswer: (id: string, decision: string) => void;
  /** Whether an Esc in the chat is used up here: helpers work, and it only asks whether to stop them. */
  readonly holdsEsc: (at: number) => boolean;
  /** Whether that question stands there. */
  readonly stopAsked: () => boolean;
  /** Another key was pressed: they go on. */
  readonly dropStop: () => void;
  readonly quietEsc: () => void;
}

export function useTeamBoard(seams: TeamBoardSeams): TeamBoardHandle {
  const latest = useRef(seams);
  latest.current = seams;
  const [, bump] = useReducer((drawn: number) => drawn + 1, 0);
  const [open, setOpen] = useState(false);
  const shown = useRef<TeamBoardModel | undefined>(undefined);
  const views = useRef(new WeakMap<TeamBoardModel, TeamView>());
  const view = useRef<TeamView>(FIRST_VIEW);
  /** The board went away for a question in the chat and comes back after it. */
  const comesBack = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const handle = useMemo(() => {
    let busySince = Date.now();
    const boards = new TeamBoards(
      () => ({
        text: (lastWish(latest.current.messages())?.text ?? "").replace(/^\/team\s+/u, ""),
        at: busySince,
      }),
      latest.current.place,
    );
    /** Many events come at once; the screen is drawn at most about eight times a second. */
    const redraw = (): void => {
      timer.current ??= setTimeout(() => {
        timer.current = undefined;
        bump();
      }, SOCIETY_TREE_THROTTLE_MS);
    };
    let isOpen = false;
    /** The board that was opened while its file was still read. */
    let halfRead: TeamBoardModel | undefined;
    /** Boards that were closed while their team worked: afterwards what came out is looked at first. */
    const worked = new WeakSet<TeamBoardModel>();
    const show = (board: TeamBoardModel): void => {
      // While it is closed the place that hide() kept counts, not the one it was closed at.
      if (isOpen && shown.current !== undefined) views.current.set(shown.current, view.current);
      shown.current = board;
      halfRead = boards.reading?.board === board ? board : undefined;
      const { reader, ...kept } = views.current.get(board) ?? FIRST_VIEW;
      const over = board.endedAt !== undefined && worked.delete(board);
      // Where it opens is decided once it is whole.
      view.current =
        halfRead !== undefined
          ? FIRST_VIEW
          : openedView(
              over
                ? { ...kept, half: "team", chosen: "omega" }
                : { ...kept, ...(reader !== undefined ? { reader } : {}) },
              { board },
            );
      isOpen = true;
      setOpen(true);
      bump();
    };
    const hide = (): void => {
      const board = shown.current;
      isOpen = false;
      if (board !== undefined && board.endedAt === undefined) worked.add(board);
      if (board !== undefined) {
        // Opened again by the person it follows the newest message; after a question it stands exactly as before.
        const { top, message, ...rest } = view.current;
        views.current.set(board, {
          ...(comesBack.current
            ? {
                ...rest,
                ...(top !== undefined ? { top } : {}),
                ...(message !== undefined ? { message } : {}),
              }
            : rest),
          seen: board.feed.total,
        });
      }
      setOpen(false);
    };
    /** The run did not take a key: the row at the bottom must not say that it did. */
    const refused = (notice: string): void => {
      view.current = { ...view.current, notice };
      redraw();
    };
    let busy = false;
    let answer: string | undefined;
    let stopped = false;
    let cards = "";
    let quietUntil = 0;
    /** The question whether all helpers of one team stop. */
    let stopAsked: { readonly board: TeamBoardModel; readonly at: number } | undefined;
    const stopAskedAt = (): number | undefined =>
      stopAsked !== undefined && stopAsked.board === boards.message ? stopAsked.at : undefined;
    /** The teams that work now: that of the message first, then the newest. */
    const atWork = (): readonly TeamBoardModel[] =>
      [
        ...(boards.message === undefined ? [] : [boards.message]),
        ...[...boards.behind].reverse(),
      ].filter((board) => openHelpers(board) > 0);
    /** Stops background tasks: all of a team, or one. */
    const stopLanes = (board: TeamBoardModel, only?: TeamHelper): void => {
      for (const helper of only === undefined ? [...board.current()] : [only]) {
        if (!isBackgroundTask(helper) || helper.end !== undefined) continue;
        board.stopping(helper);
        latest.current.stopLane(helper.memberId);
      }
    };
    const readOn = (): void => {
      const board = halfRead;
      redraw();
      if (!isOpen || board === undefined || boards.reading?.board === board) return;
      if (boards.boards.includes(board)) {
        show(board);
        return;
      }
      // Nobody worked in it: the one before it.
      hide();
      openBoard();
    };
    const openBoard = (): void => {
      boards.restore(readOn);
      const board = boards.toOpen;
      if (board !== undefined) {
        show(board);
        return;
      }
      const rows = latest.current.messages();
      latest.current.say(
        // A chat on this machine keeps every team, so one that was refused now never was one.
        rows.some(
          ({ id, tool }) =>
            tool !== undefined &&
            (latest.current.place === undefined || FROM_BEFORE.test(id)) &&
            (TEAM_TOOLS.has(tool.name) || tool.name.startsWith("society:")),
        )
          ? TEAMS_NOT_KEPT
          : // Rows of a chat that was opened again say nothing about its teams.
            rows.some(({ id }) => FROM_BEFORE.test(id))
            ? NO_TEAM_KEPT
            : NO_TEAM_YET,
      );
    };
    latest.current.place?.onDeleted?.(() => {
      shown.current = halfRead = undefined;
      comesBack.current = false;
      isOpen = false;
      setOpen(false);
      bump();
    });
    return {
      boards,
      typed: (word: TeamWord | undefined): void => {
        const [working] = atWork();
        if (word === "help") latest.current.say(TEAM_HELP);
        else if (word === "close")
          latest.current.say(working !== undefined ? BOARD_IS_CLOSED : NOBODY_WORKS);
        else if (word !== "stop") openBoard();
        else if (working === undefined) latest.current.say(NOBODY_WORKS);
        else {
          show(working);
          // The board asks, as `x` on Omega's row does: a helper that was stopped cannot go on.
          view.current = {
            ...view.current,
            half: "team",
            chosen: "omega",
            question: { at: Date.now() },
          };
        }
      },
      holdsEsc: (at: number): boolean => {
        const board = boards.message;
        // Background tasks go on when the message is stopped, so nobody is asked about them.
        const working = board === undefined ? 0 : openHelpers(board, "of the message");
        if (working > 0 && at < quietUntil) {
          quietUntil = at + ESC_QUIET_MS;
          return true;
        }
        const asked = stopAskedAt();
        if (working > 0 && asked !== undefined && at - asked < STOP_READ_MS) return true;
        const asks = working > 0 && asked === undefined;
        stopAsked = asks && board !== undefined ? { board, at } : undefined;
        bump();
        return asks;
      },
      stopAsked: (): boolean => stopAskedAt() !== undefined,
      dropStop: (): void => {
        if (stopAsked === undefined) return;
        stopAsked = undefined;
        bump();
      },
      quietEsc: (): void => {
        quietUntil = Date.now() + ESC_QUIET_MS;
      },
      openBoard,
      closeBoard: hide,
      part: (): number | undefined =>
        shown.current !== undefined && boards.reading?.board === shown.current
          ? boards.reading.part
          : undefined,
      elsewhere: (): number =>
        shown.current === undefined ? 0 : openElsewhere(boards.boards, shown.current),
      onEffect: (effect: TeamEffect): void => {
        const { control, copy, stopAll } = latest.current;
        switch (effect.kind) {
          case "close":
            hide();
            return;
          case "question":
            comesBack.current = true;
            hide();
            return;
          case "stop all": {
            const board = shown.current;
            if (board === undefined) return;
            stopLanes(board);
            if (board === boards.message && openHelpers(board, "of the message") > 0) stopAll();
            return;
          }
          case "copy":
            copy(effect.text);
            return;
          case "hold":
          case "release":
            if (control?.[effect.kind]() === false) refused("The team could not be held.");
            return;
          case "other team": {
            const at = shown.current === undefined ? 0 : boards.boards.indexOf(shown.current);
            const next = boards.boards[(at - 1 + boards.boards.length) % boards.boards.length];
            if (next !== undefined) show(next);
            return;
          }
          default: {
            if (effect.kind === "stop" && isBackgroundTask(effect.helper)) {
              if (shown.current !== undefined) stopLanes(shown.current, effect.helper);
              return;
            }
            const { taskId } = effect.helper;
            if (control === undefined || taskId === undefined) return;
            if (effect.kind === "write") {
              void Promise.resolve(control.steer(taskId, effect.text)).then(
                (outcome) => {
                  const delivered =
                    typeof outcome === "object" &&
                    outcome !== null &&
                    ownField(outcome as { readonly status?: unknown }, "status") === "delivered";
                  if (delivered) boards.said(effect.helper, effect.text);
                  view.current = {
                    ...view.current,
                    notice: delivered
                      ? `${effect.helper.name} has read your words.`
                      : `Your words did not reach ${effect.helper.name}.`,
                  };
                  redraw();
                },
                () => {
                  view.current = {
                    ...view.current,
                    notice: `Your words did not reach ${effect.helper.name}.`,
                  };
                  redraw();
                },
              );
            } else if (control[effect.kind](taskId) === false)
              refused(`${effect.helper.name} has no task any more.`);
          }
        }
      },
      onEvent: (event: SocietyBoardEvent): void => {
        boards.event(event);
        redraw();
      },
      onWatch: (event: TeamWatchEvent): void => {
        boards.watch(event);
        redraw();
      },
      onTree: (tree: SocietyTree | undefined): void => {
        boards.tree(tree);
        redraw();
      },
      onMessage: (message: TuiMessage): void => {
        if (message.role === "assistant" && message.id.startsWith("a-final-"))
          answer = message.text;
        if (message.id.startsWith("interrupt-")) stopped = true;
      },
      onStatus: (status: Partial<TuiStatus>): void => {
        if (typeof status.busy !== "boolean" || status.busy === busy) return;
        busy = status.busy;
        stopAsked = undefined;
        if (busy) {
          answer = undefined;
          stopped = false;
          busySince = Date.now();
          boards.messageBegan();
          return;
        }
        boards.messageEnded(
          stopped ? "stopped by you" : answer === undefined ? "failed" : "ended",
          answer,
        );
        redraw();
      },
      onAnswer: (id: string, decision: string): void => {
        boards.answered(id, ANSWER_WORDS.get(decision) ?? decision);
      },
      onCards: (open: readonly TeamCard[]): void => {
        const now = open.map((card) => card.id).join("\n");
        if (now === cards) return;
        cards = now;
        boards.asking(open);
        if (open.length === 0 && comesBack.current) {
          comesBack.current = false;
          if (shown.current !== undefined) show(shown.current);
        }
        redraw();
      },
    };
  }, []);
  useEffect(() => () => handle.boards.leaving(), [handle]);
  // Another chat was opened: it has its own teams. While a team works its chat cannot change.
  const chat = seams.chat();
  const lastChat = useRef(chat);
  if (lastChat.current !== chat && handle.boards.message === undefined) {
    lastChat.current = chat;
    handle.boards.forget();
  }

  // The row about the last team stands until the next message is sent.
  const wish = lastWish(seams.messages())?.id;
  const lastSent = useRef(wish);
  if (lastSent.current !== wish) {
    lastSent.current = wish;
    handle.boards.sent();
  }
  const { boards } = handle;
  const board = boards.ofNewest?.exists === true ? boards.ofNewest : undefined;
  const { version } = board ?? {};
  const asked = handle.stopAsked();
  const { wait } = seams;
  // A new one only when it says something new: whoever is given it draws again.
  const inRun = useMemo(
    () =>
      board === undefined
        ? undefined
        : teamInRun(
            board,
            () => ({
              said: boards.sentence(board, Date.now()),
              others: openElsewhere(boards.boards, board),
              wait,
            }),
            asked,
          ),
    [boards, board, version, asked, wait],
  );
  return {
    ...handle,
    open,
    board: open ? shown.current : boards.inRow,
    ownsKey: board !== undefined,
    inRun,
    view,
  };
}

/** A person who presses Esc many times to get out of a board, a reader or a question stops nothing in the chat with it. */
export function useQuietEsc(team: TeamBoardHandle, covered: boolean): void {
  const was = useRef(covered);
  if (was.current && !covered) team.quietEsc();
  was.current = covered;
}

/** The person's newest message; a command is none. */
function lastWish(messages: readonly TuiMessage[]): TuiMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (
      message.role === "user" &&
      (!message.text.startsWith("/") || message.text.startsWith("/team "))
    )
      return message;
  }
  return undefined;
}

/**
 * Tells the board that a card waits. While the board is open no card opens by itself; only when the person has set a
 * time after which an unanswered card is a no does it take over at once, because that time is counted on the card.
 */
export function useTeamCards(
  team: TeamBoardHandle,
  approvals: readonly TuiApprovalRequest[],
  hasSetTime: boolean,
): void {
  useEffect(() => {
    team.onCards(
      approvals.map((card) => ({
        id: card.id,
        what: cardWords(card.command),
        ...(card.askedBy !== undefined ? { by: card.askedBy } : {}),
      })),
    );
    if (approvals.length > 0 && team.open && hasSetTime) team.onEffect({ kind: "question" });
  }, [approvals, team.open, hasSetTime]);
}

/**
 * Whether `card` comes up where the board, or the search in the chat, was a moment ago. It waited behind it, or came within a
 * second after it: the keys on their way were meant for that, so the card must not take them for an answer.
 */
export function useCardAfterBoard(isCovered: boolean, card: string | undefined): boolean {
  const left = useRef<{ open: boolean; at: number; card: string | undefined }>({
    open: false,
    at: Number.NEGATIVE_INFINITY,
    card: undefined,
  });
  if (isCovered) {
    left.current = { open: true, at: 0, card };
    return false;
  }
  if (left.current.open) left.current = { open: false, at: Date.now(), card };
  else if (card !== undefined && Date.now() - left.current.at < ESC_QUIET_MS)
    left.current.card ??= card;
  return card !== undefined && left.current.card === card;
}

/** `Web fetch (web_fetch) url="https://example.com/x"` → `https://example.com/x`: what it is about. */
function cardWords(command: string): string {
  return (
    /^[^"]*\((?:web_fetch|web_scrape|fetch_url)\) url="([^"]+)"$/u.exec(command)?.[1] ?? command
  );
}

const ANSWER_WORDS: ReadonlyMap<string, string> = new Map([
  ["once", "yes, once"],
  ["session", "yes, for this chat"],
  ["always", "yes, always"],
  ["deny", "no"],
]);

/** Who asks on a card, for somebody who has never heard of this helper; undefined for a question of Omega itself. */
export function whoAsks(team: TeamBoardHandle, card: TuiApprovalRequest): string | undefined {
  // The card of a background task names that task already, as it always did.
  if (card.askedBy?.lane !== undefined) return undefined;
  for (const board of team.boards.boards) {
    if (board.endedAt !== undefined) continue;
    const helper = [...board.helpers.values()].find((one) => one.needs?.id === card.id);
    if (helper === undefined) continue;
    const all = board.counts().all;
    return all > 1 ? `${helper.name}, one of your ${all} helpers` : `${helper.name}, your helper`;
  }
  return undefined;
}

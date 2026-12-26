/**
 * What a key or a click does on the team board (pure): the view it leads to, and what the chat has to do for it.
 * Every key is taken against the board as it is at that moment, and what a key acts on is the helper that was marked,
 * never "the row that stands there now".
 */
import type { Key } from "ink";
import {
  drawTeam,
  feedOf,
  isBackgroundTask,
  lifeOf,
  markedMessage,
  openHelpers,
  stillWorks,
  whoToWhom,
  type TeamScreen,
  type TeamView,
} from "./team-draw.js";
import { placeOf, TEAM_FILTERS, TEAM_SORTS } from "./team-list.js";
import type { TeamHelper } from "./team-rows.js";
import { teamRow } from "./error-safety.js";

export type TeamEffect =
  | { readonly kind: "close" }
  /** The open question stands in the chat. */
  | { readonly kind: "question" }
  | { readonly kind: "stop all" }
  | { readonly kind: "stop" | "pause" | "resume"; readonly helper: TeamHelper }
  /** No new task begins, or they begin again. */
  | { readonly kind: "hold" | "release" }
  | { readonly kind: "write"; readonly helper: TeamHelper; readonly text: string }
  | { readonly kind: "copy"; readonly text: string }
  | { readonly kind: "other team" };

export interface TeamPress {
  readonly view: TeamView;
  readonly effect?: TeamEffect;
}

/** A question that asks for `y` is read first: a key that was typed ahead does not answer it. */
export const QUESTION_READ_MS = 600;

export type TeamKey = Partial<
  Pick<
    Key,
    | "upArrow"
    | "downArrow"
    | "leftArrow"
    | "rightArrow"
    | "pageUp"
    | "pageDown"
    | "home"
    | "end"
    | "return"
    | "escape"
    | "tab"
    | "backspace"
    | "delete"
    | "ctrl"
    | "meta"
  >
>;

/** What happened before is over with the next key, and so is a question about somebody who has ended meanwhile. */
function atRest({ board, view }: TeamScreen): TeamView {
  const { notice: _, stopping: _stopping, question, ...rest } = view;
  return question !== undefined && stillWorks(board, question.helper)
    ? { ...rest, question }
    : rest;
}

export function pressTeam(before: TeamScreen, ch: string, key: TeamKey): TeamPress {
  const view = atRest(before);
  // While its file is read there is nothing to choose yet; the way back is always open.
  if (before.part !== undefined && key.escape !== true && key.ctrl !== true && ch !== "q")
    return { view };
  const screen = { ...before, view };
  if (key.ctrl === true && (ch === "c" || ch === "o" || ch === "a"))
    return { view: { ...view, ...closedView(view) }, effect: { kind: "close" } };
  if (view.keysShown) return { view: { ...view, keysShown: false } };
  if (view.question !== undefined) return pressAtQuestion(screen, ch, key);
  if (before.view.question !== undefined && (ch === "y" || ch === "Y"))
    return { view: { ...view, notice: "Nobody had to be stopped any more." } };
  if (view.input !== undefined) return pressInInput(screen, ch, key);
  if (key.escape === true || ch === "q")
    return back(screen, ch === "q" && view.reader === undefined);
  if (key.ctrl === true || key.meta === true) return { view };
  if (key.return === true) return enter(screen);
  if (key.tab === true || key.leftArrow === true || key.rightArrow === true)
    return { view: otherHalf(screen, key) };
  const page = Math.max(1, Math.floor(screen.rows / 2));
  const by =
    key.upArrow === true || ch === "k"
      ? -1
      : key.downArrow === true || ch === "j"
        ? 1
        : key.pageUp === true
          ? -page
          : key.pageDown === true
            ? page
            : key.home === true || ch === "g"
              ? Number.NEGATIVE_INFINITY
              : key.end === true || ch === "G"
                ? Number.POSITIVE_INFINITY
                : 0;
  if (by !== 0) return { view: move(screen, by) };
  return pressLetter(screen, ch);
}

/** Esc: whole width, step, message or helper, search and filter, then the board itself. */
function back(screen: TeamScreen, close: boolean): TeamPress {
  const { view, board } = screen;
  const { reader, ...rest } = view;
  if (!close) {
    if (view.wide)
      return { view: { ...rest, ...(reader !== undefined ? { reader } : {}), wide: false } };
    if (reader?.kind === "helper" && reader.step !== undefined) {
      const { step: _step, scroll: _scroll, ...helper } = reader;
      return { view: { ...rest, reader: helper } };
    }
    if (view.from !== undefined) {
      const { from, ...before } = rest;
      return { view: { ...before, ...(from !== undefined ? { reader: from } : {}) } };
    }
    if (reader !== undefined && !(reader.kind === "helper" && [...board.current()].length === 1))
      return { view: { ...rest, wide: false } };
    if (view.search !== "" || view.filter !== undefined)
      return { view: { ...rest, search: "", filter: undefined } };
  }
  return {
    view: { ...rest, ...(reader !== undefined ? { reader } : {}), ...closedView(view) },
    effect: { kind: "close" },
  };
}

function closedView(view: TeamView): Partial<TeamView> {
  return { seen: view.seen };
}

function chosenItem(screen: TeamScreen) {
  const { items } = drawTeam({
    ...screen,
    view: { ...screen.view, wide: false, keysShown: false, half: "team" },
  });
  const at = placeOf(items, screen.view.chosen);
  return { items, at, item: items[at] };
}

function enter(screen: TeamScreen): TeamPress {
  const { view, board } = screen;
  if (view.reader?.kind === "helper" && view.reader.step === undefined) {
    const helper = board.helper(view.reader.id);
    const life = helper === undefined ? [] : lifeOf(board, helper);
    const chosen = life[view.reader.at ?? life.length - 1];
    if (chosen?.message !== undefined)
      return {
        view: {
          ...view,
          reader: { kind: "message", no: chosen.message.no, scroll: 0 },
          from: view.reader,
        },
      };
    if (chosen?.step !== undefined)
      return { view: { ...view, reader: { ...view.reader, step: chosen.step.id, scroll: 0 } } };
    return { view };
  }
  if (view.reader !== undefined) return { view: { ...view, wide: !view.wide } };
  if (view.half === "messages") {
    const message = markedMessage(feedOf(screen), view.message);
    return {
      view:
        message === undefined
          ? view
          : {
              ...view,
              message: message.no,
              top: view.top ?? message.no,
              reader: { kind: "message", no: message.no, scroll: 0 },
            },
    };
  }
  const { item } = chosenItem(screen);
  if (item === undefined) return { view };
  if ((item.kind === "omega" && board.omegaAsks !== undefined) || item.helper?.needs !== undefined)
    return { view, effect: { kind: "question" } };
  if (item.helper !== undefined)
    return { view: { ...view, chosen: item.key, reader: { kind: "helper", id: item.helper.id } } };
  if (item.kind === "omega") return { view: { ...view, half: "messages" } };
  const key = item.kind === "more" ? item.key.replace(/^more /u, "") : item.key;
  const open = new Set(view.open);
  if (!open.delete(key)) open.add(key);
  return { view: { ...view, open, chosen: key } };
}

function otherHalf(screen: TeamScreen, key: TeamKey): TeamView {
  const { view } = screen;
  const to =
    key.leftArrow === true
      ? "team"
      : key.rightArrow === true
        ? "messages"
        : view.half === "team"
          ? "messages"
          : "team";
  return { ...view, half: to };
}

function clamp(at: number, length: number): number {
  return Math.max(0, Math.min(length - 1, at));
}

function move(screen: TeamScreen, by: number): TeamView {
  const { view, board } = screen;
  const { reader } = view;
  if (reader?.kind === "message") {
    const list = feedOf(screen);
    const near = markedMessage(list, reader.no);
    // One that is opened from a helper need not be in the list: up goes to the one before it.
    const at =
      near === undefined ? 0 : list.indexOf(near) + (near.no !== reader.no && by < 0 ? 1 : 0);
    // A long text scrolls by the page; up and down go to the message before and after.
    if (Math.abs(by) > 1 && Number.isFinite(by))
      return { ...view, reader: { ...reader, scroll: Math.max(0, reader.scroll + by) } };
    const next = list[clamp(at + by, list.length)];
    return next === undefined
      ? view
      : { ...view, message: next.no, reader: { kind: "message", no: next.no, scroll: 0 } };
  }
  if (reader?.kind === "helper" && reader.step !== undefined)
    return {
      ...view,
      reader: { ...reader, scroll: Math.max(0, Math.min(1e6, (reader.scroll ?? 0) + by)) },
    };
  if (reader?.kind === "helper") {
    const helper = board.helper(reader.id);
    const length = helper === undefined ? 0 : lifeOf(board, helper).length;
    const next = clamp((reader.at ?? length - 1) + by, length);
    const { at: _, ...rest } = reader;
    return { ...view, reader: next >= length - 1 ? rest : { ...rest, at: next } };
  }
  if (view.half === "messages") return moveInFeed(screen, by);
  const { items, at } = chosenItem(screen);
  return { ...view, chosen: items[clamp(at + by, items.length)]?.key ?? "omega" };
}

/** In the messages: one step up and the list stands still; at the newest one it follows again. One picture, however long the way. */
function moveInFeed(screen: TeamScreen, by: number): TeamView {
  const { view } = screen;
  const frame = drawTeam(screen);
  const list = frame.messages;
  const marked = markedMessage(list, view.message);
  if (marked === undefined) return view;
  const next = list[clamp(list.indexOf(marked) + by, list.length)]!;
  const { message: _, top, ...rest } = view;
  if (next === list.at(-1)) return { ...rest, message: next.no };
  const first = top ?? frame.top ?? next.no;
  if (next.no < first) return { ...rest, message: next.no, top: next.no };
  const onScreen = [...frame.right.values()].includes(next.no);
  return {
    ...rest,
    message: next.no,
    top: onScreen ? first : (frame.topFor?.(next.no) ?? next.no),
  };
}

function pressLetter(screen: TeamScreen, ch: string): TeamPress {
  const { view, board, controls } = screen;
  switch (ch) {
    case "?":
      return { view: { ...view, keysShown: true } };
    case "/":
      return { view: { ...view, input: { mode: "search", text: view.search } } };
    case "a":
      return { view: { ...view, all: !view.all, search: "", filter: undefined, open: new Set() } };
    case "f":
      return {
        view: {
          ...view,
          filter: TEAM_FILTERS[(TEAM_FILTERS.indexOf(view.filter) + 1) % TEAM_FILTERS.length],
        },
      };
    case "s":
      return {
        view: {
          ...view,
          sort:
            TEAM_SORTS[(TEAM_SORTS.indexOf(view.sort) + 1) % TEAM_SORTS.length] ??
            "who works for whom",
        },
      };
    case "t":
      return screen.others === undefined || screen.others === 0
        ? { view: { ...view, notice: "There was no other team in this chat." } }
        : { view, effect: { kind: "other team" } };
    case "c":
      return copy(screen);
    default:
  }
  if (ch !== "m" && ch !== "p" && ch !== "x" && ch !== "H") return { view };
  const say = (notice: string): TeamPress => ({ view: { ...view, notice } });
  if (board.endedAt !== undefined) return say("This team has ended.");
  const { item } = chosenItem(screen);
  if (item?.kind === "omega" && ch === "x")
    return openHelpers(board) === 0
      ? say("No helper works now.")
      : { view: { ...view, question: { at: screen.now } } };
  if (ch === "H" || (item?.kind === "omega" && ch === "p"))
    return !controls
      ? say("This team cannot be held yet. x on Omega's row stops all.")
      : {
          view: {
            ...view,
            notice: board.held
              ? "New tasks begin again"
              : "No new task begins, who works goes on · p goes on",
          },
          effect: { kind: board.held ? "release" : "hold" },
        };
  const helper = item?.helper;
  if (helper === undefined) return say("Choose one helper first.");
  // A paused helper is often done with its task: p still lets it begin the next one.
  if (helper.end !== undefined && !(ch === "p" && helper.paused === true))
    return say(
      helper.end === "not begun"
        ? `${helper.name} did not begin.`
        : `${helper.name} is ${helper.end === "unconfirmed" ? "done" : helper.end}.`,
    );
  if (ch === "x" && isBackgroundTask(helper))
    return { view: { ...view, question: { helper: helper.id, at: screen.now } } };
  if (!controls || helper.taskId === undefined)
    return say(
      ch === "x"
        ? `${helper.name} cannot be stopped alone yet. x on ${helper.lane === undefined ? "Omega's row stops all" : `${board.nameOf(board.bossOf(helper.team))} stops all of its helpers`}.`
        : `This helper cannot be ${ch === "m" ? "written to" : "paused"} yet.`,
    );
  if (ch === "m") return { view: { ...view, input: { mode: "write", text: "", to: helper.id } } };
  if (ch === "p")
    return {
      view: {
        ...view,
        notice:
          helper.paused === true
            ? `${helper.name} begins new tasks again`
            : `${helper.name} works on and stops before its next task · p goes on`,
      },
      effect: { kind: helper.paused === true ? "resume" : "pause", helper },
    };
  // A stop ends every task of the same helper, and each task has a row of its own.
  const others = [...board.current()].filter(
    (other) =>
      other !== helper &&
      other.memberId === helper.memberId &&
      other.team === helper.team &&
      other.end === undefined,
  );
  const also =
    others.length === 1
      ? `${others[0]?.name ?? ""}, the same helper`
      : `${others.length} more tasks of the same helper`;
  return {
    view: {
      ...view,
      question: {
        helper: helper.id,
        at: screen.now,
        ...(others.length > 0 ? { also } : {}),
      },
    },
  };
}

function pressAtQuestion(screen: TeamScreen, ch: string, key: TeamKey): TeamPress {
  const { view, board } = screen;
  const { question, ...rest } = view;
  if (question === undefined) return { view };
  if (key.escape === true || ch === "n" || ch === "N") return { view: rest };
  if (ch !== "y" && ch !== "Y")
    return ch === "x" || ch === ""
      ? { view }
      : { view: { ...rest, notice: "Nothing was stopped." } };
  if (screen.now - question.at < QUESTION_READ_MS) return { view };
  if (question.helper === undefined)
    return { view: { ...rest, stopping: "all" }, effect: { kind: "stop all" } };
  const helper = board.helper(question.helper);
  if (helper === undefined) return { view: rest };
  return { view: { ...rest, stopping: helper.id }, effect: { kind: "stop", helper } };
}

function pressInInput(screen: TeamScreen, ch: string, key: TeamKey): TeamPress {
  const { view, board } = screen;
  const { input, ...rest } = view;
  if (input === undefined) return { view };
  if (key.escape === true) return { view: rest };
  if (key.return === true) {
    const text = input.text.trim();
    if (input.mode === "search") {
      const { reader: _reader, from: _from, ...list } = { ...rest, search: text, wide: false };
      const hit = chosenItem({ ...screen, view: list }).items.find(
        (item) => item.kind === "helper",
      );
      return {
        view: text === "" || hit === undefined ? list : { ...list, half: "team", chosen: hit.key },
      };
    }
    const helper = board.helper(input.to ?? "");
    if (text === "" || helper === undefined) return { view: rest };
    if (helper.end !== undefined)
      return { view: { ...rest, notice: `${helper.name} has ended, your words were not sent.` } };
    return {
      view: { ...rest, notice: `Sent to ${helper.name}` },
      effect: { kind: "write", helper, text },
    };
  }
  if (key.backspace === true || key.delete === true)
    return {
      view: { ...view, input: { ...input, text: Array.from(input.text).slice(0, -1).join("") } },
    };
  if (key.ctrl === true || key.meta === true || ch === "") return { view };
  return { view: { ...view, input: { ...input, text: input.text + ch.replace(/\s+/gu, " ") } } };
}

function copy(screen: TeamScreen): TeamPress {
  const { view, board } = screen;
  const { item } = chosenItem(screen);
  const step =
    view.reader?.kind === "helper" && view.reader.step !== undefined
      ? board
          .helper(view.reader.id)
          ?.steps.find((one) => one.id === (view.reader as { step?: string }).step)
      : undefined;
  const helper =
    step !== undefined
      ? undefined
      : view.half === "team" && view.reader === undefined
        ? item?.helper
        : view.reader?.kind === "helper"
          ? board.helper(view.reader.id)
          : undefined;
  const no = view.reader?.kind === "message" ? view.reader.no : view.message;
  const message = no === undefined ? undefined : board.feed.get(no);
  const text =
    step !== undefined
      ? (step.output ?? step.words.subject)
      : helper !== undefined
        ? (board.feed
            .shown({ party: helper.id })
            .filter((one) => one.from === helper.id && one.text !== "")
            .at(-1)?.text ?? helper.task)
        : message === undefined
          ? ""
          : message.text !== ""
            ? message.text
            : (message.tasks?.join("\n") ?? whoToWhom(board, message));
  if (text === "") return { view: { ...view, notice: "Choose a helper or a message first." } };
  // Without the last line break: what is pasted into a shell does not run by itself.
  const plain = text.trimEnd();
  const lines = plain.split("\n").length;
  return {
    view: { ...view, notice: `${lines} ${lines === 1 ? "line" : "lines"} copied` },
    effect: { kind: "copy", text: plain },
  };
}

/** A click chooses, a second one on the same place opens; the wheel moves in the half it is over. */
export function clickTeam(
  screen: TeamScreen,
  at: { readonly row: number; readonly col: number },
): TeamPress {
  const { view } = screen;
  if (atRest(screen).question !== undefined || view.input !== undefined || view.keysShown)
    return { view };
  const frame = drawTeam(screen);
  const inRight = frame.rightAt > 0 && at.col > frame.rightAt;
  const no = frame.right.get(at.row - 1);
  if (no !== undefined && (inRight || frame.rightAt === 0)) {
    const again = view.half === "messages" && view.message === no;
    const chosen: TeamView = {
      ...view,
      half: "messages",
      message: no,
      ...(no === frame.messages.at(-1)?.no ? {} : { top: view.top ?? frame.top ?? no }),
    };
    return again ? enter({ ...screen, view: chosen }) : { view: chosen };
  }
  const key = inRight ? undefined : frame.left.get(at.row - 1);
  if (key === undefined) return { view };
  const again = view.half === "team" && view.chosen === key;
  const chosen: TeamView = { ...view, half: "team", chosen: key };
  return again ? enter({ ...screen, view: chosen }) : { view: chosen };
}

export function wheelTeam(screen: TeamScreen, by: 1 | -1): TeamPress {
  if (screen.part !== undefined) return { view: screen.view };
  return { view: move(screen, by) };
}

/** The view a board opens with: on the one that needs you, the one that failed, or the first helper. */
export function openedView(view: TeamView, screen: Pick<TeamScreen, "board">): TeamView {
  const { board } = screen;
  const all = [...board.current()];
  const known =
    view.chosen !== "" &&
    (view.chosen === "omega" ||
      board.helper(view.chosen) !== undefined ||
      view.open.has(view.chosen) ||
      board.group(view.chosen) !== undefined);
  const chosen = known
    ? view.chosen
    : board.endedAt !== undefined || all.length === 0
      ? "omega"
      : ((all.find((helper) => helper.needs !== undefined) ?? all[0])?.id ?? "omega");
  const [only] = all.length === 1 ? all : [];
  return {
    ...view,
    chosen,
    ...(only !== undefined && view.reader === undefined && board.endedAt === undefined
      ? { chosen: only.id, reader: { kind: "helper" as const, id: only.id } }
      : {}),
  };
}

export { teamRow };

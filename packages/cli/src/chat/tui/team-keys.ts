/**
 * What a key or a click does on the team board (pure): the view it leads to, and what the chat has to do for it.
 * Every key is taken against the board as it is at that moment, and what a key acts on is the helper that was marked,
 * never "the row that stands there now".
 */
import type { Key } from "ink";
import {
  actsOf,
  drawTeam,
  feedOf,
  isBackgroundTask,
  isReachable,
  lifeOf,
  markedAct,
  markedMessage,
  openHelpers,
  stillWorks,
  whoToWhom,
  type TeamScreen,
  type TeamView,
} from "./team-draw.js";
import { placeOf, TEAM_FILTERS, TEAM_SORTS, type TeamAct } from "./team-list.js";
import type { TeamHelper } from "./team-rows.js";
import { teamRow } from "./error-safety.js";

export type TeamEffect =
  | { readonly kind: "close" }
  /** The open question stands in the chat: the one of the agent that was chosen (`card`), else the first that waits. */
  | { readonly kind: "question"; readonly card?: string }
  | { readonly kind: "stop all" }
  | { readonly kind: "stop" | "pause" | "resume"; readonly helper: TeamHelper }
  /** No new task begins, or they begin again. */
  | { readonly kind: "hold" | "release" }
  | { readonly kind: "write"; readonly helper: TeamHelper; readonly text: string }
  | { readonly kind: "copy"; readonly text: string }
  /** All that the team said goes into a new file. */
  | { readonly kind: "save talk"; readonly text: string }
  /** Of all that the team said only the first lines stay. */
  | { readonly kind: "shorten talk" }
  | { readonly kind: "other team" }
  /** One job of several, all of whose agents work beside the chat. */
  | {
      readonly kind: "stop job";
      readonly agents: readonly TeamHelper[];
      readonly lanes: readonly string[];
    }
  /** Words for the message box. */
  | { readonly kind: "again"; readonly text: string }
  /** What a command has printed. */
  | { readonly kind: "task"; readonly id: string }
  /** Another page has the place of the chat now. */
  | { readonly kind: "page" };

/** The question of `helper` goes up into the chat; without one, or when it asks nothing, the first that waits. */
export const askedBy = (helper: TeamHelper | undefined): TeamEffect => ({
  kind: "question",
  ...(helper?.needs === undefined ? {} : { card: helper.needs.id }),
});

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
  const isOpen =
    question?.stops === undefined ? stillWorks(board, question?.helper) : question.stops.goesOn();
  return question !== undefined && isOpen ? { ...rest, question } : rest;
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

/** Esc: whole width, step, message, helper or team, the messages, search and filter, then the board itself. */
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
    if (reader === undefined && view.half === "messages") {
      const { message: _message, top: _top, ...list } = rest;
      return { view: toHalf(list, "team") };
    }
    if (view.search !== "" || view.filter !== undefined || view.sort !== TEAM_SORTS[0])
      return { view: { ...rest, search: "", filter: undefined, sort: TEAM_SORTS[0] } };
  }
  return {
    view: { ...rest, ...(reader !== undefined ? { reader } : {}), ...closedView(view) },
    effect: { kind: "close" },
  };
}

function closedView(view: TeamView): Partial<TeamView> {
  return { seen: view.seen };
}

/** The rows of the team as they are drawn, or as they would be. */
function chosenItem(screen: TeamScreen) {
  const { reader: _reader, question: _question, ...view } = screen.view;
  const { items } = drawTeam({
    ...screen,
    view: { ...toHalf(view, "team"), wide: false, keysShown: false },
  });
  const at = placeOf(items, screen.view.chosen);
  return { items, at, item: items[at] };
}

/** Takes a line below an open helper, or below the whole team. */
function act(screen: TeamScreen, what: TeamAct): TeamPress {
  const { view } = screen;
  switch (what) {
    case "write":
      return view.reader?.kind === "helper"
        ? { view: { ...view, input: { mode: "write", text: "", to: view.reader.id } } }
        : { view };
    case "stop": {
      const helper =
        view.reader?.kind === "helper" ? screen.board.helper(view.reader.id) : undefined;
      return { view: helper === undefined ? view : askToStop(screen, helper) };
    }
    case "stop all":
      return { view: { ...view, question: { at: screen.now } } };
    case "messages": {
      const { reader: _, ...list } = view;
      return { view: toHalf(list, "messages") };
    }
    case "files":
      return { view: { ...view, reader: { kind: "files" } } };
    case "other team":
      return { view, effect: { kind: "other team" } };
    default:
      return back(screen, false);
  }
}

function enter(screen: TeamScreen): TeamPress {
  const { view, board } = screen;
  if (view.reader?.kind === "files") return back(screen, false);
  if (view.reader?.kind === "team") return act(screen, markedAct(actsOf(screen), view.reader.act));
  if (view.reader?.kind === "helper" && view.reader.step === undefined) {
    if (view.reader.at === undefined)
      return act(screen, markedAct(actsOf(screen), view.reader.act));
    const helper = board.helper(view.reader.id);
    const life = helper === undefined ? [] : lifeOf(board, helper);
    const chosen = life[Math.min(view.reader.at, life.length - 1)];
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
  if (view.reader !== undefined)
    return { view: view.shows === "both" ? { ...view, wide: !view.wide } : view };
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
  if (item.act !== undefined)
    return act({ ...screen, view: { ...view, chosen: item.key } }, item.act);
  if ((item.kind === "omega" && board.omegaAsks !== undefined) || item.helper?.needs !== undefined)
    return { view, effect: askedBy(item.helper) };
  if (item.helper !== undefined) {
    if (item.hasChildren === true && item.isCollapsed === true) {
      const collapsed = new Set(view.collapsed ?? []);
      collapsed.delete(item.key);
      return { view: { ...view, collapsed, chosen: item.key } };
    }
    return { view: { ...view, chosen: item.key, reader: { kind: "helper", id: item.helper.id } } };
  }
  if (item.kind === "omega") return { view: { ...view, reader: { kind: "team" } } };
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
  return toHalf(view, to);
}

/** The half that has the keys; with one page at a time it is the page that is seen, too. */
function toHalf(view: TeamView, half: TeamView["half"]): TeamView {
  return { ...view, half, shows: view.shows === "both" ? "both" : half };
}

/** 0 shows both halves beside each other, 1 and 2 one of them. */
function show(view: TeamView, shows: TeamView["shows"]): TeamView {
  const { reader: _reader, from: _from, ...rest } = view;
  return { ...rest, wide: false, shows, half: shows === "both" ? view.half : shows };
}

function clamp(at: number, length: number): number {
  return Math.max(0, Math.min(length - 1, at));
}

function move(screen: TeamScreen, by: number): TeamView {
  const { view, board } = screen;
  const { reader } = view;
  if (reader?.kind === "files") return view;
  if (reader?.kind === "team") {
    const acts = actsOf(screen);
    const at = acts.findIndex(([one]) => one === markedAct(acts, reader.act));
    return { ...view, reader: { kind: "team", act: acts[clamp(at + by, acts.length)]![0] } };
  }
  if (reader !== undefined && (reader.kind === "message" || reader.step !== undefined)) {
    // A long text is read to its end first; only then the message after it comes.
    const { scrolls } = drawTeam(screen);
    const from = Math.min(reader.scroll ?? 0, scrolls);
    const scroll = Math.max(0, Math.min(scrolls, from + by));
    if (reader.kind === "helper" || scroll !== from || Math.abs(by) > 1)
      return { ...view, reader: { ...reader, scroll } };
  }
  if (reader?.kind === "message") {
    const list = feedOf(screen);
    const near = markedMessage(list, reader.no);
    // One that is opened from a helper need not be in the list: up goes to the one before it.
    const at =
      near === undefined ? 0 : list.indexOf(near) + (near.no !== reader.no && by < 0 ? 1 : 0);
    const next = list[clamp(at + by, list.length)];
    return next === undefined || next.no === reader.no
      ? view
      : { ...view, message: next.no, reader: { kind: "message", no: next.no, scroll: 0 } };
  }
  if (reader?.kind === "helper") {
    const helper = board.helper(reader.id);
    const length = helper === undefined ? 0 : lifeOf(board, helper).length;
    // The steps and messages, and right below them the lines.
    const acts = actsOf(screen);
    const now =
      reader.at === undefined
        ? length + acts.findIndex(([one]) => one === markedAct(acts, reader.act))
        : Math.min(reader.at, length - 1);
    const next = clamp(now + by, length + acts.length);
    const { at: _at, act: _act, ...rest } = reader;
    return {
      ...view,
      reader: next < length ? { ...rest, at: next } : { ...rest, act: acts[next - length]![0] },
    };
  }
  if (view.half === "messages") return moveInFeed(screen, by);
  const { items, at } = chosenItem(screen);
  // From the first one up is the last line, and down from there the first one: a long list has its end near.
  const next =
    view.shows !== "both" && Math.abs(by) === 1
      ? (at + by + items.length) % Math.max(1, items.length)
      : clamp(at + by, items.length);
  return { ...view, chosen: items[next]?.key ?? "omega" };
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
    case "0":
      return { view: show(view, "both") };
    case "1":
      return { view: show(view, "team") };
    case "2":
      return { view: show(view, "messages") };
    case "?":
      return { view: { ...view, keysShown: true } };
    case "/":
      return { view: { ...view, input: { mode: "search", text: view.search } } };
    case "a":
      return { view: { ...view, all: !view.all, search: "", filter: undefined, open: new Set() } };
    case " ": {
      if (view.half !== "team" || view.reader !== undefined) return { view };
      const { item } = chosenItem(screen);
      if (item === undefined || item.hasChildren !== true) return { view };
      if (item.kind === "group") {
        const open = new Set(view.open);
        if (!open.delete(item.key)) open.add(item.key);
        return { view: { ...view, open, chosen: item.key } };
      }
      const collapsed = new Set(view.collapsed ?? []);
      if (!collapsed.delete(item.key)) collapsed.add(item.key);
      return { view: { ...view, collapsed, chosen: item.key } };
    }
    case "F":
      return {
        view: {
          ...view,
          boardFilter: view.boardFilter === "selected" ? "all" : "selected",
        },
      };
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
      ? say("No agent works now.")
      : { view: { ...view, question: { at: screen.now } } };
  if (ch === "H" || (item?.kind === "omega" && ch === "p"))
    return !controls
      ? say("This team cannot be held yet.")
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
  if (helper === undefined) return say("Choose one agent first.");
  // A paused helper is often done with its task: p still lets it begin the next one.
  if (helper.end !== undefined && !(ch === "p" && helper.paused === true))
    return say(
      helper.end === "not begun"
        ? `${helper.name} did not begin.`
        : helper.end === "could not"
          ? `${helper.name} has ended.`
          : `${helper.name} is ${helper.end === "unconfirmed" ? "done" : helper.end}.`,
    );
  if (ch === "x" && isBackgroundTask(helper))
    return { view: { ...view, question: { helper: helper.id, at: screen.now } } };
  if (!isReachable(helper, controls))
    return say(
      ch === "x"
        ? `${helper.name} cannot be stopped alone yet, only together with the others.`
        : `This agent cannot be ${ch === "m" ? "written to" : "paused"} yet.`,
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
  return { view: askToStop(screen, helper) };
}

/** The question before `helper` is stopped, and with it the other tasks it has. */
export function askToStop({ view, board, now }: TeamScreen, helper: TeamHelper): TeamView {
  if (isBackgroundTask(helper)) return { ...view, question: { helper: helper.id, at: now } };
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
      ? `${others[0]?.name ?? ""}, the same agent`
      : `${others.length} more tasks of the same agent`;
  return {
    ...view,
    question: { helper: helper.id, at: now, ...(others.length > 0 ? { also } : {}) },
  };
}

function pressAtQuestion(screen: TeamScreen, ch: string, key: TeamKey): TeamPress {
  const { view, board } = screen;
  const { question, ...rest } = view;
  if (question === undefined) return { view };
  if (key.escape === true || ch === "n" || ch === "N") return { view: rest };
  const yes = question.yes === true;
  if (key.upArrow === true || key.downArrow === true || key.tab === true)
    return {
      view: {
        ...rest,
        question: { ...question, yes: key.tab === true ? !yes : key.downArrow === true },
      },
    };
  if (key.return === true && !yes) return { view: rest };
  if (ch !== "y" && ch !== "Y" && key.return !== true)
    return ch === "x" || ch === ""
      ? { view }
      : { view: { ...rest, notice: "Nothing was stopped." } };
  if (screen.now - question.at < QUESTION_READ_MS)
    return { view: { ...view, notice: "Too quick to have read it: once more" } };
  if (question.stops !== undefined)
    return {
      view: rest,
      effect: {
        kind: "stop job",
        agents: question.stops.agents,
        lanes: question.stops.lanes,
      },
    };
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
        view:
          text === "" || hit === undefined ? list : { ...toHalf(list, "team"), chosen: hit.key },
      };
    }
    const helper = board.helper(input.to ?? "");
    if (text === "" || helper === undefined) return { view: rest };
    if (helper.end !== undefined)
      return { view: { ...rest, notice: `${helper.name} has ended, your words were not sent.` } };
    return {
      view: { ...rest, notice: `${helper.name} reads this after its step` },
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
  const no =
    view.reader?.kind === "message"
      ? view.reader.no
      : view.half === "messages"
        ? markedMessage(feedOf(screen), view.message)?.no
        : view.message;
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
  if (text === "") return { view: { ...view, notice: "Choose an agent or a message first." } };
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
  const line = frame.acts.get(at.row - 1);
  if (line !== undefined && (inRight || frame.rightAt === 0)) return act(screen, line);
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

export { openedView } from "./job-view.js";
export { teamRow };

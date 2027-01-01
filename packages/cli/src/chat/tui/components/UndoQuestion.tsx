import { Box, Text } from "ink";
import { useMemo, useRef, useState } from "react";
import { answerInWords, mayBecomeAnswer } from "../../answer-words.js";
import type { UndoFileItem } from "../../edit-history-step.js";
import { nameOnScreen } from "../../terminal-text-sanitizer.js";
import type { UndoPlan } from "../../undo-plan.js";
import { changedFiles, diffRows, plainRows } from "../diff-rows.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import { cells, count, plural } from "../step-words.js";
import { rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ENTER_KEY } from "../consent-gesture.js";
import { wrapWords } from "./approval-card-text.js";
import { keyArrivedNotice, keyNotUsedNotice } from "./approval-keys.js";
import { Counts } from "./ChangedLine.js";
import { ChoiceHint } from "./choice-hint.js";
import { DiffLines } from "./DiffView.js";
import { insideFrame, ListFrame, ListRow } from "./ListFrame.js";
import { truncatePathMiddle } from "./SlashMenu.js";
import { cardWordsWidth } from "./surface/card-words.js";
import { choiceIndent, ChoiceRow } from "./surface/ChoiceRow.js";
import { HintRow } from "./surface/index.js";
import { Answers, QuestionCard } from "./surface/QuestionCard.js";
import { useQuestionKeys } from "./use-question-keys.js";
import { usePaintAtOnce } from "./use-shown-ms.js";

/** `anyway`: also the files that changed since. `keep-files`: revert conversation only and keep file changes (OpenCode PR #76246). `message`: no answer, the person began a message. `picked`: user selectively undid individual files. */
export type UndoAnswer = "take" | "anyway" | "keep-files" | "leave" | "message" | "picked";
type Choice = "take" | "anyway" | "keep-files" | "leave" | "pick";

export const UNDO_RESTORE_FILES_LABEL = "Revert chat & restore files";
export const UNDO_KEEP_FILES_LABEL = "Revert chat, keep file changes";

export interface UndoFileActionResult {
  readonly ok: boolean;
  readonly note: string;
  readonly needsForce?: boolean;
}

export interface UndoQuestionProps extends WithTheme {
  readonly plan: UndoPlan;
  readonly onAnswer: (answer: UndoAnswer, undoneFiles?: readonly string[]) => void;
  /** Anything but an answer is the start of a message: nothing is taken back, and the message box gets it. */
  readonly onStrayInput: (text: string) => void;
  /** What stands in the message box. */
  readonly draft: () => string;
  /** Selectively undo a single file from the current undo plan. When provided for 2+ files, enables "Choose specific files". */
  readonly onUndoFile?: ((filePath: string, force: boolean) => UndoFileActionResult) | undefined;
  /** Bring back a file that was just undone inside the per-file picker. */
  readonly onRedoFile?: ((filePath: string) => UndoFileActionResult) | undefined;
  /**
   * When true, surfaces the explicit "Revert chat & restore files" vs "Revert chat, keep file changes"
   * choices (OpenCode PR #76246). Default false preserves the concise legacy Yes/No wording.
   */
  readonly allowKeepFiles?: boolean;
  /** Reverted user prompt text to pass back to {@link onRestorePrompt} when an undo/revert is confirmed. */
  readonly revertedPrompt?: string;
  /** Called with {@link revertedPrompt} when the user confirms reverting ("take", "anyway", or "keep-files"). */
  readonly onRestorePrompt?: (promptText: string) => void;
  /** Of the window; without them the terminal is asked. */
  readonly columns?: number;
  readonly rows?: number;
}

const HINT = "Enter chooses · Esc no";

/**
 * From the top down, in the order of every question: yes, no, and below them the yes that takes back more,
 * followed by per-file selection when 2+ files can be inspected individually.
 */
const choicesOf = (
  { takes, anyway, files }: UndoPlan,
  canPick: boolean,
  allowKeepFiles = false,
): readonly (readonly [Choice, string])[] => {
  const no = ["leave", "No"] as const;
  const keepFiles = allowKeepFiles ? ([["keep-files", UNDO_KEEP_FILES_LABEL]] as const) : ([] as const);
  const yesLabel = allowKeepFiles ? UNDO_RESTORE_FILES_LABEL : "Yes";
  const pick =
    canPick && files !== undefined && files.length >= 2
      ? ([["pick", `Choose specific files (${files.length})`]] as const)
      : ([] as const);
  if (anyway === undefined) return takes ? [["take", yesLabel], ...keepFiles, no, ...pick] : [...keepFiles, no, ...pick];
  return takes
    ? [["take", yesLabel], ...keepFiles, no, ["anyway", `Yes, ${anyway}`], ...pick]
    : [["anyway", `Y${anyway.slice(1)}`], ...keepFiles, no, ...pick];
};

/**
 * The question before /undo: undo the whole batch, keep everything, or inspect changed files one by one
 * with live compact diff previews and selective per-file undo/redo using only Up, Down, Enter, and Esc.
 */
export function UndoQuestion(props: UndoQuestionProps) {
  const [picking, setPicking] = useState(false);
  const files = props.plan.files;
  if (picking && files !== undefined && files.length > 0 && props.onUndoFile !== undefined) {
    return (
      <UndoFilePicker
        theme={props.theme}
        files={files}
        columns={props.columns ?? 80}
        rows={props.rows ?? 24}
        onUndoFile={props.onUndoFile}
        onRedoFile={props.onRedoFile}
        onBack={() => setPicking(false)}
        onDone={(undone) => props.onAnswer("picked", undone)}
      />
    );
  }
  return <UndoAsk {...props} onPick={() => setPicking(true)} />;
}

function UndoAsk({
  theme,
  plan,
  columns = 80,
  rows,
  onAnswer,
  onStrayInput,
  draft,
  onUndoFile,
  allowKeepFiles = false,
  revertedPrompt,
  onRestorePrompt,
  onPick,
}: UndoQuestionProps & { readonly onPick: () => void }) {
  const choices = choicesOf(plan, onUndoFile !== undefined, allowKeepFiles);
  const yes: Choice = plan.takes ? "take" : "anyway";
  const [mark, setMark] = useState<Choice>(
    plan.takes && plan.passesOver !== true ? "take" : "leave",
  );
  /** A ref too, because two keys can come before the next render. */
  const markRef = useRef(mark);
  const [line, setLine] = useState("");
  /** The digit that waits to be alone. */
  const [pressed, setPressed] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const say = (text: string | undefined): false => {
    setNotice(text);
    return false;
  };
  const moveTo = (choice: Choice): void => {
    markRef.current = choice;
    setMark(choice);
  };
  /** What a choice says, behind "Enter: ". */
  const textOf = (choice: Choice): string => {
    const text = choices.find(([one]) => one === choice)?.[1] ?? "";
    return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  };
  const answer = (what: Choice | "message"): true => {
    clock.answered();
    if (what === "pick") {
      onPick();
      return true;
    }
    onAnswer(what);
    if (
      revertedPrompt !== undefined &&
      (what === "take" || what === "anyway" || what === "keep-files")
    ) {
      onRestorePrompt?.(revertedPrompt);
    }
    return true;
  };
  /** Its keys were no answer to a question, so an Enter behind them sends the message. */
  const goOnAsMessage = (): true => {
    onAnswer("message");
    return true;
  };
  /** The mark is drawn on the line of a 2 that still waits, or an arrow has just taken that one back: it goes on from there. */
  const isDrawnByTwo = useRef(false);
  /** 1 and 2 stand for the same answers on every question of /undo, whichever choices it has. */
  const choiceOfKey = (key: string | undefined): Choice | undefined => {
    if (key === "1" && plan.takes) return "take";
    return key === "2" && plan.anyway !== undefined ? "anyway" : undefined;
  };
  const { keys, clock } = useQuestionKeys({
    prompt: plan.question,
    isKey: (key) => /^\d$/u.test(key),
    draft,
    onStrayInput,
    onInput: (input) => {
      const waits = keys.pressed();
      setPressed(waits);
      const wasDrawnByTwo = isDrawnByTwo.current;
      isDrawnByTwo.current =
        choiceOfKey(waits) === "anyway" ||
        (wasDrawnByTwo && input.kind === "line" && keys.line.length === 0);
      switch (input.kind) {
        case "line": {
          if (!mayBecomeAnswer(keys.line)) return goOnAsMessage();
          setLine(keys.line);
          return say(waits === "1" && plan.takes ? keyArrivedNotice(waits, "Yes") : waits === ENTER_KEY && keys.line.trim() === "" ? keyArrivedNotice(ENTER_KEY, textOf(markRef.current)) : undefined);
        }
        case "message":
          onStrayInput(input.text);
          return goOnAsMessage(); // else the Enter that sends the message would take the files back
        case "key": {
          const chosen = choiceOfKey(input.key);
          if (chosen === undefined) return say(`there is no ${input.key} here`);
          if (chosen === "take") return answer(chosen);
          // The lines have no numbers, and "No" is one of the first two: so a 2 only marks its line, and Enter takes it.
          moveTo(chosen);
          return say(`Enter: ${textOf(chosen)}`);
        }
        case "words": {
          const said = draft().trim().length > 0 ? undefined : answerInWords(input.text);
          keys.line = said === undefined ? input.text : ""; // what is no answer goes to the message box with the rest
          if (said === undefined) return goOnAsMessage();
          return answer(said === "no" ? "leave" : yes);
        }
        case "enter":
          return answer(markRef.current);
        case "move": {
          const from = wasDrawnByTwo ? "anyway" : markRef.current;
          const to = choices.findIndex(([choice]) => choice === from) + input.delta;
          moveTo(choices[Math.min(Math.max(0, to), choices.length - 1)]?.[0] ?? "leave");
          return say(undefined);
        }
        case "esc":
          return answer("leave");
        case "unused":
          return say(keyNotUsedNotice(input.key, input.why, HINT));
        default:
          return false;
      }
    },
  });
  const said = answerInWords(line);
  const byWord = said === undefined ? undefined : said === "no" ? "leave" : yes;
  /** What Enter takes now. A word or a digit that stands here goes before the mark; a word that is no answer yet has none. */
  const marked = line.trim().length > 0 ? byWord : (choiceOfKey(pressed) ?? mark);
  usePaintAtOnce(JSON.stringify([line, notice, marked]));
  const foot = [
    ...(line.trim().length > 0 ? [`${line.trim()}  Enter: ${said ?? "no answer"}`] : []),
    ...(notice === undefined ? [] : [notice]),
  ];
  const roles = rolesOf(theme);
  const wide = cardWordsWidth(columns);
  return (
    <Box flexDirection="column" marginTop={1}>
      <QuestionCard theme={theme} columns={columns} rows={rows} head={wrapWords(plan.question, wide)}>
        {plan.notes.map((note) => (
          <Text key={note} color={roles.text}>
            {wrapWords(note, wide).join("\n")}
          </Text>
        ))}
        <Box flexDirection="column" marginTop={plan.notes.length > 0 || !roles.hasSurfaces ? 1 : 0}>
          <Answers theme={theme}>
            {choices.map(([choice, text]) => (
              <ChoiceRow
                key={choice}
                theme={theme}
                rows={wrapWords(text, wide - choiceIndent(columns))}
                isMarked={choice === marked}
              />
            ))}
          </Answers>
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {foot.length === 0 ? <HintRow theme={theme} hints={[HINT]} /> : null}
          {foot.map((text) => (
            <Text key={text} color={roles.waits}>
              {text}
            </Text>
          ))}
        </Box>
      </QuestionCard>
    </Box>
  );
}

/**
 * Interactive per-file `/undo` selector: Up/Down moves across changed files with a live compact diff preview
 * underneath; Enter undoes the highlighted file (or brings it back if already undone); Esc goes back cleanly.
 */
function UndoFilePicker({
  theme,
  files,
  columns,
  rows,
  onUndoFile,
  onRedoFile,
  onBack,
  onDone,
}: WithTheme & {
  readonly files: readonly UndoFileItem[];
  readonly columns: number;
  readonly rows: number;
  readonly onUndoFile: (filePath: string, force: boolean) => UndoFileActionResult;
  readonly onRedoFile?: ((filePath: string) => UndoFileActionResult) | undefined;
  readonly onBack: () => void;
  readonly onDone: (undoneFiles: readonly string[]) => void;
}) {
  const [at, setAt, liveAt] = useLiveState(0);
  const [undone, setUndone] = useState<readonly string[]>([]);
  const undoneRef = useRef(undone);
  undoneRef.current = undone;
  const [note, setNote] = useState<string | undefined>(undefined);
  /** Inline 2-choice confirm when a file changed since Omega edited it (`No, keep it` marked by default). */
  const [confirmForce, setConfirmForce] = useState<
    { readonly file: UndoFileItem; readonly markYes: boolean } | undefined
  >(undefined);
  const confirmRef = useRef(confirmForce);
  confirmRef.current = confirmForce;

  const width = insideFrame(columns);
  const cardRows = Math.max(10, rows - 6);
  const listRows = Math.min(files.length, Math.max(2, Math.min(7, Math.floor(cardRows / 2))));
  const previewRows = Math.max(2, Math.min(8, cardRows - listRows - 5));
  const selected = files[at]!;
  const isSelectedUndone = undone.includes(selected.path);

  const preview = useMemo(() => {
    const parsed = changedFiles(selected.diff);
    return parsed.length > 0 ? plainRows(diffRows(parsed, width)) : [];
  }, [selected, width]);

  const applyUndo = (item: UndoFileItem, force: boolean): void => {
    const res = onUndoFile(item.path, force);
    if (res.needsForce === true && !force) {
      setConfirmForce({ file: item, markYes: false });
      setNote(undefined);
      return;
    }
    if (res.ok) {
      setUndone((prev) => (prev.includes(item.path) ? prev : [...prev, item.path]));
      setNote(`Undone ${nameOnScreen(item.path)} · Enter brings it back`);
    } else {
      setNote(res.note);
    }
  };

  usePickerInput((ch, key) => {
    const pending = confirmRef.current;
    if (pending !== undefined) {
      if (key.upArrow || key.downArrow) {
        setConfirmForce({ ...pending, markYes: !pending.markYes });
        return;
      }
      if (key.escape || (key.ctrl && ch === "c")) {
        setConfirmForce(undefined);
        return;
      }
      if (key.return) {
        setConfirmForce(undefined);
        if (pending.markYes) applyUndo(pending.file, true);
        else setNote(`Kept ${nameOnScreen(pending.file.path)}`);
        return;
      }
      return;
    }

    if (key.upArrow) {
      setAt((liveAt() - 1 + files.length) % files.length);
      setNote(undefined);
      return;
    }
    if (key.downArrow) {
      setAt((liveAt() + 1) % files.length);
      setNote(undefined);
      return;
    }
    if (key.escape || (key.ctrl && ch === "c")) {
      if (undoneRef.current.length > 0) onDone(undoneRef.current);
      else onBack();
      return "closed";
    }
    if (key.return) {
      const item = files[liveAt()]!;
      if (undoneRef.current.includes(item.path)) {
        if (onRedoFile === undefined) return;
        const res = onRedoFile(item.path);
        if (res.ok) {
          setUndone((prev) => prev.filter((p) => p !== item.path));
          setNote(`Brought back ${nameOnScreen(item.path)}`);
        } else {
          setNote(res.note);
        }
        return;
      }
      if (item.conflict !== undefined) {
        if (item.conflict.force) {
          setConfirmForce({ file: item, markYes: false });
          setNote(undefined);
        } else {
          setNote(item.conflict.why);
        }
        return;
      }
      applyUndo(item, false);
    }
  });

  const top = Math.min(Math.max(0, at - Math.floor(listRows / 2)), Math.max(0, files.length - listRows));
  const shown = files.slice(top, top + listRows);
  const nameRoom = Math.max(12, Math.min(54, width - 26));
  const roles = rolesOf(theme);
  const title =
    undone.length > 0
      ? `Undo changes · ${count(undone.length)} undone, ${plural(files.length - undone.length, "file")} left`
      : `Undo changes — choose a file (${count(at + 1)} of ${count(files.length)})`;

  if (confirmForce !== undefined) {
    const fileLabel = nameOnScreen(confirmForce.file.path);
    const keepCopy = confirmForce.file.conflict?.gone !== true;
    const yesText = keepCopy ? "Yes, undo anyway (a copy is kept)" : "Yes, undo anyway";
    return (
      <ListFrame
        theme={theme}
        title={`${fileLabel} changed since Omega edited it`}
        columns={columns}
        rows={cardRows}
        foot={<ChoiceHint theme={theme} text="Up and Down move · Enter chooses · Esc back" />}
      >
        <ListRow theme={theme} isMarked={!confirmForce.markYes} words="No, keep it" />
        <ListRow theme={theme} isMarked={confirmForce.markYes} words={yesText} />
      </ListFrame>
    );
  }

  const actionHint = isSelectedUndone
    ? "Up and Down move · Enter brings it back · Esc done"
    : "Up and Down move · Enter undoes this file · Esc back";
  return (
    <ListFrame
      theme={theme}
      title={title}
      columns={columns}
      rows={cardRows}
      foot={<ChoiceHint theme={theme} text={note ?? actionHint} />}
    >
      <Box flexDirection="column">
        {shown.map((item, idx) => {
          const index = top + idx;
          const isUndone = undone.includes(item.path);
          const label = truncatePathMiddle(nameOnScreen(item.path), nameRoom);
          const badge = isUndone
            ? "undone"
            : item.conflict !== undefined
              ? "changed since"
              : item.kind !== "changed"
                ? item.kind
                : "";
          const badgeColor = isUndone
            ? roles.good
            : item.conflict !== undefined
              ? roles.waits
              : roles.muted;
          return (
            <ListRow
              key={item.path}
              theme={theme}
              isMarked={index === at}
              words={label + " ".repeat(Math.max(0, nameRoom - cells(label)))}
              more={
                <>
                  {item.added > 0 || item.removed > 0 ? (
                    <Counts theme={theme} added={item.added} removed={item.removed} />
                  ) : null}
                  {badge !== "" ? <Text color={badgeColor}>{`  ${badge}`}</Text> : null}
                </>
              }
            />
          );
        })}
      </Box>
      <Text> </Text>
      <Box flexDirection="column" height={previewRows}>
        {preview.length > 0 ? (
          <DiffLines
            theme={theme}
            rows={preview.slice(0, previewRows)}
            width={width}
            indent={0}
            file={selected.paths[0]}
          />
        ) : (
          <Text color={roles.muted}>
            {selected.kind === "moved" ? "Moved without text changes." : "No text diff preview."}
          </Text>
        )}
      </Box>
    </ListFrame>
  );
}

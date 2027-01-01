/**
 * The work on one message, above the answer that came out of it (work-flow.ts): one quiet row that opens in place.
 *
 *      ▾ Worked for 2m 25s · 5 reads · 4 commands · 3 agents
 *        ▸ Read 5 files          cart.ts, tax.ts, pricing.ts and 2 more
 *        ▾ Ran npm test          14 tests pass · 6.1s
 *          ▕ $ npm test -- --run checkout
 *          ▕ ✓ prices every item at once
 *        ▾ Agents · 2 working · 1 done
 *          ▸ ● researcher-1      Reading src/cart.ts                      41s
 *
 * Every row with ▸ or ▾ takes a click on its whole length and lights up under the pointer; F4 marks the newest one for the keys. While the
 * work goes on the same row stands in the same place, so nothing moves when the answer comes.
 */
import { Box, Text } from "ink";
import { memo, useEffect, useReducer, useSyncExternalStore, type ReactNode } from "react";
import { cellWidth } from "../../cell-width.js";
import { withFiles, type FindFile } from "../answer-files.js";
import { agentStateOf } from "../agent-tries.js";
import { agentDoes, humanAgentNames, inRoom } from "../agent-rows.js";
import { stepNow } from "../agent-groups.js";
import { changedFiles, diffRows } from "../diff-rows.js";
import type { LineRow } from "../drawn-text.js";
import { looksLikeDiff, osc8Link } from "../markdown-format.js";
import { inRows } from "../page.js";
import { FUTURE_AGI_STAR_SPINNER, rolesOf } from "../theme.js";
import { subscribeMotion } from "../motion.js";
import { capital, cells, count, longTime, plural, stepKind, stepTime } from "../step-words.js";
import type { StepRow } from "../step-source.js";
import { timeOfHelper, type TeamBoardModel, type TeamHelper } from "../team-rows.js";
import { teamClock } from "../team-words.js";
import type { TuiMessage, WithTheme } from "../types.js";
import {
  AGENT_SIGNS,
  agentsGoOn,
  agentsInOrder,
  type AgentsNow,
  agentsNow,
  agentsWords,
  flowItems,
  groupWords,
  headWords,
  isTalk,
  lineCounts,
  namesIn,
  stepWords,
  toldBy,
  type FlowItem,
  type TeamOfRun,
  type WorkFacts,
} from "../work-flow.js";
import {
  runOfRow,
  teamAddress,
  threadAddress,
  workAddress,
  type WorkFlowSource,
} from "../work-flow-state.js";
import { DiffLines } from "./DiffView.js";
import { fillOf, usePlace, type Fill } from "./surface/place.js";
import { cutWords, toneColour, wordsWidth, type Tone, type Word } from "./surface/Words.js";

/** So far each level is set in. The sign of a row stands two columns before its words. */
const LEVEL = 2;
const SIGN_CELLS = 2;
/** Where the results of the rows stand below each other, in a window that has the room. */
const RESULT_AT = 48;
const WIDE_FROM = 100;
/** Rows of one card at most: a run of a thousand steps has its page (Ctrl+O). */
const MOST_ITEMS = 40;
const MOST_IN_GROUP = 20;
const MOST_AGENTS = 12;
const OUTPUT_LINES = 8;
const DIFF_LINES = 16;
const TRAIL_STEPS = 4;
const TOLD_LINES = 3;
/** All steps on a page of their own. */
const ALL_STEPS = "omega://steps";

const LIT_TONES: Partial<Record<Tone, Tone>> = { text: "bright", muted: "text", dim: "muted" };

interface FlowRowProps extends WithTheme {
  readonly source: WorkFlowSource;
  /** What a click on it opens. */
  readonly opens: string;
  readonly level: number;
  /** ▸ or ▾; without one the row leads somewhere else. */
  readonly isOpen?: boolean | undefined;
  readonly words: readonly Word[];
  readonly result?: string | undefined;
  /** The first row of a card stands on a surface as long as its words, so that one sees that it is something to click. */
  readonly isHead?: boolean;
  /** Names of files in it are links. */
  readonly files?: FindFile | undefined;
  /** True while this card represents live active work (animates an isolated Menlo-safe spinner leaf). */
  readonly isLive?: boolean;
}

/** Tiny isolated animated glyph leaf for live WorkFlowCard rows — ticking never re-renders siblings or transcript. */
const LiveWorkSpinner = memo(function LiveWorkSpinner({
  theme,
  on,
  active,
  everyMs,
  painted,
}: WithTheme & {
  readonly on: Fill | undefined;
  readonly active: boolean;
  readonly everyMs: number;
  readonly painted: { readonly backgroundColor?: string };
}) {
  const [frame, setFrame] = useReducer((f: number) => (f + 1) % FUTURE_AGI_STAR_SPINNER.length, 0);
  const motionLevel = everyMs >= 3000 ? "off" : everyMs >= 2000 ? "reduced" : "full";
  useEffect(
    () => subscribeMotion({ level: motionLevel, baseMs: 80, active, onTick: setFrame }),
    [motionLevel, active],
  );
  const glyph = motionLevel === "off" || !active ? "✦" : FUTURE_AGI_STAR_SPINNER[frame] ?? "✦";
  return (
    <Text color={toneColour(theme, "accent", on)} bold {...painted}>
      {`${glyph} `}
    </Text>
  );
});

function FlowRow({
  theme,
  source,
  opens,
  level,
  isOpen,
  words,
  result = "",
  isHead = false,
  files,
  isLive = false,
}: FlowRowProps) {
  const place = usePlace(undefined);
  const roles = rolesOf(theme);
  const { state } = source;
  const isMarked = state.markedNow === opens;
  const isPressed = state.pressedNow === opens;
  const isLit = isPressed || isMarked || state.litNow === opens;
  // Crisp 3-tier surface elevation: idle head (`surface`) -> hover (`box`) -> active press (`plate`).
  const fill: Fill | undefined = isPressed ? "plate" : isLit ? "box" : isHead ? "surface" : undefined;
  const ground = fillOf(roles, fill);
  const on = ground === undefined ? place.on : fill;
  // Where no column is free before the words the sign takes its own.
  const before = Math.max(place.pad, SIGN_CELLS);
  const at = before + level * LEVEL;
  const end = place.pad + place.room;
  const resultCells = Math.min(cells(result), Math.floor(place.room / 2));
  const fits = end - at - (resultCells === 0 ? 0 : resultCells + 2);
  const label = cutWords(words, Math.max(8, fits));
  const labelCells = wordsWidth(label);
  const column =
    place.columns >= WIDE_FROM
      ? Math.max(place.pad + RESULT_AT, at + labelCells + 2)
      : at + labelCells + 2;
  const resultAt = Math.min(column, end - resultCells);
  const hint = isMarked
    ? "Enter · Esc back"
    : isLit
      ? isOpen === undefined
        ? "open"
        : isOpen === true
          ? "click to close"
          : "click to open"
      : "";
  const used = resultCells === 0 ? at + labelCells : resultAt + resultCells;
  const hasHint = hint !== "" && used + 3 + cells(hint) <= end;
  const drawn: readonly Word[] = [
    ...label,
    ...(resultCells === 0
      ? []
      : [
          { text: " ".repeat(Math.max(1, resultAt - at - labelCells)) },
          ...cutWords(lineCounts(result), resultCells),
        ]),
    ...(hasHint ? [{ text: `   ${hint}`, tone: "dim" as const }] : []),
  ];
  const cellsDrawn = at + wordsWidth(drawn);
  const width = isHead ? Math.min(place.width, cellsDrawn + (isLive ? 4 : 1)) : place.width;
  const sign = isOpen === undefined ? "→" : isOpen ? "▾" : "▸";
  const opener: LineRow = { opens };
  const isReversed = isLit && ground === undefined;
  const painted = ground === undefined ? {} : { backgroundColor: ground };
  return (
    <Box marginLeft={place.left} width={place.width} flexShrink={0}>
      <Box width={width} flexShrink={0} {...opener}>
        <Text wrap="truncate-end" inverse={isReversed} {...painted}>
          <Text color={toneColour(theme, isLit ? "accent" : "dim", on)} bold={isLit || isOpen === true} {...painted}>
            {`${" ".repeat(at - SIGN_CELLS)}${sign} `}
          </Text>
          {drawn.map((word, index) => (
            <Text
              key={index}
              color={toneColour(
                theme,
                isLit
                  ? (LIT_TONES[word.tone ?? "text"] ?? word.tone ?? "text")
                  : (word.tone ?? "text"),
                on,
              )}
              bold={word.bold === true}
              {...painted}
            >
              {files === undefined || index >= label.length ? word.text : linked(word.text, files)}
            </Text>
          ))}
          {isLive && isHead ? (
            <>
              <Text {...painted}>{" "}</Text>
              <LiveWorkSpinner theme={theme} on={on} active={isLive} everyMs={source.everyMs} painted={painted} />
            </>
          ) : null}
          {ground === undefined && !isReversed ? "" : " ".repeat(Math.max(0, width - cellsDrawn - (isLive && isHead ? 3 : 0)))}
        </Text>
      </Box>
    </Box>
  );
}

const linked = (text: string, find: FindFile): string =>
  withFiles(text, find)
    .map(({ text: words, href }) => (href === undefined ? words : osc8Link(words, href)))
    .join("");

/** A quiet row of the card that opens nothing. */
function PlainRow({
  theme,
  level,
  words,
  tone = "muted",
  wraps = false,
}: WithTheme & {
  readonly level: number;
  readonly words: string;
  readonly tone?: Tone;
  readonly wraps?: boolean;
}) {
  const { pad, room } = usePlace(undefined);
  const at = level * LEVEL + (pad < SIGN_CELLS ? SIGN_CELLS : 0);
  return (
    <Box marginLeft={at} width={Math.max(1, room - at)} flexShrink={0}>
      <Text
        wrap={wraps ? "wrap" : "truncate-end"}
        color={toneColour(theme, tone, undefined)}
        italic={tone === "aside"}
      >
        {words}
      </Text>
    </Box>
  );
}

/** The side of what is open: a thin rail, as code has it. */
const RAIL = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▕",
} as const;

/** What a row holds, on a recessed surface below it. `children` gets the cells that its lines have. */
function Inside({
  theme,
  level,
  children,
}: WithTheme & { readonly level: number; readonly children: (room: number) => ReactNode }) {
  const { pad, room } = usePlace(undefined);
  const ground = fillOf(rolesOf(theme), "surface");
  const at = level * LEVEL + (pad < SIGN_CELLS ? SIGN_CELLS : 0);
  const width = Math.max(8, room - at);
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      marginLeft={at}
      width={width}
      borderStyle={RAIL}
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={toneColour(theme, "rest", undefined)}
      paddingLeft={1}
      paddingRight={1}
      {...(ground === undefined ? {} : { backgroundColor: ground })}
    >
      {children(width - 3)}
    </Box>
  );
}

const onSurface = (theme: WithTheme["theme"]): Fill | undefined =>
  fillOf(rolesOf(theme), "surface") === undefined ? undefined : "surface";

/** A line of output: only its tick or its cross has a colour. */
function OutputLine({ theme, line }: WithTheme & { readonly line: string }) {
  const on = onSurface(theme);
  const sign = /^(\s*)([✓✔√]|[✗✘✖×])(?=\s)/u.exec(line);
  const [whole = "", before = "", mark = ""] = sign ?? [];
  return (
    <Text wrap="truncate-end" color={toneColour(theme, "muted", on)}>
      {before}
      {mark === "" ? null : (
        <Text color={toneColour(theme, /[✓✔√]/u.test(mark) ? "good" : "bad", on)}>{mark}</Text>
      )}
      {line.slice(whole.length) || (mark === "" ? " " : "")}
    </Text>
  );
}

function MoreRow({ theme, words }: WithTheme & { readonly words: string }) {
  const opener: LineRow = { opens: ALL_STEPS };
  return (
    <Box flexShrink={0} {...opener}>
      <Text wrap="truncate-end" color={toneColour(theme, "dim", onSurface(theme))}>
        {words}
      </Text>
    </Box>
  );
}

/** One step as a whole: the command or the thing, and what came out. Of a command the last lines matter, of everything else the first ones. */
function StepInside({
  theme,
  source,
  row,
  level,
}: WithTheme & { readonly source: WorkFlowSource; readonly row: StepRow; readonly level: number }) {
  const on = onSurface(theme);
  const isRunning = row.state === "running";
  const kind = stepKind({ name: row.tool ?? "" });
  const isCommand = kind === "run";
  const text = (
    isRunning ? source.printed(row).join("\n") : (source.output(row) ?? row.tail.join("\n"))
  ).replace(/^\s*\n|\s+$/gu, "");
  const isDiff = !isCommand && row.state === "ok" && looksLikeDiff(text);
  const lines = text === "" ? [] : text.split("\n");
  const shown = isCommand ? lines.slice(-OUTPUT_LINES) : lines.slice(0, OUTPUT_LINES);
  const hidden = lines.length - shown.length;
  const more =
    hidden === 0 ? null : (
      <MoreRow
        theme={theme}
        words={`… ${plural(hidden, isCommand ? "earlier line" : "more line")} · Ctrl+O shows all`}
      />
    );
  return (
    <Inside theme={theme} level={level}>
      {(room) => {
        if (isDiff) {
          const rows = diffRows(changedFiles(text), room);
          return (
            <>
              <DiffLines
                theme={theme}
                rows={rows.slice(0, DIFF_LINES)}
                width={room}
                indent={0}
                file={row.what}
              />
              {rows.length <= DIFF_LINES ? null : (
                <MoreRow
                  theme={theme}
                  words={`… ${plural(rows.length - DIFF_LINES, "more line")} · Ctrl+O shows all`}
                />
              )}
            </>
          );
        }
        return (
          <>
            <Text wrap="wrap" color={toneColour(theme, "text", on)}>
              {isCommand ? <Text color={toneColour(theme, "dim", on)}>{"$ "}</Text> : null}
              {row.what}
            </Text>
            {isCommand ? more : null}
            {shown.map((line, index) => (
              <OutputLine key={index} theme={theme} line={line} />
            ))}
            {isCommand ? null : more}
            {shown.length > 0 ? null : (
              <Text color={toneColour(theme, "dim", on)}>
                {isRunning
                  ? "Nothing printed yet"
                  : row.outputLost === true
                    ? "Its output is no longer kept"
                    : isCommand
                      ? "It printed nothing"
                      : "It gave nothing back"}
              </Text>
            )}
          </>
        );
      }}
    </Inside>
  );
}

const LABEL_CELLS = 7;

function Fact({
  theme,
  label,
  words,
  tone = "text",
  wraps = false,
}: WithTheme & {
  readonly label: string;
  readonly words: string;
  readonly tone?: Tone;
  readonly wraps?: boolean;
}) {
  const on = onSurface(theme);
  return (
    <Box flexShrink={0}>
      <Box width={LABEL_CELLS} flexShrink={0}>
        <Text color={toneColour(theme, "dim", on)}>{label}</Text>
      </Box>
      <Text wrap={wraps ? "wrap" : "truncate-end"} color={toneColour(theme, tone, on)}>
        {words}
      </Text>
    </Box>
  );
}

/** One agent as a whole: its task, what it does or found, its newest steps, what it told the others, and the way to its page. */
function AgentInside({
  theme,
  source,
  run,
  board,
  helper,
  level,
}: WithTheme & {
  readonly source: WorkFlowSource;
  readonly run: number;
  readonly board: TeamBoardModel;
  readonly helper: TeamHelper;
  readonly level: number;
}) {
  const now = Date.now();
  const state = agentStateOf(helper);
  const running = helper.steps.filter(({ endedAt }) => endedAt === undefined).at(-1);
  const talks = helper.steps.filter(({ words }) => isTalk(words)).length;
  const trail = helper.steps
    .filter(({ endedAt, words }) => endedAt !== undefined && !isTalk(words))
    .slice(-TRAIL_STEPS);
  const earlier =
    helper.stepCount -
    talks -
    trail.length -
    (running === undefined || isTalk(running.words) ? 0 : 1);
  const told = toldBy(board, helper, TOLD_LINES);
  const found =
    helper.end === undefined
      ? undefined
      : state === "done"
        ? helper.sentence
        : (helper.reason ?? helper.sentence);
  return (
    <>
      <Inside theme={theme} level={level}>
        {(room) => (
          <>
            <Fact
              theme={theme}
              label="Task"
              words={inRows(helper.task.replace(/\s+/gu, " ").trim(), room - LABEL_CELLS)}
              wraps
            />
            {helper.end !== undefined ? null : (
              <Fact
                theme={theme}
                label="Now"
                tone="bright"
                words={
                  running === undefined
                    ? inRoom(agentDoes(helper, now), room - LABEL_CELLS)
                    : `${stepNow(running.words)} · ${longTime(now - running.at)}`
                }
              />
            )}
            {earlier > 0 ? (
              <Fact
                theme={theme}
                label="Did"
                tone="dim"
                words={`… ${plural(earlier, "earlier step")}`}
              />
            ) : null}
            {trail.map((step, index) => (
              <Box key={step.id} flexShrink={0}>
                <Box width={LABEL_CELLS} flexShrink={0}>
                  <Text color={toneColour(theme, "dim", onSurface(theme))}>
                    {index === 0 && earlier <= 0 ? "Did" : ""}
                  </Text>
                </Box>
                <Text wrap="truncate-end" color={toneColour(theme, "muted", onSurface(theme))}>
                  <Text
                    color={toneColour(theme, step.ok === false ? "bad" : "good", onSurface(theme))}
                  >
                    {step.ok === false ? "✗ " : "✓ "}
                  </Text>
                  {capital(`${step.words.did} ${step.words.subject}`.trim())}
                  {step.endedAt! - step.at < 100 ? "" : ` · ${stepTime(step.endedAt! - step.at)}`}
                </Text>
              </Box>
            ))}
            {told.map(({ isOwn, who, text }, index) => (
              <Fact
                key={index}
                theme={theme}
                label={index === 0 ? "Board" : ""}
                tone="muted"
                words={`${isOwn ? "→" : "←"} ${who}: ${text}`}
              />
            ))}
            {found === undefined || found === "" ? null : (
              <Fact
                theme={theme}
                label={state === "done" ? "Found" : "Why"}
                tone={state === "failed" ? "bad" : "text"}
                words={inRows(found, room - LABEL_CELLS)}
                wraps
              />
            )}
          </>
        )}
      </Inside>
      <FlowRow
        theme={theme}
        source={source}
        opens={threadAddress(run, helper.id)}
        level={level + 1}
        words={[{ text: "Open the whole thread", tone: "muted" }]}
      />
    </>
  );
}

/** One count for the row of the work, for the row of its agents and for the bottom of the screen. */
const agentsOf = (source: WorkFlowSource, team: TeamOfRun): AgentsNow =>
  source.agents?.(team) ?? agentsNow(team.helpers);

function Agents({
  theme,
  source,
  run,
  team,
}: WithTheme & {
  readonly source: WorkFlowSource;
  readonly run: number;
  readonly team: TeamOfRun;
}) {
  const { room } = usePlace(undefined);
  const { state } = source;
  const { board, helpers } = team;
  const now = Date.now();
  const address = workAddress(run, "agents");
  const isOpen = state.isOpen(address);
  const inOrder = agentsInOrder(helpers);
  const shown = inOrder.slice(0, MOST_AGENTS);
  const names = humanAgentNames(helpers.map(({ name }) => name));
  const nameOf = ({ name }: TeamHelper): string => names.get(name) ?? name;
  const longest = Math.min(24, Math.max(0, ...shown.map((helper) => cells(nameOf(helper)))));
  return (
    <>
      <FlowRow
        theme={theme}
        source={source}
        opens={address}
        level={1}
        isOpen={isOpen}
        words={[
          { text: "Agents" },
          { text: " · ", tone: "dim" },
          ...agentsWords(agentsOf(source, team)),
        ]}
      />
      {!isOpen
        ? null
        : shown.map((helper) => {
            const own = workAddress(run, "agent", helper.id);
            const isDown = state.isOpen(own);
            const is = agentStateOf(helper);
            const time = timeOfHelper(helper, now);
            const clock = time < 1_000 ? "" : teamClock(time);
            const doesRoom = room - 2 * LEVEL - 2 - longest - 2 - cells(clock) - 3;
            const does = inRoom(agentDoes(helper, now), Math.max(8, doesRoom));
            return (
              <Box key={helper.id} flexDirection="column" flexShrink={0}>
                <FlowRow
                  theme={theme}
                  source={source}
                  opens={own}
                  level={2}
                  isOpen={isDown}
                  words={[
                    AGENT_SIGNS[is],
                    { text: ` ${nameOf(helper).padEnd(longest)}` },
                    {
                      text: `  ${does}`,
                      tone: is === "failed" ? "bad" : is === "needs you" ? "waits" : "muted",
                    },
                    ...(clock === "" ? [] : [{ text: ` · ${clock}`, tone: "dim" as const }]),
                  ]}
                />
                {isDown ? (
                  <AgentInside
                    theme={theme}
                    source={source}
                    run={run}
                    board={board}
                    helper={helper}
                    level={2}
                  />
                ) : null}
              </Box>
            );
          })}
      {isOpen && inOrder.length > shown.length ? (
        <FlowRow
          theme={theme}
          source={source}
          opens={teamAddress(run, inOrder[0]!.id)}
          level={2}
          words={[
            {
              text: `${plural(inOrder.length - shown.length, "more agent")} on the team board`,
              tone: "muted",
            },
          ]}
        />
      ) : null}
    </>
  );
}

function Item({
  theme,
  source,
  run,
  item,
  team,
}: WithTheme & {
  readonly source: WorkFlowSource;
  readonly run: number;
  readonly item: FlowItem;
  readonly team: TeamOfRun | undefined;
}) {
  const { room, columns } = usePlace(undefined);
  const { state } = source;
  if (item.kind === "said")
    return <PlainRow theme={theme} level={1} words={item.text} tone="aside" />;
  if (item.kind === "agents")
    return team === undefined ? null : (
      <Agents theme={theme} source={source} run={run} team={team} />
    );
  const address = workAddress(run, item.key);
  const isOpen = state.isOpen(address);
  if (item.kind === "step") {
    const { label, result } = stepWords(item.row, Date.now());
    const failed = item.row.state === "failed";
    const sign: readonly Word[] = failed
      ? [{ text: "✗ ", tone: "bad" }]
      : item.row.state === "running"
        ? [{ text: "● ", tone: "omega" }]
        : [];
    return (
      <>
        <FlowRow
          theme={theme}
          source={source}
          opens={address}
          level={1}
          isOpen={isOpen}
          words={[...sign, ...label]}
          result={failed ? ["failed", result].filter((part) => part !== "").join(" · ") : result}
        />
        {isOpen ? <StepInside theme={theme} source={source} row={item.row} level={1} /> : null}
      </>
    );
  }
  const { label, names } = groupWords(item);
  const nameRoom = room - (columns >= WIDE_FROM ? RESULT_AT : LEVEL + wordsWidth(label) + 2);
  const rows = item.rows.slice(-MOST_IN_GROUP);
  return (
    <>
      <FlowRow
        theme={theme}
        source={source}
        opens={address}
        level={1}
        isOpen={isOpen}
        words={label}
        result={isOpen ? "" : namesIn(names, Math.min(nameRoom, Math.floor(room / 2)))}
      />
      {!isOpen
        ? null
        : rows.map((row) => {
            const own = workAddress(run, `s${row.seq}`);
            const isDown = state.isOpen(own);
            const { label: said, result } = stepWords(row, Date.now());
            return (
              <Box key={row.seq} flexDirection="column" flexShrink={0}>
                <FlowRow
                  theme={theme}
                  source={source}
                  opens={own}
                  level={2}
                  isOpen={isDown}
                  words={
                    item.of === "use"
                      ? said
                      : said.slice(1).map((word) => ({ ...word, text: word.text.trimStart() }))
                  }
                  result={result}
                />
                {isDown ? <StepInside theme={theme} source={source} row={row} level={2} /> : null}
              </Box>
            );
          })}
      {isOpen && rows.length < item.rows.length ? (
        <PlainRow
          theme={theme}
          level={2}
          words={`${count(item.rows.length - rows.length)} earlier · Ctrl+O shows all`}
          tone="dim"
        />
      ) : null}
    </>
  );
}

export interface WorkFlowCardProps extends WithTheme {
  readonly message: TuiMessage;
  readonly source: WorkFlowSource;
  /** The files that its first row names. */
  readonly files?: FindFile | undefined;
}

export const WorkFlowCard = memo(function WorkFlowCard({
  theme,
  message,
  source,
  files,
}: WorkFlowCardProps) {
  const { state } = source;
  const run = message.work?.run ?? runOfRow(message.id) ?? 0;
  const address = workAddress(run);
  const isLive = message.isAtWork === true;
  useSyncExternalStore(state.subscribe, () => state.sign(address));
  const { room } = usePlace(undefined);

  const facts = isLive ? source.factsNow() : (message.work ?? factsOfOld(message, run));
  // Of a row without numbers nobody knows when its work was.
  const team =
    facts !== undefined && (isLive || facts.until !== undefined)
      ? source.team(facts.since, facts.until ?? Infinity)
      : undefined;
  const agents = team === undefined ? undefined : agentsOf(source, team);
  const isMoving = isLive || (agents !== undefined && agentsGoOn(agents));
  const [, goOn] = useReducer((times: number) => times + 1, 0);
  useEffect(
    () =>
      subscribeMotion({
        level: "full",
        baseMs: source.everyMs,
        active: isMoving,
        essential: true,
        onTick: goOn,
      }),
    [isMoving, source.everyMs],
  );
  useEffect(() => (isMoving ? source.onAgents?.(goOn) : undefined), [isMoving, source]);
  if (facts === undefined) return null;
  const isOpen = state.isOpen(address);
  const live = isLive ? { isResting: source.isResting() } : undefined;
  const items = isOpen ? flowItems(source.steps(run), team) : [];
  const shown = items.slice(-MOST_ITEMS);
  return (
    <Box flexDirection="column" flexShrink={0}>
      <FlowRow
        theme={theme}
        source={source}
        opens={address}
        level={0}
        isOpen={isOpen}
        isHead
        isLive={isLive}
        words={headWords({ facts, room: room - (isLive ? 3 : 1), live, agents })}
        files={files}
      />
      {(facts.notes ?? []).map((note, index) => (
        <PlainRow key={index} theme={theme} level={0} words={note} wraps />
      ))}
      {isOpen && items.length > shown.length ? (
        <PlainRow
          theme={theme}
          level={1}
          words={`${plural(items.length - shown.length, "earlier step")} · Ctrl+O shows all`}
          tone="dim"
        />
      ) : null}
      {shown.map((item) => (
        <Item key={item.key} theme={theme} source={source} run={run} item={item} team={team} />
      ))}
      {isOpen && items.length === 0 ? (
        <PlainRow
          theme={theme}
          level={1}
          words={isLive ? "Nothing has ended yet" : "Its steps are no longer kept"}
          tone="dim"
        />
      ) : null}
      {isOpen && !isLive && facts.files !== undefined && facts.lead === undefined ? (
        <PlainRow theme={theme} level={1} words="/undo takes these changes back" tone="dim" />
      ) : null}
    </Box>
  );
});

/** A row of a chat from a version that did not keep the numbers: its own sentence is the first row, and its steps are there all the same. */
function factsOfOld({ text }: TuiMessage, run: number): WorkFacts {
  const [first = "", ...notes] = text.split("\n");
  return {
    run,
    since: 0,
    ms: 0,
    lead: first.replace(/^[✓✗■–] /u, ""),
    ...(notes.length === 0 ? {} : { notes: notes.map((note) => note.trim()) }),
  };
}

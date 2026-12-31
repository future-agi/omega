// What the workspace keeps off the page at rest and offers from every answer's ⋯ instead (ruling 2026-10-21 on P14:
// cut the map header's controls, never raise the budget): the run record, the turn's timing and Run this turn again, the
// agent's settings, its tests, and the conversations list; and the sheets they open (Run settings opens from the
// composer's footer, §6.4). One concern: which items apply
// now (an item that would not work is absent, calm rule 5) and the one sheet open at a time.

import { Suspense, useEffect, useMemo, useState, type ComponentType, type ReactElement } from "react"; import { lazyPart } from "./lazy-part.js";
import type { StudioEntrySchemas, StudioGraphDocument } from "@omega/studio-protocol/client";
import type { Loaded } from "./hooks.js";
import type { InputSchema } from "../input/composer-shape.js";
import { LazyEvaluatorsSheet, LazyKeyedStoreSheet } from "./lazy-sheets.js";
import { agentDatasets, openDatasets } from "../datasets/test-words.js";
import { useDatasetList } from "../datasets/useDatasets.js";
import { loadProblemFile, type EntryLoadProblem } from "../failure/load-problem.js";
import { takesConfigurable } from "../presets/preset-form.js";
import { LazyPresetSheet } from "../presets/LazyPresetSheet.js";
import { usePresets } from "../presets/usePresets.js";
import { runPolicyOf, runProjectOf, type RunOptions } from "../run-options/run-options.js";
import { ModelPicker } from "../presets/ModelPicker.js";
import { RunOptionsSheet } from "../run-options/RunOptionsSheet.js";
import { OUTPUT_LABEL } from "../output/output-menu.js";
import type { TurnAction } from "../story/turn-actions.js";
import { requestRailOpen } from "../threads/ThreadsRail.js";
import { SHARE_RUNNING_WORDS } from "../share/share-running.js";
import { useCallerRefusal } from "../connection/caller-may.js";

// The Share dialog is fetched when it is first opened, so the page's first load does not carry it.
const ShareSheet = lazyPart("Share", () => import("../share/ShareSheet.js").then((module) => module.ShareSheet), true);
const SHARE_TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const SHARE_EXECUTING = new Set(["running", "starting", "queued"]);

// The Datasets sheet loads the first time it opens, so its code stays out of the first page; Evaluators and Keyed store do the same in lazy-sheets.tsx.
const DatasetsSheet = lazyPart("Datasets", async () => (await import("../datasets/DatasetsSheet.js")).DatasetsSheet, true);

// Fetch the sheet on open and reuse its component on later opens.
function deferredSheet<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  let loaded: ComponentType<P> | undefined;
  return (props: P): ReactElement | null => {
    const [Sheet, setSheet] = useState(() => loaded);
    useEffect(() => {
      if (Sheet !== undefined) return;
      let open = true;
      void load().then((component) => {
        loaded = component;
        if (open) setSheet(() => component);
      }, () => undefined);
      return () => { open = false; };
    }, [Sheet]);
    return Sheet === undefined ? null : <Sheet {...props} />;
  };
}

const RunManySheet = deferredSheet(() => import("../runs/RunManySheet.js").then((module) => module.RunManySheet));
const SchemasSheet = deferredSheet(() => import("../schemas/SchemasSheet.js").then((module) => module.SchemasSheet));

export interface WorkspaceActionsInput {
  readonly entryId: string;
  /** The conversation the page shows: the model choice in Run settings can be kept for it. */
  readonly threadId?: string | undefined;
  readonly appendOnly?: boolean | undefined;
  /** The agent's name, as the page says it (never its id). */
  readonly agent: string;
  readonly graph: StudioGraphDocument | undefined;
  /** Nothing can be started or changed from here (an agent that cannot run or whose file does not load). */
  readonly readOnly: boolean;
  /** The entry's load error and module, while its file does not load (the Tests sheet then names that file). */
  readonly loadProblem?: EntryLoadProblem | undefined;
  /** The run record can open (its drawer goes with the map, so the map is on screen). */
  readonly canOpenRecord: boolean;
  /** Opens a turn's run record ("audit"), its timing ("trace") or what the program printed ("output"), over the map. */
  readonly openDrawer: (runId: string, drawer: "audit" | "trace" | "output") => void;
  /** The server keeps what the program prints (capability `dev-output`). */
  readonly keepsOutput?: boolean;
  /** Runs a turn again as a version of that turn, from its own stored input (`POST /runs/{id}/rerun`, a replay). */
  readonly runAgain: (runId: string) => void;
  /** The conversations rail can show (two columns). */
  readonly canListConversations: boolean;
  /** Starts a new conversation of the agent and moves the page to it; words when it could not. */
  readonly newConversation: (() => Promise<string | void>) | undefined;
  readonly runOptions: RunOptions;
  readonly setRunOptions: (next: RunOptions) => void;
  /** "Send without a conversation", set in Run settings (the conversations list keeps no switch here: rule 14). */
  readonly stateless: boolean;
  readonly setStateless: (next: boolean) => void;
  /** A turn can start from the conversation's saved state here (Run settings offers the choice only then). */
  readonly canSeedFromThreadState?: boolean | undefined;
  /** The run's model takes a reasoning effort: Run settings offers the choice only then. */
  readonly reasoning?: boolean | undefined;
  /** The agent's input schema (undefined while it is read, null when it declares none): Run several inputs reads its shape. */
  readonly inputSchema?: InputSchema | null | undefined;
  /** The entry's schemas as the page loaded them (the Schemas sheet shows this read; it makes none of its own). */
  readonly schemas?: Loaded<StudioEntrySchemas> | undefined;
  /** Opens a run Run several inputs started. */
  readonly openRun?: (runId: string) => void;
}

export interface WorkspaceActions {
  readonly actions: readonly TurnAction[];
  /** The sheet open now, if any. */
  readonly sheet: ReactElement | null;
  /** Opens a sheet by its item's id (the new conversation's own links use it). */
  readonly open: (id: "run-settings" | "run-many" | "settings" | "tests" | "evaluators" | "keyed-store" | "schemas") => void;
}

type Sheet = "run-settings" | "run-many" | "settings" | "tests" | "evaluators" | "keyed-store" | "schemas";

/**
 * Why the Tests sheet runs nothing from here, in its own words (undefined: it runs them). While the entry's file does not
 * load, the file the cause card names; else an agent that cannot run here.
 */
export function testsRunWords(input: Pick<WorkspaceActionsInput, "readOnly" | "agent" | "loadProblem">): string | undefined {
  if (!input.readOnly) return undefined;
  if (input.loadProblem !== undefined) return `Running them needs ${loadProblemFile(input.loadProblem.error, input.loadProblem.module)} to load.`;
  return `Running them needs ${input.agent} to run here.`;
}

/** The words the step's "Run again from the beginning" has too (inspector/StepView.tsx). */
export const RUN_AGAIN_NOTE = "Runs every step for real: what it books, sends or pays happens again.";

/** An item the caller's list refuses: shown off, with the reason, on every turn (turn-actions.ts `blocked`). */
const offWith = (reason: string | null): Pick<TurnAction, "blocked" | "reason"> => (reason === null ? {} : { blocked: () => reason, reason });

export function useWorkspaceActions(input: WorkspaceActionsInput): WorkspaceActions {
  const { entryId, agent, graph, readOnly, canOpenRecord, openDrawer, runAgain, canListConversations, newConversation, runOptions, setRunOptions,
    stateless, setStateless, keepsOutput = false } = input;
  const [sheet, setSheet] = useState<Sheet | undefined>();
  const [sharing, setSharing] = useState<string>();
  const presets = usePresets(entryId);
  const datasets = useDatasetList();
  const options = presets.catalog?.options;
  // A setting can change something here: an agent Studio can change, a context schema, declared node fields, LangGraph
  // configurable values, or a kept one.
  const settable = options !== undefined && (options.agents.some((agent) => !agent.inline) || options.contextSchema !== null
    || options.nodes.length > 0 || takesConfigurable(options) || (presets.catalog?.presets.length ?? 0) > 0);
  // Tests… shows once this agent has a test (kept from it, or written by hand: another agent's never count), and before
  // that to somebody who may write or import the first ones here.
  const refusedTests = useCallerRefusal("datasets:update");
  // A set that names no agent counts too: the sheet asks whose it is.
  const kept = datasets.state === "ready" && agentDatasets(datasets.value.datasets, entryId).length + openDatasets(datasets.value.datasets, []).length > 0;
  const tests = kept || (datasets.state === "ready" && !readOnly && refusedTests === null);
  const refusedRun = useCallerRefusal("run");
  const refusedCreate = useCallerRefusal("threads:create");
  const refusedShare = useCallerRefusal("shares:create");
  const actions = useMemo(() => {
    const items: TurnAction[] = [];
    if (canOpenRecord) {
      items.push({ id: "record", label: "Run record", group: "turn", select: (runId) => openDrawer(runId, "audit") });
      items.push({ id: "timing", label: "Timing", group: "turn", select: (runId) => openDrawer(runId, "trace") });
      if (keepsOutput) items.push({ id: "output", label: OUTPUT_LABEL, group: "turn", whileRunning: true, select: (runId) => openDrawer(runId, "output") });
    }
    // Share is offered on a finished turn; a turn still executing shows it disabled, with the reason; one that is paused,
    // waiting or interrupted has nothing to share yet, so it is absent (calm rule 5).
    items.push({
      id: "share", label: "Share…", group: "turn", whileRunning: true, select: (runId) => setSharing(runId),
      availableFor: (record) => record === undefined || SHARE_TERMINAL.has(record.status),
      blocked: (record) => refusedShare ?? (record !== undefined && SHARE_EXECUTING.has(record.status) ? SHARE_RUNNING_WORDS : undefined),
      ...(refusedShare === null ? {} : { reason: refusedShare })
    });
    // What the caller's list refuses shows off, with the reason (caller-controls.ts).
    if (!readOnly) items.push({ id: "run-again", label: "Run this turn again", note: RUN_AGAIN_NOTE, group: "turn", select: runAgain, ...offWith(refusedRun) });
    if (!readOnly && settable) items.push({ id: "settings", label: "Agents…", group: "agent", select: () => setSheet("settings") });
    // Tests… at every width (P10: Compare works at 390): where nothing can be started here, the sheet reads and compares only.
    if (tests) items.push({ id: "tests", label: "Tests…", group: "agent", select: () => setSheet("tests"), ...(kept ? {} : { menuOnly: true as const }) });
    items.push({ id: "evaluators", label: "Evaluators…", group: "agent", select: () => setSheet("evaluators") });
    if (input.schemas !== undefined) items.push({ id: "schemas", label: "Schemas…", group: "agent", select: () => setSheet("schemas") });
    items.push({ id: "keyed-store", label: "Keyed store…", group: "agent", select: () => setSheet("keyed-store") });
    if (!readOnly && newConversation !== undefined) items.push({ id: "new-conversation", label: "New chat", group: "agent", select: () => newConversation(), ...offWith(refusedCreate) });
    if (canListConversations) items.push({ id: "conversations", label: "Show chats", key: "\\", group: "agent", select: () => requestRailOpen() });
    return items;
  }, [canOpenRecord, openDrawer, keepsOutput, runAgain, readOnly, settable, tests, kept, canListConversations, newConversation, input.schemas !== undefined, refusedRun, refusedCreate, refusedShare]);
  const close = () => setSheet(undefined);
  const share = sharing === undefined ? null : (
    <Suspense fallback={null}><ShareSheet runId={sharing} close={() => setSharing(undefined)} /></Suspense>
  );
  const shown = sheet === "settings" ? <LazyPresetSheet entryId={entryId} entryName={agent} graph={graph} close={close} />
    : sheet === "tests" ? (
      <Suspense fallback={null}><DatasetsSheet entryId={entryId} agent={agent} graph={graph} close={close} readOnly={testsRunWords(input)} /></Suspense>
    )
      : sheet === "evaluators" ? <LazyEvaluatorsSheet entryId={entryId} close={close} readOnly={readOnly} />
      : sheet === "schemas" && input.schemas !== undefined ? <SchemasSheet schemas={input.schemas} close={close} />
      : sheet === "keyed-store" ? <LazyKeyedStoreSheet close={close} />
      : sheet === "run-many" ? (
        <Suspense fallback={null}><RunManySheet entryId={entryId} agent={agent} schema={input.inputSchema} policy={runPolicyOf(runOptions)} project={runProjectOf(runOptions)} preset={presets.ref} close={close}
          {...(input.openRun === undefined ? {} : { openRun: input.openRun })} /></Suspense>
      )
      : sheet === "run-settings" ? (
        <RunOptionsSheet value={runOptions} stateless={stateless} close={close} appendOnly={input.appendOnly} model={<ModelPicker entryId={entryId} threadId={input.threadId} visibleLabel />} canSeed={input.canSeedFromThreadState === true}
          reasoning={input.reasoning === true} projectBeside
          onDone={(next, alone) => { setRunOptions(next); if (alone !== undefined) setStateless(alone); close(); }} />
      )
        : null;
  return { actions, sheet: share ?? shown, open: setSheet };
}

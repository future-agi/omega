// The page's seam for changing a step (lane U4, S2): one concern. It decides, from the capabilities omega dev
// advertises and the window, which change controls exist (a missing one is absent, calm rule 5), and which editor takes
// the left column for the route: Settings for a node (`tab=settings`), its Code (`tab=code`), or Edit output and
// continue (`tab=fork`, the fork editor, moved into the left column so the map on the right stays full, §6.7). The map's
// cards and the step view's ⋯ open them; EntryView only places what this returns.

import { useMemo, type ReactElement } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import type { PanelProps, PanelSelection } from "../app/registry.js";
import { LazyForkPanel } from "../fork/lazy-fork-panel.js";
import type { EntryLoadError } from "../failure/load-problem.js";
import type { StepMenuItem } from "../inspector/StepMenu.js";
import { NodeSettings } from "../presets/NodeSettings.js";
import type { NodeActionsValue } from "../presets/NodeActions.js";
import { changeableAgentOf } from "../presets/node-settings.js";
import type { PresetControls } from "../presets/usePresets.js";
import type { PanelTab } from "../router/routes.js";
import type { RunModel } from "../run/run-model.js";
import { CodeEditor } from "./CodeEditor.js";
import { useCallerRefusal } from "../connection/caller-may.js";

export interface NodeEditorsInput {
  readonly entryId: string;
  readonly graph: StudioGraphDocument | undefined;
  readonly run: RunModel | undefined;
  /** The entry's load error and module, while its code does not load (the code editor says so after a save). */
  readonly load: { readonly error: EntryLoadError; readonly module: string } | undefined;
  readonly capabilities: readonly string[];
  readonly presets: PresetControls;
  /** No changes from here (an agent that cannot run). */
  readonly readOnly: boolean;
  /**
   * No settings changes from here, though the code may be edited: the entry's file does not load (omega dev refuses a
   * settings save then, while editing the code is how the file gets fixed). Neither Change settings… nor a link to a
   * node's settings opens them; the step shows instead.
   */
  readonly settingsReadOnly?: boolean;
  /**
   * No code editing from here (e.g. a bridged LangGraph / Python entry whose native nodes cannot be opened by Studio's
   * JS/TS source editor). Both the node card's Code button and the step menu's Edit code… stay absent.
   */
  readonly codeReadOnly?: boolean;
  /** Opens a node in the left column on a tab. */
  readonly openNode: (nodeId: string, tab: PanelTab) => void;
  readonly openRun: (runId: string, threadId: string | null) => void;
  readonly close: () => void;
}

export interface NodeEditors {
  readonly actions: NodeActionsValue;
  /** The step view's ⋯ items for a node. */
  readonly menu: (nodeId: string) => StepMenuItem[];
  /** The editor that takes the left column for this selection and tab, or undefined (the step view or the story). */
  readonly editor: (selection: PanelSelection | undefined, tab: PanelTab | undefined, where: string | undefined, fork: PanelProps) => ReactElement | undefined;
}

/** Visible reason shown on bridged entries whose native source (e.g. Python) cannot be edited in Studio's JS/TS editor. */
export const BRIDGE_CODE_EDIT_REASON = "Python source: edit it in your editor; Studio reloads on save";

export function useNodeEditors(input: NodeEditorsInput): NodeEditors {
  const { entryId, graph, run, load, capabilities, presets, readOnly, settingsReadOnly = false, codeReadOnly = false, openNode, openRun, close } = input;
  const isBridge = codeReadOnly || graph?.kind === "bridge";
  const canSettings = !readOnly && !settingsReadOnly && capabilities.includes("presets");
  const canCode = !readOnly && !isBridge && capabilities.includes("source-edit");
  // Reading a node's code is the operator's alone on omega serve: a caller the list refuses sees Code off, with the reason.
  const codeRefused = useCallerRefusal("source:read");
  const bridgeCodeReason = !readOnly && isBridge && capabilities.includes("source-edit")
    ? (codeRefused ?? BRIDGE_CODE_EDIT_REASON)
    : undefined;
  const catalog = presets.catalog;
  const actions = useMemo<NodeActionsValue>(() => ({
    hasSettings: (nodeId) => changeableAgentOf(catalog, nodeId) !== undefined,
    ...(canSettings ? { settings: (nodeId: string) => openNode(nodeId, "settings") } : {}),
    ...(canCode ? { code: (nodeId: string) => openNode(nodeId, "code") } : {}),
    ...(bridgeCodeReason !== undefined ? { codeReason: bridgeCodeReason } : {})
  }), [catalog, canSettings, canCode, bridgeCodeReason, openNode]);
  const menu = (nodeId: string): StepMenuItem[] => {
    const editableNode = graph?.nodes.find((node) => node.id === nodeId && node.kind !== "input" && node.kind !== "output") !== undefined;
    return [
      ...(canSettings && changeableAgentOf(catalog, nodeId) !== undefined
        ? [{ id: "node-settings", label: "Change settings…", testId: "step-view-node-settings", select: () => openNode(nodeId, "settings") }] : []),
      ...(canCode && editableNode
        ? [{ id: "node-code", label: "Edit code…", testId: "step-view-node-code", select: () => openNode(nodeId, "code"), ...(codeRefused === null ? {} : { reason: codeRefused }) }] : []),
      ...(!canCode && bridgeCodeReason !== undefined && editableNode
        ? [{ id: "node-code", label: "Edit code…", testId: "step-view-node-code", select: () => undefined, reason: bridgeCodeReason }] : [])
    ];
  };
  const editor: NodeEditors["editor"] = (selection, tab, where, fork) => {
    if (selection?.kind === "fork") return <LazyForkPanel {...fork} />;
    if (selection?.kind !== "node") return undefined;
    const common = { entryId, nodeId: selection.nodeId, graph, run, where, close, openRun };
    if (tab === "settings" && canSettings) return <NodeSettings {...common} />;
    if (tab === "code" && canCode) return <CodeEditor key={selection.nodeId} {...common} load={load} />;
    return undefined;
  };
  return { actions, menu, editor };
}

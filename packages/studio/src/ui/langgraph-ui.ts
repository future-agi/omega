// Reads langgraph.json `ui` / `ui_config` of a Python graph project: the settings Studio applies by bundling the
// component files for each entry's chat. A Node project's `ui` stays refused by describeLangGraph.
import path from "node:path";
import { isJsonObject, type JsonObject } from "@omega/studio-protocol";
import { describeLangGraph, pythonBuildKeyProblem } from "../langgraph/config.js";
import { readProjectJson } from "../project/project-text.js";

export interface LangGraphUiConfig { readonly ui: Readonly<Record<string, string>>; readonly uiConfig: JsonObject }

/** The root langgraph.json's ui and ui_config for a Python graph project; undefined when it sets no `ui` or is not a Python project. */
export function readLangGraphUi(projectRoot: string): LangGraphUiConfig | undefined {
  let raw: unknown;
  try { raw = readProjectJson(path.join(projectRoot, "langgraph.json")); } catch { return undefined; }
  if (!isJsonObject(raw) || !Object.hasOwn(raw, "ui")) return undefined;
  try {
    const graphs = describeLangGraph(raw, "langgraph.json");
    if (graphs.length === 0 || graphs.some((graph) => graph.language !== "python")) return undefined;
  } catch { return undefined; }
  if (pythonBuildKeyProblem("ui", raw.ui) !== undefined) return undefined;
  const config = Object.hasOwn(raw, "ui_config") ? raw.ui_config : {};
  if (!isJsonObject(config)) return undefined;
  return { ui: raw.ui as Record<string, string>, uiConfig: config };
}

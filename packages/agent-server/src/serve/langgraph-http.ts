import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parseLangGraphHttp, type StudioLangGraphHttpConfig } from "@omega/studio";

const MAX_BYTES = 1024 * 1024;

/**
 * The `http` section of the project's root langgraph.json, parsed strictly, or undefined when the project has none.
 * A setting omega serve does not support throws an error naming it, so the server never starts ignoring it.
 */
export function readLangGraphHttp(projectPath: string): StudioLangGraphHttpConfig | undefined {
  const directory = statSync(projectPath).isDirectory();
  const root = realpathSync(directory ? projectPath : path.dirname(projectPath));
  const file = path.join(root, "langgraph.json");
  if (!existsSync(file)) return undefined;
  const real = realpathSync(file), relative = path.relative(root, real);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !statSync(real).isFile() || statSync(real).size > MAX_BYTES) {
    throw new Error("langgraph.json must be a regular file inside the project, at most 1 MiB.");
  }
  let raw: unknown;
  try { raw = JSON.parse(decodeProjectText(readFileSync(real))); } catch { throw new Error("langgraph.json is not valid JSON."); }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Object.hasOwn(raw, "http")) return undefined;
  return parseLangGraphHttp((raw as Record<string, unknown>).http);
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { decodeProjectText } from "../project-text.js";

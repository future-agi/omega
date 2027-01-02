/**
 * A page that `web_fetch` read is kept in the workspace, so that the model can search all of it later. Such a search brings
 * nothing of the person's: it is the public page that they said yes to. Whether a file is such a page is told by the file
 * itself: it is named after the sum of its content, so another file that was moved there is none.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { ToolCall } from "@omega/core";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";

const PAGE = /^([0-9a-f]{64})\.[a-z0-9]{1,8}(\.base64)?$/u;
/** A line of `grep` in a kept page: `<page>:<line>:<text>`, with `-` for a line around a hit, `<page>:<count>` or `<page>`. */
const PAGE_OF_LINE =
  /^(?:\.\/)?(\.omega-artifacts\/web-fetch\/[0-9a-f]{64}\.[a-z0-9]{1,8}(?:\.base64)?)(?=:\d|-\d+-|$)/u;
/** Lines of Omega's own among the hits: what it masked, and that it cut the rest off. */
const OWN_LINE =
  /^(?:--|\[Omega masked \d+ secret[^\]]{1,300} in this result before you saw it; [^\]]{1,40} not available to you\.\]|…\[truncated \d+ chars\])?$/u;
const FOLDER = [".omega-artifacts", "web-fetch"];
/** Omega's own tools that give back what stands in the file at `path`, and nothing else. */
const READERS: ReadonlySet<string> = new Set([
  "file_read",
  "grep",
  "file_search",
  "extract_pdf",
  "view_image",
]);
/** The ones that look through a folder. */
const SEARCHERS: ReadonlySet<string> = new Set(["grep", "file_search", "find_files", "file_list"]);
/** `web_fetch` keeps no larger page. */
const LARGEST_PAGE = 30 * 1024 * 1024;
/** The pages that were looked at, with what they were then: a folder of many is not read again for each search. */
const MAX_KNOWN_PAGES = 512;
const known = new Map<string, string>();

export interface OwnNetwork {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly allowCidrs?: readonly string[] | undefined;
}

/**
 * Whether this call of Omega's own reads kept pages in `root` and nothing else: one page, their folder, or, once its `result`
 * is there, a search whose every hit is in such a page. False where a setting opens a part of the person's own network to
 * `web_fetch`: a page can be from there then.
 */
export function readsFetchedPage(
  { name, arguments: args }: Pick<ToolCall, "name" | "arguments">,
  root: string,
  ownNetwork: OwnNetwork,
  result?: unknown,
): boolean {
  if (!READERS.has(name) && !SEARCHERS.has(name)) return false;
  if ((ownNetwork.allowCidrs ?? []).length > 0) return false;
  if ((ownField(ownNetwork.env, "OMEGA_WEB_FETCH_ALLOW_CIDRS") ?? "").trim() !== "") return false;
  const given = ownField(args, "path") ?? ".";
  if (typeof given !== "string" || given.includes("\0")) return false;
  try {
    const folder = path.join(realpathSync(root), ...FOLDER);
    const at = path.resolve(root, given);
    if (READERS.has(name) && (isMissing(folder, at) || isPage(folder, at))) return true;
    if (!SEARCHERS.has(name)) return false;
    if (
      realpathOf(at) === folder &&
      readdirSync(folder).every((file) => isPage(folder, path.join(folder, file)))
    )
      return true;
    const hits = result === undefined ? [] : filesIn(name, at, root, result);
    return hits !== undefined && hits.length > 0 && hits.every((file) => isPage(folder, file));
  } catch {
    return false;
  }
}

function isPage(folder: string, file: string): boolean {
  const page = regExpExec(PAGE, path.basename(file));
  if (page === null || realpathOf(path.dirname(file)) !== folder) return false;
  const { size, mtimeMs, ctimeMs, ino } = lstatSync(file);
  if (!lstatSync(file).isFile() || size > LARGEST_PAGE) return false;
  const look = `${size} ${mtimeMs} ${ctimeMs} ${ino}`;
  const real = path.join(folder, path.basename(file));
  if (known.get(real) === look) return true;
  const kept = readFileSync(real);
  const content = page[2] === undefined ? kept : Buffer.from(kept.toString("latin1"), "base64");
  if (createHash("sha256").update(content).digest("hex") !== page[1]) return false;
  known.delete(real);
  known.set(real, look);
  while (known.size > MAX_KNOWN_PAGES) {
    const oldest = known.keys().next().value;
    if (oldest === undefined) break;
    known.delete(oldest);
  }
  return true;
}

/** A page is asked for that is not there, as with a wrong letter in its name. */
function isMissing(folder: string, file: string): boolean {
  if (realpathOf(path.dirname(file)) !== folder) return false;
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function realpathOf(place: string): string | undefined {
  try {
    return realpathSync(place);
  } catch {
    return undefined;
  }
}

/** The files that a search shows something of; undefined when its result does not say so. */
function filesIn(tool: string, at: string, root: string, result: unknown): string[] | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const field = (name: string): unknown => ownField(result as Record<string, unknown>, name);
  if (tool === "grep") {
    const matches = field("matches");
    if (typeof matches !== "string") return undefined;
    const places = [root, realpathSync(root)].map((place) => `${place}/`);
    return matches
      .split("\n")
      .filter((line) => !regExpTest(OWN_LINE, line))
      .map((line) => {
        const inside = places.find((place) => line.startsWith(place)) ?? "";
        const page = regExpExec(PAGE_OF_LINE, line.slice(inside.length, inside.length + 200))?.[1];
        return path.resolve(root, page ?? ".");
      });
  }
  const list = field({ file_search: "matches", find_files: "paths", file_list: "entries" }[tool]!);
  if (!Array.isArray(list)) return undefined;
  return list.map((one: unknown) => {
    const file =
      typeof one === "object" && one !== null
        ? ownField(one as Record<string, unknown>, "path")
        : one;
    if (typeof file !== "string") return root;
    return tool === "file_list" ? path.join(at, file) : path.resolve(root, file);
  });
}

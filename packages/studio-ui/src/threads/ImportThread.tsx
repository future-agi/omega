// Open a deployment thread in this deployment or project: one concern. On a connected `omega dev` or `omega serve` page,
// the rail offers "Open a deployment chat…": a sheet with the thread's page link copied from another deployment's
// Studio (`<origin>/#/t/<thread id>`, read with the page's own key and route parsers) and the deployment's key. A copied
// link carries no deployment key, so the key has its own field; a link that does carry one (`#t=<key>&/t/<thread id>`)
// is read with that key. The page asks that origin, with that key, through a second client: its info (it must be `omega serve`), the thread and its whole
// history (paged, bounded by what an import may carry). It shows the thread's name and entry; the confirm button
// ("Open in this project" on omega dev, "Open in this deployment" on omega serve) sends the history to this server's
// `POST /studio/v1/threads/import` and opens the new thread. A link to this same server is refused before any request.
// Every refusal is one plain line; this server's 403 on the import reads in the role's voice (refusedOnAttempt).

import { useRef, useState, type FormEvent, type ReactElement } from "react";
import {
  StudioClient, StudioClientError, studioTokenFromHash, STUDIO_THREAD_IMPORT_MAX_BYTES, STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS,
  STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS, STUDIO_THREAD_IMPORT_MAX_RUNS,
  type StudioCheckpoint, type StudioThread, type StudioThreadImportRequest, type StudioThreadImportRun
} from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { KeyField } from "../connection/KeyField.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { parseRoute } from "../router/routes.js";
import { ImportThreadFrame, type ImportThreadSheetProps } from "./ImportThreadLauncher.js";
import { threadName } from "./thread-words.js";

// The rail's link that opens this sheet (ImportThreadAction.tsx) loads this module as its own chunk.
import { IMPORT_THREAD_ABILITIES } from "./ImportThreadLauncher.js";
import { isRecord, plural } from "../util/shared-guards.js";
export { ImportThreadAction } from "./ImportThreadAction.js";

/** The largest page of history the server answers (`STUDIO_THREAD_HISTORY_MAX_LIMIT`). */
const HISTORY_PAGE = 200;
const MAX_NAME = 200;

export const IMPORT_BAD_LINK = "That isn't a link to a deployment chat. Paste the chat's page link from the deployment's Studio, like https://…/#/t/<chat id>.";
export const IMPORT_NOT_DEPLOYMENT = "That link opens an omega dev page, not a deployment. Paste a chat link from the deployment's Studio (omega serve).";
export const IMPORT_KEY_REFUSED = "The deployment refused the key. Paste the deployment's Studio key in the key field and try again.";
export const IMPORT_NO_THREAD = "The deployment has no chat with that id. Copy the chat's link from the deployment's Studio again.";
export const IMPORT_NO_ENTRY = "That chat belongs to no entry, so it can't be opened here. Pick a chat started on an entry.";
export const IMPORT_PAGES_REPEAT = "The deployment's history pages repeat, so the whole chat can't be read. Nothing was opened here.";
export const IMPORT_NO_RUNS = "That chat has no runs, so there is nothing to open here. Send it a message on the deployment first.";
export const IMPORT_TOO_LARGE = `The chat's history is too large to open here (at most ${STUDIO_THREAD_IMPORT_MAX_RUNS} runs, `
  + `${STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS} checkpoints a run, ${STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS} checkpoints and 2 MB). Pick a shorter chat.`;
/** The deployment did not answer this page: unreachable, or it does not allow this page's origin. */
export const IMPORT_SAME_SERVER = "That chat is already on this deployment. Paste a chat link from another deployment's Studio.";

export function importUnreachable(pageOrigin: string): string {
  return `The deployment didn't answer this page. Start it with --allow-origin ${pageOrigin} and try again.`;
}

/** A thread link: the deployment's origin, the key in its fragment (if any) and the thread it names. */
export interface DeploymentThreadLink {
  readonly origin: string;
  readonly token: string | undefined;
  readonly threadId: string;
}

/** Reads a pasted thread page link, or undefined when it is not one. */
export function parseDeploymentThreadLink(text: string): DeploymentThreadLink | undefined {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return undefined; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const { token, rest } = studioTokenFromHash(url.hash);
  const route = parseRoute(rest);
  if (route.kind !== "thread") return undefined;
  return { origin: url.origin, token, threadId: route.threadId };
}

/** What was read from the deployment, ready to import. */
export interface DeploymentThreadRead {
  readonly thread: StudioThread;
  readonly request: StudioThreadImportRequest;
  readonly checkpoints: number;
}

/** A refusal said in one plain line. */
export class ImportRefusal extends Error {}

const own = (value: unknown, key: string): unknown => (isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined);

/**
 * Reads the deployment's thread and its whole history (newest first, paged) and groups it into the import body: runs
 * oldest first, each with its checkpoints oldest first. Refuses (ImportRefusal) what an import could not carry.
 */
export async function readDeploymentThread(client: StudioClient, link: DeploymentThreadLink, pageOrigin: string): Promise<DeploymentThreadRead> {
  const asked = async <T,>(request: () => Promise<T>, notFound = IMPORT_NO_THREAD): Promise<T> => {
    try { return await request(); } catch (error) {
      if (!(error instanceof StudioClientError) || error.status === 403) throw new ImportRefusal(importUnreachable(pageOrigin));
      if (error.status === 401) throw new ImportRefusal(IMPORT_KEY_REFUSED);
      if (error.status === 404) throw new ImportRefusal(notFound);
      throw new ImportRefusal(error.message);
    }
  };
  const info = await asked(() => client.info(), IMPORT_NOT_DEPLOYMENT);
  if (own(own(info, "server"), "name") !== "omega serve") throw new ImportRefusal(IMPORT_NOT_DEPLOYMENT);
  const thread = await asked(() => client.getThread(link.threadId));
  const entryId = own(thread, "entryId");
  if (typeof entryId !== "string" || entryId === "") throw new ImportRefusal(IMPORT_NO_ENTRY);

  // Newest first across the whole thread: newest run first, each run's newest checkpoint first.
  const items: { readonly runId: string; readonly checkpoint: StudioCheckpoint }[] = [];
  const seen = new Set<string>(), kept = new Set<string>();
  let before: string | undefined;
  for (;;) {
    const cursor = before;
    const page = await asked(() => client.threadHistory(link.threadId, { limit: HISTORY_PAGE, ...(cursor === undefined ? {} : { before: cursor }) }));
    const pageItems = own(page, "items");
    if (!Array.isArray(pageItems)) throw new ImportRefusal(IMPORT_NOT_DEPLOYMENT);
    for (const item of pageItems as unknown[]) {
      const runId = own(item, "runId"), checkpoint = own(item, "checkpoint");
      if (typeof runId !== "string" || !isRecord(checkpoint)) throw new ImportRefusal(IMPORT_NOT_DEPLOYMENT);
      // A fork keeps its parent's checkpoint ids, so a page can start again inside an earlier one: keep each run's checkpoint once.
      const id = own(checkpoint, "id"), key = JSON.stringify([runId, id]);
      if (kept.has(key)) continue;
      kept.add(key);
      items.push({ runId, checkpoint: checkpoint as unknown as StudioCheckpoint });
    }
    if (items.length > STUDIO_THREAD_IMPORT_MAX_CHECKPOINTS) throw new ImportRefusal(IMPORT_TOO_LARGE);
    const next = own(page, "before");
    if (typeof next !== "string" || pageItems.length === 0) break;
    // A page that ends where an earlier one did would leave the rest unread: refuse rather than import part of it.
    if (seen.has(next)) throw new ImportRefusal(IMPORT_PAGES_REPEAT);
    seen.add(next);
    before = next;
  }
  if (items.length === 0) throw new ImportRefusal(IMPORT_NO_RUNS);

  const byRun = new Map<string, StudioCheckpoint[]>();
  for (const { runId, checkpoint } of items) {
    const run = byRun.get(runId);
    if (run === undefined) byRun.set(runId, [checkpoint]); else run.push(checkpoint);
  }
  const runs: StudioThreadImportRun[] = [...byRun].reverse().map(([runId, checkpoints]) => ({ runId, checkpoints: checkpoints.reverse() }));
  if (runs.length > STUDIO_THREAD_IMPORT_MAX_RUNS || runs.some((run) => run.checkpoints.length > STUDIO_THREAD_IMPORT_MAX_RUN_CHECKPOINTS)) {
    throw new ImportRefusal(IMPORT_TOO_LARGE);
  }
  const name = own(thread, "name");
  const request: StudioThreadImportRequest = {
    entryId,
    ...(typeof name === "string" && name.trim() !== "" && name.length <= MAX_NAME && name !== thread.id ? { name } : {}),
    source: { url: link.origin, threadId: link.threadId },
    runs
  };
  if (new TextEncoder().encode(JSON.stringify(request)).byteLength > STUDIO_THREAD_IMPORT_MAX_BYTES) throw new ImportRefusal(IMPORT_TOO_LARGE);
  return { thread, request, checkpoints: items.length };
}

type Step =
  | { readonly kind: "idle" }
  | { readonly kind: "reading" }
  | { readonly kind: "read"; readonly read: DeploymentThreadRead }
  | { readonly kind: "importing"; readonly read: DeploymentThreadRead };

export function ImportThreadSheet({ close, navigate, onServe, serverOrigin, importThread }: ImportThreadSheetProps): ReactElement {
  const [link, setLink] = useState("");
  const [key, setKey] = useState("");
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [problem, setProblem] = useState<string | undefined>();
  // Each read or import gets a ticket; editing the link or closing makes an older answer stale.
  const ticket = useRef(0);
  const shut = () => { ticket.current++; close(); };
  const pageOrigin = window.location.origin;
  const connection = useOptionalConnection()?.connection;

  const read = async () => {
    const mine = ++ticket.current;
    setProblem(undefined);
    const parsed = parseDeploymentThreadLink(link);
    if (parsed === undefined) { setStep({ kind: "idle" }); setProblem(IMPORT_BAD_LINK); return; }
    if (parsed.origin === serverOrigin) { setStep({ kind: "idle" }); setProblem(IMPORT_SAME_SERVER); return; }
    setStep({ kind: "reading" });
    try {
      const client = new StudioClient({ baseUrl: parsed.origin, token: parsed.token ?? key.trim() });
      const done = await readDeploymentThread(client, parsed, pageOrigin);
      if (mine === ticket.current) setStep({ kind: "read", read: done });
    } catch (error) {
      if (mine !== ticket.current) return;
      setStep({ kind: "idle" });
      setProblem(error instanceof ImportRefusal ? error.message : importUnreachable(pageOrigin));
    }
  };
  const open = async (done: DeploymentThreadRead) => {
    const mine = ++ticket.current;
    setProblem(undefined);
    setStep({ kind: "importing", read: done });
    try {
      const created = await importThread(done.request);
      if (mine !== ticket.current) return;
      close();
      navigate({ kind: "thread", threadId: created.id, runId: created.lastRunId ?? undefined, xray: 0 });
    } catch (error) {
      if (mine !== ticket.current) return;
      setStep({ kind: "read", read: done });
      // A 403 in the role's voice (caller-may.ts), as the rail's link says it: the first ability the list refuses, else a new conversation.
      const info = connection?.info;
      const ability = IMPORT_THREAD_ABILITIES.find((each) => refusedReason(info, each) !== null) ?? "threads:create";
      setProblem(refusedOnAttempt(error, ability, info) ?? (error instanceof Error ? error.message : String(error)));
    }
  };
  const submit = (event: FormEvent) => { event.preventDefault(); if (step.kind !== "reading" && step.kind !== "importing") void read(); };
  const shown = step.kind === "read" || step.kind === "importing" ? step.read : undefined;

  return (
    <ImportThreadFrame close={shut}>
      <form onSubmit={submit}>
        <label className="field-label" htmlFor="import-thread-link">Chat link from the deployment's Studio<span className="field-required"> (required)</span></label>
        <input id="import-thread-link" className="text-field" type="text" spellCheck={false} autoComplete="off" aria-required={true} value={link}
          onChange={(event) => { if (step.kind === "importing") return; ticket.current++; setLink(event.target.value); setStep({ kind: "idle" }); setProblem(undefined); }}
          data-testid="import-thread-link" />
        <label className="field-label" htmlFor="import-thread-key">The deployment's key, when the link carries none</label>
        <KeyField id="import-thread-key" className="text-field" autoComplete="new-password" value={key}
          onChange={(event) => { if (step.kind === "importing") return; ticket.current++; setKey(event.target.value); setStep({ kind: "idle" }); setProblem(undefined); }}
          data-testid="import-thread-key" />
      </form>
      {step.kind === "reading" && <p className="sheet-text" role="status">Reading the deployment's chat…</p>}
      {shown !== undefined && (
        <p className="sheet-text" data-testid="import-thread-preview">
          {threadName(shown.thread)} · entry {shown.request.entryId} · {plural(shown.request.runs.length, "run")}, {plural(shown.checkpoints, "saved point")}
        </p>
      )}
      {step.kind === "importing" && <p className="sheet-text" role="status">{onServe ? "Opening it in this deployment…" : "Opening it in this project…"}</p>}
      {problem !== undefined && <p className="form-problem" role="alert" data-testid="import-thread-problem">{problem}</p>}
      <div className="sheet-actions">
        {step.kind === "idle" && <button type="button" className="button" data-variant="secondary" onClick={() => void read()} data-testid="import-thread-read">Read chat</button>}
        {step.kind === "read" && <button type="button" className="button" onClick={() => void open(step.read)} data-testid="import-thread-confirm">{onServe ? "Open in this deployment" : "Open in this project"}</button>}
        <button type="button" className="button" data-variant="secondary" onClick={shut} data-testid="import-thread-cancel">Cancel</button>
      </div>
    </ImportThreadFrame>
  );
}


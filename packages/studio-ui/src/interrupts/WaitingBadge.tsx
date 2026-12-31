// The header's one count (UX spec §0.4, §4.11): "N waiting for you", only when N > 0 ("N waiting" to who opened a shared link:
// it waits for the person at the machine). It opens the waiting
// list: one row per pending decision across runs (what waits, which run, how long it has waited); a row opens
// that run with its decision panel. Esc or a click elsewhere closes the list. A row names its step as the decision card
// does (its label, else its id in words), with the name of its chat, and, for the question of a tool step (workflowInterrupt) or of a LangGraph graph (interrupt), quotes it.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioInterrupt, StudioThread } from "@omega/studio-protocol/client";
import { routeHash } from "../router/routes.js";
import { useProject, useWaiting } from "../changes/ProjectProvider.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { onSharedLink } from "../connection/caller-may.js";
import { humanize } from "../graph/node-words.js";
import { Icon } from "../icons/icons.js";
import { decisionTitle, waitingQuestion } from "./decision-words.js";
import { shortId } from "../util/shared-guards.js";
import "./interrupts.css";

const KIND_WORD = { approval: "needs approval", wait: "needs an answer", breakpoint: "is paused here", tool: "wants to run" } as const;

export function WaitingBadge(): ReactElement | null {
  const { decisions: pending } = useWaiting();
  const { project } = useProject();
  const shared = onSharedLink(useOptionalConnection()?.connection.info);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (box.current !== null && !box.current.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape); };
  }, [open]);
  useEffect(() => { if (pending.length === 0) setOpen(false); }, [pending.length]);
  if (pending.length === 0) return null;
  const name = shared ? `${pending.length} waiting in all chats` : `${pending.length} waiting for you in all conversations`;
  return (
    <div className="waiting" ref={box}>
      {/* At a phone's width the words hide (studio.css) and the pill is the icon and the count; its name stays whole. */}
      <button type="button" className="waiting-badge" data-testid="waiting-badge" aria-expanded={open} aria-haspopup="true"
        aria-label={name} title={name}
        onClick={() => setOpen((value) => !value)}>
        <Icon name="wait" size={14} className="waiting-icon" />
        <span className="waiting-text"><span className="waiting-count">{pending.length}</span>{shared ? <span className="waiting-words"> waiting</span> : <span className="waiting-words"> waiting <span className="waiting-more">for you</span></span>}</span>
      </button>
      {open && (
        <div className="waiting-list" role="dialog" aria-label={shared ? "Waiting for an answer" : "Waiting for you"} data-testid="waiting-list">
          <p className="waiting-scope" data-testid="waiting-scope">{shared ? <>{pending.length} waiting in all chats</> : <>{pending.length} waiting for you in all conversations</>}</p>
          <ul>
            {pending.map((item) => (
              <li key={item.id}>
                <a href={decisionLink(item)} data-testid="waiting-row" data-interrupt-id={item.id} onClick={() => setOpen(false)}>
                  <span className="waiting-what">{waitingName(item)} {KIND_WORD[item.kind]}</span>
                  {waitingQuestion(item) !== undefined && <span className="waiting-question" data-testid="waiting-question">“{waitingQuestion(item)}”</span>}
                  <span className="waiting-where">{chatName(project.threads[item.threadId ?? ""]) ?? `run ${shortId(item.runId)}`} · waiting {since(item.createdAt)}</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** A row's step as the decision card names it: its label, else its id in words ("ship" → "Ship"). */
export function waitingName(item: StudioInterrupt): string {
  return decisionTitle(item, item.label ?? humanize(item.nodeId));
}

/** The run's screen with this question's card open: a run can ask several at once. */
export function decisionLink(item: StudioInterrupt): string {
  const selection = { runId: item.runId, xray: 0, tab: "decision" as const, ask: item.id };
  return item.threadId !== null
    ? routeHash({ kind: "thread", threadId: item.threadId, ...selection })
    : routeHash({ kind: "entry", entryId: item.entryId ?? item.workflowId, ...selection });
}


/** The chat's own name; a chat that has none is told apart by its run. */
function chatName(thread: Pick<StudioThread, "id" | "name"> | undefined): string | undefined {
  return thread === undefined || thread.name === thread.id ? undefined : `“${thread.name}”`;
}

function since(at: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
  if (!Number.isFinite(seconds)) return "a while";
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

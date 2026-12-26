// Share a finished run (the turn's ⋯ and its Share button): a small dialog that says what a link shows before it makes one,
// makes it for a chosen number of days, shows the full link once with Copy, and lists the run's active links with Revoke.
// It is loaded when first opened (workspace-actions.tsx), so the page's first load does not carry it. The server decides
// everything: this sheet only asks, and says in words what came back.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioRunShare } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { DEFAULT_EXPIRY_DAYS, fullLink, isLoopbackOrigin, shareProblem } from "./share-words.js";
import { ShareView } from "./ShareView.js";
import "./share.css";

export function ShareSheet({ runId, close }: { readonly runId: string; readonly close: () => void }): ReactElement {
  const { connection, epoch } = useConnection();
  const [state, setState] = useState<"loading" | "ready" | "off" | "failed">("loading");
  const [problem, setProblem] = useState<string>();
  const [links, setLinks] = useState<readonly StudioRunShare[]>([]);
  const [days, setDays] = useState(DEFAULT_EXPIRY_DAYS);
  const [working, setWorking] = useState(false);
  const [created, setCreated] = useState<string>();
  const [copied, setCopied] = useState<"idle" | "copied" | "refused">("idle");
  const [confirming, setConfirming] = useState<string>();
  const [note, setNote] = useState<string>();
  const [refusal, setRefusal] = useState<string>();
  // Making a link is the server's "shares:create": a caller whose role leaves it out finds Create link off, with the reason.
  const refused = refusedReason(connection.info, "shares:create");
  const root = useRef<HTMLDivElement>(null);
  const active = useRef(true);
  const busy = useRef(false);
  // Its title first: the controls come once the run's links are read, and the button that opened it is behind it.
  useModalFocus(root, close, "#share-title");
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { if (copied !== "copied") return; const timer = setTimeout(() => setCopied("idle"), 3_000); return () => clearTimeout(timer); }, [copied]);

  const read = async (): Promise<boolean> => {
    try {
      const page = await connection.call((api) => api.shares.list(runId));
      if (!active.current) return false;
      setLinks(page.items); setState("ready"); return true;
    } catch (error) {
      if (!active.current) return false;
      // A 403 on the list is the role's refusal, not a failure: the dialog is ready with no links, and the reason is said in the
      // refused-note look (under Create link when the list refuses "shares:create", or in place when the server refused it anyway).
      const said = refusedOnAttempt(error, "shares:create", connection.info);
      if (said !== undefined) {
        setLinks([]); setState("ready");
        if (refusedReason(connection.info, "shares:create") === null) setRefusal(said);
        return false;
      }
      const found = shareProblem(error);
      if (found.kind === "off") setState("off"); else { setState("failed"); setProblem(found.words); }
      return false;
    }
  };
  useEffect(() => { void read(); }, [connection, epoch, runId]);

  const create = async () => {
    if (busy.current || refused !== null) return;
    busy.current = true; setWorking(true); setProblem(undefined); setRefusal(undefined); setNote(undefined); setCopied("idle");
    try {
      const answer = await connection.call((api) => api.shares.create(runId, { expiresInDays: days }, { rotate: links.length > 0 }));
      if (!active.current) return;
      const path = answer.share.url;
      if (path === null) throw new Error("no link");
      setCreated(fullLink(window.location.origin, path));
      await read();
    } catch (error) {
      if (!active.current) return;
      const said = refusedOnAttempt(error, "shares:create", connection.info);
      if (said !== undefined) { setRefusal(said); return; }
      const found = shareProblem(error);
      if (found.kind === "off") setState("off"); else setProblem(found.words);
    } finally { busy.current = false; if (active.current) setWorking(false); }
  };
  const revoke = async (_id: string) => {
    if (busy.current || refused !== null) return;
    busy.current = true; setWorking(true); setProblem(undefined); setRefusal(undefined);
    try {
      await connection.call((api) => api.shares.revoke(runId));
      if (!active.current) return;
      setConfirming(undefined); setCreated(undefined); setCopied("idle");
      setNote("Link revoked. It stops working at once.");
      await read();
    } catch (error) {
      if (!active.current) return;
      setConfirming(undefined);
      const said = refusedOnAttempt(error, "shares:create", connection.info);
      if (said !== undefined) { setRefusal(said); return; }
      const found = shareProblem(error);
      if (found.kind === "off") setState("off"); else setProblem(found.words);
    } finally { busy.current = false; if (active.current) setWorking(false); }
  };
  const copy = async () => {
    if (created === undefined) return;
    try { await navigator.clipboard.writeText(created); if (active.current) setCopied("copied"); }
    catch { if (active.current) setCopied("refused"); }
  };

  return (
    <div className="sheet-backdrop" onClick={close}>
      <div className="sheet share-sheet" role="dialog" aria-modal="true" aria-labelledby="share-title" data-testid="share-sheet" ref={root} onClick={(event) => event.stopPropagation()}>
        <ShareView state={state} problem={problem} links={links} days={days} working={working} created={created} copied={copied}
          localOnly={isLoopbackOrigin(window.location.origin)} confirming={confirming} note={note} refused={refused} refusal={refusal}
          onDays={setDays} onCreate={() => void create()} onCopy={() => void copy()} onAskRevoke={setConfirming} onRevoke={(id) => void revoke(id)} onClose={close} />
      </div>
    </div>
  );
}

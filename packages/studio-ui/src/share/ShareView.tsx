// The Share dialog's content as props in, markup out: one concern, so a test can read each state without a browser.

import type { ReactElement } from "react";
import type { StudioRunShare } from "@omega/studio-protocol/client";
import { RefusedNote } from "../connection/RefusedNote.js";
import {
  createdWords, EXPIRY_CHOICES, expiryWords, LOCAL_ONLY_NOTE, REVOKE_WORDS, SHARE_OFF_WORDS, SHARE_WARNING
} from "./share-words.js";

export interface ShareViewProps {
  readonly state: "loading" | "ready" | "off" | "failed";
  /** The words of a failed read, or of the last action that failed. */
  readonly problem: string | undefined;
  readonly links: readonly StudioRunShare[];
  readonly days: number;
  readonly working: boolean;
  /** The link just created, in full (it is shown once: the server keeps only its hash). */
  readonly created: string | undefined;
  readonly copied: "idle" | "copied" | "refused";
  readonly localOnly: boolean;
  /** The id of the link whose Revoke is being confirmed. */
  readonly confirming: string | undefined;
  /** What the last action did, in words (a link revoked). */
  readonly note: string | undefined;
  readonly onDays: (days: number) => void;
  readonly onCreate: () => void;
  readonly onCopy: () => void;
  readonly onAskRevoke: (id: string | undefined) => void;
  readonly onRevoke: (id: string) => void;
  readonly onClose: () => void;
  /** Why this caller's role may not share runs (caller-may.ts "shares:create"): Create link and Revoke are off, with it under them. */
  readonly refused?: string | null | undefined;
  /** A 403 still met on Create link or Revoke, in the role's words: said in the refused-note look, not as a failure. */
  readonly refusal?: string | undefined;
}

export function ShareView(props: ShareViewProps): ReactElement {
  const replacing = props.links.length > 0;
  const refused = props.refused ?? null;
  return (
    <>
      <h2 id="share-title" className="panel-title" tabIndex={-1}>Share this run</h2>
      {props.state === "loading" && <p className="quiet" role="status">Reading this run's links…</p>}
      {props.state === "off" && <p className="share-off" role="status" data-testid="share-off">{SHARE_OFF_WORDS}</p>}
      {props.state === "failed" && <p className="share-problem" role="alert" data-testid="share-problem">{props.problem}</p>}
      {props.state === "ready" && (
        <>
          <p className="share-warning" data-testid="share-warning">{SHARE_WARNING}</p>
          <label className="share-field">
            <span>Link lasts</span>
            <select data-testid="share-expiry" value={props.days} disabled={props.working} onChange={(event) => props.onDays(Number(event.target.value))}>
              {EXPIRY_CHOICES.map((choice) => <option key={choice.days} value={choice.days}>{choice.label}</option>)}
            </select>
          </label>
          {replacing && <p className="quiet" data-testid="share-replace-note">This run already has a link. Creating a new one turns the current link off.</p>}
          {props.problem !== undefined && <p className="share-problem" role="alert" data-testid="share-problem">{props.problem}</p>}
          {props.refusal !== undefined && <p role="alert" data-testid="share-refusal"><RefusedNote reason={props.refusal} /></p>}
          <div className="share-actions">
            <span className="refused-control">
              <button type="button" className="button" data-testid="share-create" disabled={props.working || refused !== null}
                data-refused={refused === null ? undefined : true} title={refused ?? undefined} aria-describedby={refused === null ? undefined : "share-create-why"}
                onClick={() => { if (refused === null) props.onCreate(); }}>
                {props.working ? "Creating…" : replacing ? "Create a new link" : "Create link"}
              </button>
              <RefusedNote reason={refused} id="share-create-why" className="refused-line" />
            </span>
          </div>
          {props.created !== undefined && (
            <section className="share-created" aria-label="The new link" data-testid="share-created">
              <label className="share-field">
                <span>Your link</span>
                <input type="text" readOnly value={props.created} data-testid="share-link" onFocus={(event) => event.currentTarget.select()} />
              </label>
              <div className="share-actions">
                <button type="button" className="button" data-variant="secondary" data-testid="share-copy" onClick={props.onCopy}>Copy link</button>
                {props.copied === "copied" && <span role="status" className="share-copied" data-testid="share-copied">Copied</span>}
                {props.copied === "refused" && <span role="status" className="share-problem" data-testid="share-copy-refused">This browser did not allow copying. Select the link and copy it.</span>}
              </div>
              <p className="quiet">This is the only time the link is shown. {SHARE_WARNING}</p>
              {props.localOnly && <p className="quiet" data-testid="share-local-only">{LOCAL_ONLY_NOTE}</p>}
            </section>
          )}
          {props.note !== undefined && <p role="status" className="share-note" data-testid="share-note">{props.note}</p>}
          <h3 className="share-sub">Active links</h3>
          {props.links.length === 0 ? <p className="quiet" data-testid="share-none">No active links for this run.</p> : (
            <ul className="share-links" data-testid="share-links">
              {props.links.map((link) => (
                <li key={link.id} data-testid="share-link-row">
                  <span>{createdWords(link.createdAt)}. {expiryWords(link.expiresAt)}.</span>
                  {props.confirming === link.id ? (
                    <span className="share-confirm" role="group" aria-label="Confirm revoking this link">
                      <span data-testid="share-revoke-words">{REVOKE_WORDS}</span>
                      <button type="button" className="button" data-variant="danger" data-testid="share-revoke-confirm" disabled={props.working} onClick={() => props.onRevoke(link.id)}>Revoke link</button>
                      <button type="button" className="button" data-variant="secondary" data-testid="share-revoke-cancel" onClick={() => props.onAskRevoke(undefined)}>Keep link</button>
                    </span>
                  ) : (
                    <button type="button" className="text-button" data-testid="share-revoke" disabled={refused !== null} title={refused ?? undefined}
                      onClick={() => { if (refused === null) props.onAskRevoke(link.id); }}>Revoke</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <div className="share-actions share-footer">
        <button type="button" className="button" data-variant="secondary" data-testid="share-close" onClick={props.onClose}>Close</button>
      </div>
    </>
  );
}

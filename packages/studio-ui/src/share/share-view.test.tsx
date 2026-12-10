import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ShareView, type ShareViewProps } from "./ShareView.js";
import { SHARE_OFF_WORDS, SHARE_WARNING } from "./share-words.js";
import { runningTurnActions, turnActionsFor, type TurnAction, type TurnRunRecord } from "../story/turn-actions.js";
import { SHARE_RUNNING_WORDS } from "./share-words.js";

const none = () => undefined;
const base: ShareViewProps = {
  state: "ready", problem: undefined, links: [], days: 30, working: false, created: undefined, copied: "idle", localOnly: false, confirming: undefined, note: undefined,
  onDays: none, onCreate: none, onCopy: none, onAskRevoke: none, onRevoke: none, onClose: none
};
const link = { id: "share_1", runId: "run-1", url: null, expiresAt: "2026-12-22T10:00:00.000Z", createdAt: "2026-11-22T10:00:00.000Z", actor: "local" } as const;
const html = (patch: Partial<ShareViewProps>) => renderToStaticMarkup(<ShareView {...base} {...patch} />);

describe("the Share dialog", () => {
  it("shows the warning before the Create link button, with the expiry choices", () => {
    const shown = html({});
    expect(shown).toContain(SHARE_WARNING.replace("'", "&#x27;"));
    expect(shown.indexOf('data-testid="share-warning"')).toBeLessThan(shown.indexOf('data-testid="share-create"'));
    expect(shown).toContain('data-testid="share-expiry"');
    expect(shown).toContain(">Create link<");
    expect(shown).not.toContain('data-testid="share-created"');
  });

  it("shows the whole link once it is made, with Copy, and the Copied confirmation after a copy", () => {
    const made = html({ created: "https://studio.example.com/studio/v1/shared/abc", links: [link] });
    expect(made).toContain('value="https://studio.example.com/studio/v1/shared/abc"');
    expect(made).toContain('data-testid="share-copy"');
    expect(made).not.toContain('data-testid="share-copied"');
    expect(html({ created: "https://x/y", copied: "copied", links: [link] })).toContain(">Copied<");
    expect(html({ created: "https://x/y", copied: "refused", links: [link] })).toContain("did not allow copying");
  });

  it("says a link opens on this computer only when the page is on a local address", () => {
    expect(html({ created: "http://127.0.0.1:1/x", localOnly: true, links: [link] })).toContain('data-testid="share-local-only"');
    expect(html({ created: "https://a/x", localOnly: false, links: [link] })).not.toContain('data-testid="share-local-only"');
  });

  it("lists the active link with its dates and Revoke, and confirms in words before it revokes", () => {
    const listed = html({ links: [link] });
    expect(listed).toContain('data-testid="share-link-row"');
    expect(listed).toContain("Expires");
    expect(listed).toContain('data-testid="share-revoke"');
    expect(listed).toContain("Creating a new one turns the current link off");
    const confirm = html({ links: [link], confirming: "share_1" });
    expect(confirm).toContain('data-testid="share-revoke-words"');
    expect(confirm).toContain("This link has expired or was revoked");
    expect(confirm).toContain('data-testid="share-revoke-confirm"');
    expect(html({ links: [], note: "Link revoked. It stops working at once." })).toContain("Link revoked");
  });

  it("says sharing is turned off, with no form, when the server has it off", () => {
    const off = html({ state: "off" });
    expect(off).toContain(SHARE_OFF_WORDS);
    expect(off).not.toContain('data-testid="share-create"');
    expect(off).not.toMatch(/route not found/i);
  });
});

describe("Share in a turn's menu", () => {
  const share: TurnAction = {
    id: "share", label: "Share…", group: "turn", whileRunning: true, select: () => undefined,
    availableFor: (record) => record === undefined || ["succeeded", "failed", "cancelled"].includes(record.status),
    blocked: (record) => record !== undefined && ["running", "starting", "queued"].includes(record.status) ? SHARE_RUNNING_WORDS : undefined
  };
  const record = (status: string): TurnRunRecord => ({ runId: "run-1", status, view: undefined });

  it("is offered to a finished turn with no reason", () => {
    for (const status of ["succeeded", "failed", "cancelled"]) expect(turnActionsFor([share], record(status))[0]).not.toHaveProperty("reason");
  });
  it("is offered to a running turn, disabled with the reason", () => {
    const [item] = runningTurnActions([share], "run-1", record("running"));
    expect(item?.reason).toBe("Share opens when the run finishes.");
  });
  it("is absent from a turn that is paused, waiting or interrupted (nothing to share yet)", () => {
    for (const status of ["paused", "waiting", "interrupted"]) expect(turnActionsFor([share], record(status))[0]?.available?.("run-1")).toBe(false);
  });
});

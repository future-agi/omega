// Page objects for browser tests of the society screen: where its parts are and what its DOM says. They read the
// page; nothing here changes it.

import type { Page } from "playwright";

export const SOCIETY_SELECTORS = {
  view: '[data-testid="entry-view"][data-entry-kind="society"]',
  canvas: '[data-testid="society-canvas"]',
  memberTable: '[data-testid="society-member-table"]',
  memberRow: '[data-testid="society-member-row"]',
  needsYou: '[data-testid="society-needs-you"]',
  member: '[data-testid="society-member"]',
  memberId: (id: string) => `[data-testid="society-member-row"][data-member-id="${id}"]`,
  node: '[data-testid="society-node"]',
  scrubber: '[data-testid="society-scrubber"]',
  range: '[data-testid="society-range"]',
  meta: '[data-testid="society-meta"]',
  replay: '[data-testid="society-replay"]',
  panel: '[data-testid="society-panel"]',
  tab: (tab: string) => `[data-testid="society-tabs"] [data-tab="${tab}"]`,
  message: '[data-testid="society-message"]',
  bid: '[data-testid="society-bid"]'
} as const;

/** One row of the member table as a reader sees it. */
export interface SocietyMemberOnPage {
  readonly memberId: string;
  readonly name: string;
  readonly status: string;
  /** Its role, or "Unassigned" when no roster names it. */
  readonly team: string;
}

/** One team box as a reader sees it: "2 members" and "1 ok · 1 running". */
export interface SocietyTeamOnPage {
  readonly team: string;
  readonly size: string;
  readonly statuses: string;
}

/** One sub-society chip as the DOM shows it. */
export interface SocietyNodeOnPage {
  readonly nodeId: string;
  readonly parentId: string;
  readonly status: string;
  readonly verified: string;
  readonly members: string;
}

export interface SocietyOnPage {
  readonly teams: SocietyTeamOnPage[];
  readonly members: SocietyMemberOnPage[];
  readonly nodes: SocietyNodeOnPage[];
}

/** Every team box, member row and node chip, in DOM order. */
export function societyOnPage(page: Page): Promise<SocietyOnPage> {
  return page.evaluate(() => ({
    teams: [...document.querySelectorAll<HTMLElement>('[data-testid="society-rollups"] > *')].map((box) => ({
      team: box.children[0]?.textContent ?? "", size: box.children[1]?.textContent ?? "", statuses: box.children[2]?.textContent ?? ""
    })),
    members: [...document.querySelectorAll<HTMLTableRowElement>('[data-testid="society-member-row"]')].map((row) => ({
      memberId: row.dataset.memberId!, name: row.cells[0]?.textContent ?? "", status: row.cells[1]?.textContent ?? "",
      team: row.cells[2]?.textContent ?? ""
    })),
    nodes: [...document.querySelectorAll<HTMLElement>('[data-testid="society-node"]')].map((chip) => ({
      nodeId: chip.dataset.nodeId!, parentId: chip.dataset.parentId ?? "", status: chip.dataset.status ?? "",
      verified: chip.dataset.verified ?? "", members: chip.dataset.members ?? ""
    }))
  }));
}

/** The scrubber's position and count (0 and 0 before any frame). */
export function societyScrubberOnPage(page: Page): Promise<{ readonly position: number; readonly count: number; readonly meta: string }> {
  return page.evaluate(() => {
    const strip = document.querySelector<HTMLElement>('[data-testid="society-scrubber"]');
    return {
      position: Number(strip?.dataset.position ?? 0), count: Number(strip?.dataset.count ?? 0),
      meta: document.querySelector('[data-testid="society-meta"]')?.textContent ?? ""
    };
  });
}

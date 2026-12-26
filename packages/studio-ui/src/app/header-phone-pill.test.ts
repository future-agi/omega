// At a phone's width (390 px) the header's waiting pill is an icon and the count (its words were cut to "1 waiting", the
// Schedules link was cut and the breadcrumb read "A-…"): the words hide as the brand name does, and the button keeps
// its full name for assistive technology.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8").replace(/\s+/g, " ");
const phone = css.slice(css.indexOf("@media (max-width: 599px) { .brand-name"));
const badge = readFileSync(new URL("../interrupts/WaitingBadge.tsx", import.meta.url), "utf8");

describe("the header's waiting pill at a phone's width", () => {
  it("HEADER-390-PILL-ICON shows an icon and the count, hiding the pill's words, and keeps the full name", () => {
    expect(badge).toMatch(/className="waiting-icon"/);
    expect(badge).toMatch(/className="waiting-count"/);
    expect(badge).toMatch(/className="waiting-words"/);
    // Who opened a shared link reads it without "for you".
    expect(badge).toMatch(/aria-label=\{(?:shared \? `\$\{pending\.length\} waiting[^`]*` : )?`\$\{pending\.length\} waiting for you(?: in all conversations)?`\}/);
    expect(phone).toMatch(/\.waiting-badge \.waiting-words \{[^}]*display: none;[^}]*\}/);
  });

  it("HEADER-390-WHOLE-CONTROLS keeps each control of the header's side whole and leaves the cut to the breadcrumb", () => {
    // Measured at 390 px on a run's page: Schedules showed 65 of 84 px, the pill 23 of 30 px (its icon squeezed out), and
    // the invisible Deploy (shown in a run's workspace only on hover or focus) took 53 px.
    expect(phone).toMatch(/\.header-side > \*, \.header-side \.waiting-badge \{[^}]*flex: none;[^}]*\}/);
    expect(phone).toMatch(/\.header\[data-workspace="true"\] \.header-deploy \{[^}]*display: none;[^}]*\}/);
    expect(phone).toMatch(/\.crumbs \{[^}]*flex: 1 1 0;[^}]*\}/);
  });
});

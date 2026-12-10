// RED for studio-e2e-03 / studio-e2e-05: the shared extra control was project Deploy (560ba9e324).
// These static-render/CSS-contract tests cover the shared header in each failing width/state, not browser counts.
// The unchanged e2e density() helper remains the authority for full-page geometry and budgets.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DeployAction } from "./DeployAction.js";
import { Header, type HeaderProps } from "./Header.js";

vi.mock("../connection/embed.js", () => ({ isEmbedded: () => false }));
vi.mock("../interrupts/WaitingBadge.js", () => ({
  WaitingBadge: () => <button type="button" data-testid="waiting-badge">1 waiting for you</button>
}));

const css = readFileSync(new URL("../theme/studio.css", import.meta.url), "utf8");
// In a workspace Deploy and Schedules leave the header's row (Home holds them); none rests see-through waiting for a hover.
const quietRule = '.header[data-workspace="true"] .header-deploy, .header[data-workspace="true"] .header-schedules { display: none; }';
const states = [
  { name: "p14 run-record at 1024", width: 1024, agent: "Router", waiting: 0 },
  { name: "s2-polish compare at 390", width: 390, agent: "Router", waiting: 0 },
  { name: "s2-polish step-view at 1024", width: 1024, agent: "Support tools", waiting: 0 },
  { name: "u3-trace try-answered-setting at 1440", width: 1440, agent: "Support tools", waiting: 1 },
  { name: "s2-polish-narrow record at 1024", width: 1024, agent: "Router", waiting: 0 }
] as const;

function header(width: number, props: Partial<HeaderProps> = {}): string {
  return renderToStaticMarkup(<div style={{ width }}>
    <Header project="density-fixture" entry={{ id: "agent", label: "Router" }} thread="An answered turn"
      waiting={0} live theme="system" onTheme={() => undefined} status={<DeployAction />} {...props} />
  </div>);
}
function deploy(html: string): string {
  const button = html.match(/<button\b[^>]*>Deploy<\/button>/)?.[0];
  expect(button, "Deploy is still a real, named button").toBeDefined();
  return button!;
}

describe("workspace density: secondary project Deploy", () => {
  it.each(states)("$name takes project Deploy out of the header's row (Home holds it)", ({ width, agent, waiting }) => {
    const html = header(width, { entry: { id: "agent", label: agent }, waiting });
    expect(html).toContain(`style="width:${width}px"`);
    expect(html).toMatch(/<header\b[^>]*data-workspace="true"/);
    // Still mounted (the caller chip's popover opens it on a phone): a real, named button the stylesheet keeps out of the row.
    expect(deploy(html)).toMatch(/class="[^"]*\bheader-deploy\b/);
    expect(deploy(html)).toContain('data-variant="secondary"');
    expect(css).toContain(quietRule);
    // Never a see-through control: no opacity 0 for Deploy, on hover or not.
    expect(css).not.toMatch(/\.header-deploy[^{}]*\{[^}]*opacity:\s*0/);
    // Theme and the pending decision remain directly available; they do not pay for Deploy.
    expect(html).toContain('data-testid="theme-toggle"');
    expect(html.includes('data-testid="waiting-badge"')).toBe(waiting > 0);
  });

  it("gives the workspace Deploy trigger no focus-affecting attributes", () => {
    for (const { name, width, agent, waiting } of states) {
      const button = deploy(header(width, { entry: { id: "agent", label: agent }, waiting }));
      expect(button, name).not.toMatch(/\s(?:hidden|inert|disabled|aria-hidden|tabindex)(?:=|\s|>)/);
    }
  });

  it("does not reveal Deploy on whole-header workspace hover", () => {
    expect(css).not.toContain('.header[data-workspace="true"]:hover .header-deploy');
  });

  it.each([390, 1024, 1440])("keeps Deploy directly visible on Home at %i", (width) => {
    const html = header(width, { entry: undefined, thread: undefined });
    expect(deploy(html)).toMatch(/class="[^"]*\bheader-deploy\b/);
    expect(html).toMatch(/<header\b[^>]*data-workspace="false"/);
    expect(css).toContain(quietRule);
    expect(css).not.toMatch(/(?:^|\n)\.header-deploy\s*\{[^}]*opacity:\s*0/);
  });

  it("keeps the offline workspace's theme in the header without a Deploy trigger, in view at every width without a hover", () => {
    const html = header(1024, { live: false, status: undefined });
    expect(html).not.toContain(">Deploy</button>");
    expect(html).toContain('data-testid="theme-toggle"');
    // The theme choice does not rest inside a workspace from 600 px (56278333 took away the 907a8cd7 rule): no rule
    // anywhere in the stylesheet, workspace or not, sets it see-through.
    expect(css).not.toMatch(/theme-toggle[^{}]*\{[^}]*opacity:\s*0\s*(;|\})/);
  });
});

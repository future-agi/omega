// An empty folder never dead-ends (release walk omega-studio#3 step 3): on the empty folder's Home, "Start from a sample"
// offers the button that creates the sample here, or, in a Studio installed without its samples, the card is one plain
// next step under an action heading, "Make a first agent": where to run the command (another terminal, leaving omega dev
// running; a new Command Prompt window on Windows), the command omega dev gave for how it was started on its own line
// with Copy command, then when Studio shows the agent, in the words the Add Studio to my code card uses. The command is
// omega dev's (start-sample.ts puts it between the reason's only two backticks); the card shows it as it is and never
// makes one up. A folder holding files omega init would replace gets no command from omega dev but a pointer to Add
// Studio to my code, which is on the same page, and the files it found. Markup only, as home-render.test.tsx: this
// package's unit tests run in Node, no DOM.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioSampleList } from "@omega/studio-protocol/client";
import { ADD_STUDIO_TITLE, EmptyProject } from "./EmptyProject.js";
import {
  COPY_COMMAND, FIRST_AGENT_TITLE, reasonCommand, reasonIsStep, SAMPLE_TITLE, StartSampleCard, StartSampleNotice, type StartSampleCardProps
} from "./StartSampleCard.js";

const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html: string) => decode(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
/** The opening tag of the element with this test id. */
const tag = (html: string, testId: string) => new RegExp(`<[a-z0-9]+\\b[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0];
const attribute = (opening: string | undefined, name: string) => {
  const found = new RegExp(`\\s${name}="([^"]*)"`).exec(opening ?? "");
  return found?.[1] === undefined ? undefined : decode(found[1]);
};
/** What the element with this test id says (its first text, up to the next tag). */
const said = (html: string, testId: string) => {
  const found = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html);
  return found?.[1] === undefined ? undefined : decode(found[1]);
};
/** The card's heading: the text of its h2, which names the region (aria-labelledby="start-sample"). */
const heading = (html: string) => /<h2 id="start-sample"[^>]*>([^<]*)<\/h2>/.exec(html)?.[1];
/** The markup of the section labelled by this heading id, whole. */
const section = (html: string, id: string) => {
  const at = html.indexOf(`aria-labelledby="${id}"`);
  if (at < 0) return "";
  const end = html.indexOf("</section>", at);
  return html.slice(html.lastIndexOf("<section", at), end < 0 ? undefined : end + "</section>".length);
};

/** What omega dev answers in a Studio installed without its samples (start-sample.ts), for a given command. */
const NO_SAMPLES = "This Studio was installed without its samples.";
const ANOTHER_TERMINAL = "Run this in another terminal and leave omega dev running:";
const COMMAND_PROMPT = "Run this in a new Command Prompt window and leave omega dev running:";
const SHOWS_WHEN = "Studio reloads on its own once the install finishes. While it installs, Studio may say a package is missing; " +
  "that clears when the install is done. If the agent still does not load after that, restart omega dev.";
const nextStep = (command: string, where = ANOTHER_TERMINAL) => `${where} \`${command}\` ${SHOWS_WHEN}`;
/** What omega dev answers there for a folder holding files omega init would replace: no command, the card to use instead. */
const ALREADY_HAS = "Add your agent to omega.studio.json as shown under Add Studio to my code. " +
  "This folder already has README.md and .gitignore, which omega init would replace.";
/** And for a folder that has an omega.studio.json. */
const HAS_MANIFEST = "Add your agent to the omega.studio.json in this folder, as shown under Add Studio to my code.";
/** The commands omega dev gives: an installed CLI, a repository checkout, a folder whose name needs quoting, Windows. */
const INSTALLED = "cd /home/alice/scratch && omega init . && npm install";
const CHECKOUT = "cd /home/alice/scratch && node /home/alice/src/omega/packages/cli/dist/index.js init . && pnpm install";
const QUOTED = "cd '/home/alice/my agents' && omega init . && npm install";
const WINDOWS = "cd /d D:\\work\\scratch && omega init . && npm install";

const withSamples: StudioSampleList = {
  canCreate: true, reason: null,
  samples: [{
    id: "support-desk", name: "Support desk", purpose: "Four agents on fictional Acme data.", folder: "studio-samples/support-desk",
    agents: [{ label: "Support", kind: "Workflow" }, { label: "Research team", kind: "Team" }, { label: "Order router", kind: "Workflow" },
      { label: "Draft and review", kind: "Workflow" }]
  }]
};
const without = (reason: string | null): StudioSampleList => ({ samples: [], canCreate: false, reason });
const card = (props: Partial<StartSampleCardProps> = {}) => renderToStaticMarkup(
  <StartSampleCard list={withSamples} project="scratch" phase="idle" live onAsk={() => undefined} onCreate={() => undefined} onCancel={() => undefined} {...props} />
);
const home = (props: Partial<StartSampleCardProps> = {}) => renderToStaticMarkup(<EmptyProject project="scratch" start={
  <StartSampleCard list={withSamples} project="scratch" phase="idle" live onAsk={() => undefined} onCreate={() => undefined} onCancel={() => undefined} {...props} />
} />);

describe("an empty folder never dead-ends", () => {
  it("with samples, the empty folder's card offers a button that creates the sample", () => {
    // First on the empty folder's Home, before Add Studio to my code, under its own heading.
    const page = home();
    expect(page.indexOf('data-testid="start-sample"')).toBeGreaterThan(-1);
    expect(page.indexOf('data-testid="start-sample"')).toBeLessThan(page.indexOf('id="start-add"'));
    expect(heading(page)).toBe("Start from a sample");
    expect(text(page)).not.toContain(FIRST_AGENT_TITLE);
    // At rest: the sample, its agents, and the one button that starts creating it (enabled, never greyed).
    const idle = card();
    expect(said(idle, "start-sample-use")).toBe("Use this sample");
    expect(tag(idle, "start-sample-use")).toMatch(/^<button type="button"/);
    expect(tag(idle, "start-sample-use")).not.toContain("disabled");
    expect(idle).not.toContain('data-testid="start-sample-command"');
    // Asked: Create, the one filled button, writes the sample here once pressed; Cancel writes nothing.
    const asking = card({ phase: "asking" });
    expect(text(asking)).toContain("Create ./studio-samples/support-desk here?");
    expect(said(asking, "start-sample-create")).toBe("Create");
    expect(attribute(tag(asking, "start-sample-create"), "data-variant")).toBe("primary");
    expect(asking.match(/data-variant="primary"/g)).toHaveLength(1);
    expect(asking).toContain('data-testid="start-sample-cancel"');
    // Created: it says what was written, and the agents show once omega dev has loaded them.
    const created = card({ phase: "created", created: { sample: "support-desk", folder: "studio-samples/support-desk", manifest: "omega.studio.json", entries: ["support"] } });
    expect(text(created)).toContain("Created ./studio-samples/support-desk and omega.studio.json . Its agents show here as soon as omega dev has loaded them.");
    expect(heading(created)).toBe(SAMPLE_TITLE);
  });

  it("without samples, the card gives the exact command to make a first agent here with a Copy button, and never only says samples are missing", () => {
    for (const command of [INSTALLED, CHECKOUT, QUOTED]) {
      const html = card({ list: without(nextStep(command)) });
      // The card keeps its place and test id, and its message is the way forward, said once, in full: where to run the
      // one command that makes the agent and installs what it imports, the command, Copy command, and when it shows.
      expect(html).toContain('data-testid="start-sample"');
      expect(html).toContain('data-state="empty"');
      expect(text(html)).toBe(`${FIRST_AGENT_TITLE} ${ANOTHER_TERMINAL} ${command} ${COPY_COMMAND} ${SHOWS_WHEN}`);
      expect(text(html)).not.toContain(NO_SAMPLES);
      // The way forward is the card's message, not a quiet aside.
      expect(html).not.toContain('class="quiet"');
      // The command on its own line, whole, as the manifest is shown (a .snippet), and the one button: Copy command,
      // which copies exactly that command.
      expect(said(html, "start-sample-command")).toBe(command);
      expect(tag(html, "start-sample-command")).toMatch(/^<pre class="snippet start-sample-command"/);
      expect(html.match(/<button\b/g)).toHaveLength(1);
      const copy = tag(html, "start-sample-copy");
      expect(copy).toMatch(/^<button type="button"/);
      expect(attribute(copy, "title")).toBe(`Copy ${command}`);
      expect(COPY_COMMAND).toBe("Copy command");
      // Copy command sits right under the command, before the words on when the agent shows.
      expect(html.indexOf('data-testid="start-sample-command"')).toBeLessThan(html.indexOf('data-testid="start-sample-copy"'));
      expect(html.indexOf('data-testid="start-sample-copy"')).toBeLessThan(html.indexOf('data-testid="start-sample-shows"'));
      // No sample is offered: there is none to create.
      expect(html).not.toContain('data-testid="start-sample-use"');
      expect(html).not.toContain('data-testid="start-sample-create"');
    }
    // On the empty folder's Home it still comes first, and its Copy command is not the manifest's Copy.
    const page = home({ list: without(nextStep(INSTALLED)) });
    expect(page.indexOf('data-testid="start-sample-copy"')).toBeLessThan(page.indexOf('id="start-add"'));
    expect(page.match(/data-testid="start-sample-copy"/g)).toHaveLength(1);
    expect(page).toContain('data-testid="copy-manifest"');
    // While omega dev is stopped the page acts on nothing: the command stays, as words to select, with no button.
    const away = card({ list: without(nextStep(INSTALLED)), live: false });
    expect(said(away, "start-sample-command")).toBe(INSTALLED);
    expect(text(away)).toBe(`${FIRST_AGENT_TITLE} ${ANOTHER_TERMINAL} ${INSTALLED} ${SHOWS_WHEN}`);
    expect(away).not.toMatch(/<(button|input|a)\b/);
    // The notice on its own (as StartFromSample would show it) says the same.
    const notice = renderToStaticMarkup(<StartSampleNotice state="empty" reason={nextStep(CHECKOUT)} live />);
    expect(heading(notice)).toBe(FIRST_AGENT_TITLE);
    expect(said(notice, "start-sample-command")).toBe(CHECKOUT);
    expect(attribute(tag(notice, "start-sample-copy"), "title")).toBe(`Copy ${CHECKOUT}`);
    // A folder that already has a project gets no command (omega init would refuse its files) but the way forward on
    // this page: the card it names, Add Studio to my code, is right below with its own Copy.
    const project = home({ list: without(ALREADY_HAS) });
    expect(said(project, "start-sample-reason")).toBe(ALREADY_HAS);
    expect(project).not.toContain('data-testid="start-sample-command"');
    expect(project).not.toContain('data-testid="start-sample-copy"');
    expect(/id="start-add"[^>]*>([^<]*)</.exec(project)?.[1]).toBe(ADD_STUDIO_TITLE);
    expect(project.indexOf('data-testid="start-sample-reason"')).toBeLessThan(project.indexOf('id="start-add"'));
    expect(project).toContain('data-testid="copy-manifest"');
  });

  it("the command matches how this Studio was started", () => {
    // The card shows omega dev's command byte for byte, whichever way omega dev was started.
    expect(said(card({ list: without(nextStep(INSTALLED)) }), "start-sample-command")).toBe(INSTALLED);
    expect(said(card({ list: without(nextStep(CHECKOUT)) }), "start-sample-command")).toBe(CHECKOUT);
    expect(said(card({ list: without(nextStep(WINDOWS, COMMAND_PROMPT)) }), "start-sample-command")).toBe(WINDOWS);
    expect(reasonCommand(nextStep(INSTALLED))).toEqual({ before: `${ANOTHER_TERMINAL} `, command: INSTALLED, after: ` ${SHOWS_WHEN}` });
    expect(reasonCommand(nextStep(QUOTED))?.command).toBe(QUOTED);
    // It never makes one up: a reason naming no command (omega dev did not start this Studio, or the folder already has a
    // project) is shown as it is, with no command and no Copy command; nor is a reason with more than one pair of
    // backticks, or an empty pair, read as one.
    for (const reason of [NO_SAMPLES, ALREADY_HAS, HAS_MANIFEST, "Run `a` or `b`.", "Run `` here.", "One ` alone."]) {
      expect(reasonCommand(reason)).toBeUndefined();
      const html = card({ list: without(reason) });
      expect(said(html, "start-sample-reason")).toBe(reason);
      expect(html).not.toContain('data-testid="start-sample-command"');
      expect(html).not.toContain("<button");
    }
    expect(reasonCommand(null)).toBeUndefined();
    expect(reasonCommand(undefined)).toBeUndefined();
    expect(text(card({ list: without(null) }))).not.toContain("omega init");
  });

  it("without samples the card's heading is an action and its first words are the step", () => {
    // A reason that is a next step (a command, or the Add Studio to my code card) gets the action heading; the heading
    // keeps id="start-sample", so the region is announced as "Make a first agent", not a sample the card cannot give.
    for (const reason of [nextStep(INSTALLED), nextStep(WINDOWS, COMMAND_PROMPT), ALREADY_HAS, HAS_MANIFEST]) {
      expect(reasonIsStep(reason)).toBe(true);
      const html = card({ list: without(reason) });
      expect(heading(html)).toBe("Make a first agent");
      expect(html).toContain('<section class="start-card start-sample" aria-labelledby="start-sample" data-testid="start-sample"');
      expect(html.match(/<h2\b/g)).toHaveLength(1);
      // The first words after the heading are what to do, and they are not quiet.
      const first = said(html, "start-sample-reason") ?? "";
      expect(first).toMatch(/^(Run this|Add your agent to)\b/);
      expect(text(html).startsWith(`${FIRST_AGENT_TITLE} ${first}`)).toBe(true);
      expect(attribute(tag(html, "start-sample-reason"), "class")).toBeUndefined();
      expect(text(html)).not.toContain(SAMPLE_TITLE);
      expect(text(html)).not.toContain(NO_SAMPLES);
    }
    // The step before the command is one short line, ending at the command.
    expect(said(card({ list: without(nextStep(INSTALLED)) }), "start-sample-reason")).toBe(ANOTHER_TERMINAL);
    // Anything else keeps the card's own heading and a quiet line: the bare missing-samples sentence (a Studio omega did
    // not start), no reason, an empty one, and every notice while the catalog is read or failed.
    for (const reason of [NO_SAMPLES, null, "", "Run `` here."]) {
      expect(reasonIsStep(reason)).toBe(false);
      const html = card({ list: without(reason) });
      expect(heading(html)).toBe(SAMPLE_TITLE);
      expect(attribute(tag(html, "start-sample-reason"), "class")).toBe("quiet");
    }
    expect(heading(renderToStaticMarkup(<StartSampleNotice state="loading" />))).toBe(SAMPLE_TITLE);
    expect(heading(renderToStaticMarkup(<StartSampleNotice state="failed" reason={nextStep(INSTALLED)} live />))).toBe(SAMPLE_TITLE);
    // With samples the card is unchanged, whatever the reason says.
    expect(heading(card({ list: { ...withSamples, canCreate: false, reason: ALREADY_HAS } }))).toBe(SAMPLE_TITLE);
    expect([SAMPLE_TITLE, FIRST_AGENT_TITLE]).toEqual(["Start from a sample", "Make a first agent"]);
  });

  it("the command is to be run in another terminal (Command Prompt on Windows) and the pickup words match Add Studio to my code", () => {
    // Not the terminal running omega dev (it reads keys, not commands): another one, or on Windows, where the command is
    // Command Prompt's, a new Command Prompt window. The card shows omega dev's words as they are.
    const posix = card({ list: without(nextStep(INSTALLED)) });
    expect(said(posix, "start-sample-reason")).toBe("Run this in another terminal and leave omega dev running:");
    const windows = card({ list: without(nextStep(WINDOWS, COMMAND_PROMPT)) });
    expect(said(windows, "start-sample-reason")).toBe("Run this in a new Command Prompt window and leave omega dev running:");
    expect(text(windows)).not.toContain("another terminal");
    // Side by side on the empty folder's Home, both cards give one rule for when Studio shows what was added: it reloads
    // on its own once the step is done, and restarting omega dev covers the rest. No "only when you restart" beside
    // "ready once the install finishes".
    const page = home({ list: without(nextStep(INSTALLED)) });
    const first = text(section(page, "start-sample"));
    const add = text(section(page, "start-add"));
    expect(first).toContain("Studio reloads on its own once the install finishes. While it installs, Studio may say a package is missing; that clears when the install is done. If the agent still does not load after that, restart omega dev.");
    expect(add).toContain("Studio reloads on its own once it is saved. If your agents do not show, restart omega dev .");
    for (const words of [first, add]) {
      expect(words).toContain("Studio reloads on its own once ");
      expect(words).toMatch(/restart omega dev ?\./);
      expect(words).not.toMatch(/when you restart|as soon as|keep this Studio open/);
    }
    expect(said(page, "start-sample-shows")).toBe(SHOWS_WHEN);
  });

  it("a folder holding files omega init would replace gets no command and plain words saying so", () => {
    const page = home({ list: without(ALREADY_HAS) });
    const html = section(page, "start-sample");
    // The action heading, then the step and what was found, in one plain line, with no command and no button.
    expect(heading(html)).toBe(FIRST_AGENT_TITLE);
    expect(text(html)).toBe(`${FIRST_AGENT_TITLE} ${ALREADY_HAS}`);
    expect(said(html, "start-sample-reason")).toContain("This folder already has README.md and .gitignore, which omega init would replace.");
    expect(html).not.toContain('data-testid="start-sample-command"');
    expect(html).not.toContain('data-testid="start-sample-copy"');
    expect(html).not.toMatch(/<(button|pre|code)\b/);
    // The card it names is on the same page, by that name, with the manifest and its Copy.
    expect(said(html, "start-sample-reason")).toContain(`as shown under ${ADD_STUDIO_TITLE}.`);
    expect(ADD_STUDIO_TITLE).toBe("Add Studio to my code");
    expect(page).toContain(`<h2 id="start-add" class="start-card-title">${ADD_STUDIO_TITLE}</h2>`);
    expect(page).toContain('data-testid="copy-manifest"');
    // A folder with an omega.studio.json is told to add the agent to it, under the same heading.
    const manifest = card({ list: without(HAS_MANIFEST) });
    expect(text(manifest)).toBe(`${FIRST_AGENT_TITLE} ${HAS_MANIFEST}`);
    expect(manifest).not.toContain("<button");
  });
});

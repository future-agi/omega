// A fork or replay shown in a conversation is named where the page says where you are: in the conversation's crumb
// (by the one name its branch goes by, fork/fork-name.ts branchName) and in the tab's title; never by its id or a key.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Header, type HeaderProps } from "./Header.js";
import { pageTitle, runCrumb } from "./page-title.js";

const header = (props: Partial<HeaderProps> = {}) => renderToStaticMarkup(
  <Header project="support-desk" entry={{ id: "support", label: "Support" }} thread="Where is parcel B-77?" waiting={0} live theme="system"
    onTheme={() => undefined} {...props} />
);

describe("the open run's name", () => {
  it("names the shown branch in the conversation crumb and the tab title, never by its id", () => {
    const name = "Branch 2 · Fork: title changed at Draft";
    const escaped = name.replace(/'/g, "&#x27;");
    const html = header({ run: name });
    // The conversation's crumb stays the one current crumb, and carries the branch's name in its words and its hover.
    const crumb = /<span class="crumb-thread"[^>]*>(.*?)<\/span><\/nav>/.exec(html);
    expect(crumb !== null, "conversation crumb present and last").toBe(true);
    expect((crumb?.[0] ?? "").includes('aria-current="page"'), "conversation crumb is current").toBe(true);
    expect((crumb?.[0] ?? "").includes(`title="Where is parcel B-77? · ${escaped}"`), "crumb hover holds conversation and branch").toBe(true);
    expect((crumb?.[1] ?? "").includes(escaped), "crumb words hold the branch name").toBe(true);
    // A conversation with no branch shown keeps its crumb as it was.
    expect(header().includes(escaped), "no branch name without a branch").toBe(false);

    const places = new Map([
      ["run-fork-7f3a", { turn: 1, branches: 2, name }],
      ["run-solo-9c1d", { turn: 2, branches: 1, name: "Original" }]
    ]);
    expect(runCrumb(places, "run-fork-7f3a") === name, "a branched run is named").toBe(true);
    expect(runCrumb(places, "run-solo-9c1d") === undefined, "a run with no branches adds no name").toBe(true);
    expect(runCrumb(places, undefined) === undefined, "no run, no name").toBe(true);
    const title = pageTitle({ run: name, thread: "Where is parcel B-77?", entry: "Support", project: "support-desk" });
    expect(title === `${name} — Where is parcel B-77? — Support — support-desk — Studio`, "title leads with the branch, ends with the product").toBe(true);
    expect(pageTitle({ run: undefined, thread: undefined, entry: undefined, project: undefined }) === "Studio", "bare title is the product").toBe(true);
    expect(/run-|key|token/i.test(title), "title carries no id or key").toBe(false);
  });

  it("says first in the tab that something waits for a person, and nothing when nothing does", () => {
    const at = { run: undefined, thread: undefined, entry: "Support", project: "support-desk" };
    expect(pageTitle({ ...at, waiting: 2 })).toBe("2 waiting — Support — support-desk — Studio");
    expect(pageTitle({ ...at, waiting: 0 })).toBe("Support — support-desk — Studio");
  });
});

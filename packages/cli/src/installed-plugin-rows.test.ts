import { describe, expect, it } from "vitest";
import { formatInstalledPluginRows, type InstalledPluginRow } from "./installed-plugin-rows.js";

const row: InstalledPluginRow = {
  id: "acme.notes",
  version: "1.0.0",
  name: "Acme Notes",
  root: "/plugins/acme",
  enabled: true,
  availability: { status: "available" },
  servers: ["acme.notes.notes"],
  commands: ["/plugin:acme.notes:note"],
  unsupportedContributions: ["hooks"],
};
const TITLE = "\u001b]0;owned\u0007";
const CLEAR = "\u001b[2J";

describe("the rows of /plugins", () => {
  it("print what a plugin says about itself without its terminal commands and line breaks", () => {
    const lines = formatInstalledPluginRows([
      {
        ...row,
        version: `1.0.0${CLEAR}`,
        name: `Acme${TITLE} Notes\r\nno plugins installed`,
        servers: [`acme.notes.${CLEAR}notes`],
        commands: [`/plugin:acme.notes:${TITLE}note`],
        unsupportedContributions: [`ho${CLEAR}oks\n`],
        availability: { status: "unreadable", detail: `gone${CLEAR}` },
      },
    ]);
    expect(lines.join("\n")).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u);
    expect(lines).toHaveLength(5);
    expect(lines[1]).toMatch(
      /^ {2}Acme.* Notes no plugins installed · servers: acme\.notes\.notes$/u,
    );
  });

  it("keep the plugins that can be read when a part of the list is damaged", () => {
    const lines = formatInstalledPluginRows([row], {
      reason: "1 of 2 entries are invalid",
      file: "/home/x/plugins.json",
    });
    expect(lines[0]).toBe(
      "the plugin list is damaged: 1 of 2 entries are invalid. A plugin that is missing here will not start next time. File: /home/x/plugins.json",
    );
    expect(lines[1]).toBe("acme.notes@1.0.0 · available");
  });
});

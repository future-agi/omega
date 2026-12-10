// The Story / Map toggle below 1280 px (STUDIO-10X §6.3 widths; calm rule 14 counts a segmented toggle as one control):
// at every width below 1280 px a radio group whose checked choice is its one Tab stop, never buttons, there while the
// story or the map shows (the map needs no way back of its own).
import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ViewToggle } from "./ViewToggle.js";

const render = (mapOpen: boolean, segmented: boolean) => renderToStaticMarkup(
  <ViewToggle mapOpen={mapOpen} setMapOpen={() => undefined} segmented={segmented} mapButton={createRef<HTMLElement>()} />
);

describe("the Story / Map toggle", () => {
  it("from 1024 px and on a phone is one radio group: two choices, the checked one the only Tab stop, no buttons", () => {
    for (const segmented of [true, false]) {
      for (const mapOpen of [false, true]) {
        const html = render(mapOpen, segmented);
        expect(html).toContain('role="radiogroup"');
        expect(html).not.toContain("<button");
        expect(html.match(/role="radio"/g)).toHaveLength(2);
        expect(html.match(/tabindex="0"/g)).toHaveLength(1);
        expect(html).toMatch(new RegExp(`aria-checked="true" tabindex="0" data-testid="${mapOpen ? "map-open" : "view-story"}"`));
      }
    }
  });
});

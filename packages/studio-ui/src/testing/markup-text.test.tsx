// The text that a test compares: what stands outside the tags, and nothing of a tag.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { markupText } from "./markup-text.js";

describe("the text of rendered markup", () => {
  it("is what stands outside the tags, over nested and empty ones", () => {
    expect(markupText("plain")).toBe("plain");
    expect(markupText("")).toBe("");
    const count = 2;
    const markup = renderToStaticMarkup(
      <p title="a > b">
        Item {count} of 3<br />
        <b>
          now
          <i />
        </b>
      </p>,
    );
    expect(markupText(markup)).toBe("Item 2 of 3now");
  });

  it("keeps a tag that is written as text as the entities it is", () => {
    const markup = renderToStaticMarkup(<p>{"<script>x</script>"}</p>);
    expect(markupText(markup)).toBe("&lt;script&gt;x&lt;/script&gt;");
  });
});

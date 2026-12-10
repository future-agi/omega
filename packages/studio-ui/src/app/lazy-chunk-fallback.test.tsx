// @vitest-environment jsdom
import { act, memo } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { lazyChunk } from "./lazy-chunk.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Fallback = ({ label }: { readonly label: string }) => <p role="status">{label} could not load. Reload the page to try again.</p>;

it.each([Fallback, memo(Fallback)])("shows its fallback when the chunk does not load, given one, as the graph map does", async (fallback) => {
  const Map = lazyChunk(() => Promise.reject(new Error("chunk failed")), fallback);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Map label="The map" />); });
    expect(host.innerHTML).toBe('<p role="status">The map could not load. Reload the page to try again.</p>');
  } finally {
    act(() => root.unmount());
  }
});

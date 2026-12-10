/**
 * @module harness-os-deck
 *
 * Top-level barrel for the DECK deliverable plugin (see `./harness-os/deliverables/deck/index.ts`). Re-exported
 * from the package root AND available as the `@omega/core/harness-os-deck` subpath. The framework lane imports
 * `deckGenerator` from here to register the deck engine under `kind:"deck"`; the frontend imports `DeckSpec`
 * + `renderDeckHtml` from here for the `DeckRenderer` viewer.
 */
export * from "./harness-os/deliverables/deck/index.js";

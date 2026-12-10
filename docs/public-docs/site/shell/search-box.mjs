/**
 * @module shell/search-box
 *
 * The search pill in the header's first row (the `search` slot). Part of the search
 * feature (search/index.mjs). It is a button, not a
 * text box: search happens in a dialog that loads on demand. assets/js/40-search.js
 * opens the dialog from any `[data-omega-search]` element, Cmd/Ctrl-K and `/`, and shows
 * the platform's shortcut in the pill's <kbd>; assets/css/85-search.css styles it (below
 * 861 px only the magnifier shows). Replace this part to change the search UI.
 */

const MAGNIFIER =
  '<svg class="i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>';

export const part = {
  slot: "search",
  order: 10,
  render() {
    return (
      `<button class="search-pill" type="button" data-omega-search aria-label="Search the docs" aria-keyshortcuts="Control+K Meta+K /">` +
      `${MAGNIFIER}<span>Search the docs</span><kbd>Ctrl K</kbd></button>`
    );
  }
};

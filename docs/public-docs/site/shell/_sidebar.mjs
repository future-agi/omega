/**
 * @module shell/_sidebar
 *
 * The sidebar: NAV's resolved groups (pages.mjs), scoped to the current tab when NAV has
 * tabs (shell/_nav.mjs), with nested groups as collapsible `<details>` that open on the
 * pages inside them, and the current page marked.
 *
 * Below 860 px the sidebar is a drawer (assets/css/90-responsive.css, assets/js/20-menu.js).
 * Its head (a close button) and the tab list are drawn here too, and shown only there, so
 * the drawer can switch tabs while the header's tab row is hidden.
 *
 * assets/js/25-sidebar.js remembers which nested groups a reader opened or closed, and
 * scrolls the current page into view.
 */

import { escapeHtml } from "../lib/html.mjs";
import { tabLinks } from "./_header.mjs";
import { icon } from "./_icons.mjs";

/** True when the current page sits somewhere under these sidebar items. */
function containsPage(items, slug) {
  return items.some((item) => (item.items ? containsPage(item.items, slug) : item.page.slug === slug));
}

/**
 * The link's `#fragment` on the page `currentSlug`. A NAV item with `childAnchor` (`{ page: "reference/cli",
 * childAnchor: "omega-" }`) links, from a page directly under it (`reference/cli/eval`), the heading
 * `<childAnchor><name>` (`#omega-eval`) where its page has that heading; on any other page it links the top.
 */
function fragmentFor(item, currentSlug) {
  const prefix = `${item.page.slug}/`;
  if (!item.childAnchor || !currentSlug.startsWith(prefix)) return "";
  const name = currentSlug.slice(prefix.length);
  if (name.includes("/")) return "";
  const id = `${item.childAnchor}${name}`;
  const headings = item.page.headings ?? [];
  const anchors = item.page.anchors ?? [];
  return headings.some((heading) => heading.id === id) || anchors.includes(id) ? `#${id}` : "";
}

function navItems(items, currentSlug, href) {
  return items
    .map((item) => {
      if (item.items) {
        const open = containsPage(item.items, currentSlug) ? " open" : "";
        return (
          `<details class="subgroup"${open}><summary>${escapeHtml(item.title)}</summary>` +
          `${navItems(item.items, currentSlug, href)}</details>`
        );
      }
      const current = item.page.slug === currentSlug ? ' class="current" aria-current="page"' : "";
      return `<a href="${escapeHtml(href(item.page.slug) + fragmentFor(item, currentSlug))}"${current}>${escapeHtml(item.page.navTitle)}</a>`;
    })
    .join("");
}

/** The sidebar's groups for the page `currentSlug`. */
export function navGroups(groups, currentSlug, href) {
  return groups
    .map((group) => {
      return `<div class="group"><div class="group-title">${escapeHtml(group.title)}</div>${navItems(group.items, currentSlug, href)}</div>`;
    })
    .join("");
}

/**
 * The whole `<nav class="side">` for one page.
 *
 * @param {ReturnType<import("./_nav.mjs").navFor>} nav
 */
export function sidebarHtml(nav, currentSlug, href) {
  const head =
    `<div class="side-head"><span class="side-title">Navigation</span>` +
    `<button class="icon-btn side-close" type="button" aria-label="Close navigation">${icon("close")}</button></div>`;
  const tabs = nav.tabs.length > 0 ? `<div class="side-tabs" aria-label="Sections" role="group">${tabLinks(nav.tabs, nav.tab, href)}</div>` : "";
  return `<nav class="side" id="sidebar" aria-label="Documentation">${head}${tabs}${navGroups(nav.groups, currentSlug, href)}</nav>`;
}

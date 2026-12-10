/**
 * @module shell/_nav
 *
 * The navigation model a page's chrome is drawn from: the top-level tabs, the tab a page
 * belongs to, the sidebar groups of that tab, and the breadcrumb trail to the page.
 *
 * Tabs come from NAV. A group with a `tab` key belongs to that tab; a group without one
 * belongs to the tab of the group before it, so the "More" group (appended last by
 * pages.mjs) lands in the last tab. A tab's groups need not be adjacent in NAV: they are
 * gathered in NAV order under the tab's first appearance. When no group has a `tab`, the
 * site has no tab bar and the sidebar shows every group, as it did before tabs existed.
 *
 * A page no group holds (the 404 page) takes the tab of the home page, `index`.
 */

/** Per `groups` array (one per build): its tabs and each page's position in them. */
const models = new WeakMap();

function pagesOf(items) {
  return items.flatMap((item) => (item.items ? pagesOf(item.items) : [item.page]));
}

/** The titles of the nested groups between `items` and the page `slug`, or null when it is not there. */
function trailTo(items, slug) {
  for (const item of items) {
    if (!item.items) {
      if (item.page.slug === slug) return [];
      continue;
    }
    const inner = trailTo(item.items, slug);
    if (inner) return [item.title, ...inner];
  }
  return null;
}

function modelOf(groups) {
  let model = models.get(groups);
  if (model) return model;
  const tabs = [];
  if (groups.some((group) => group.tab)) {
    let title = groups.find((group) => group.tab).tab;
    for (const group of groups) {
      title = group.tab ?? title;
      let tab = tabs.find((candidate) => candidate.title === title);
      if (!tab) tabs.push((tab = { title, groups: [] }));
      tab.groups.push(group);
    }
    for (const tab of tabs) tab.first = pagesOf(tab.groups[0].items)[0];
  }
  model = { tabs };
  models.set(groups, model);
  return model;
}

/** The top-level tabs, `[{ title, groups, first }]` (`first` is the tab's first page), or `[]` without tabs. */
export function tabsOf(groups) {
  return modelOf(groups).tabs;
}

/** Where `slug` sits: its group, the nested group titles down to it, and its tab (null without tabs). */
export function locate(groups, slug) {
  const { tabs } = modelOf(groups);
  for (const group of groups) {
    const trail = trailTo(group.items, slug);
    if (trail) return { group, trail: [group.title, ...trail], tab: tabs.find((tab) => tab.groups.includes(group)) ?? null };
  }
  return null;
}

/**
 * Everything the shell draws from NAV for one page.
 *
 * @returns {{ tabs: any[], tab: any | null, groups: any[], crumbs: Array<{ title: string, slug?: string }> }}
 *   `groups` are the sidebar's (the current tab's, or all of them without tabs); `crumbs` run from
 *   the tab (linked to its first page) through the group and any nested groups, not the page itself.
 */
export function navFor(groups, slug) {
  const tabs = tabsOf(groups);
  const here = locate(groups, slug);
  const tab = here ? here.tab : tabs.length > 0 ? (locate(groups, "index")?.tab ?? tabs[0]) : null;
  const crumbs = [];
  if (tab) crumbs.push({ title: tab.title, slug: tab.first.slug });
  // A group named like its tab ("Help" in the Help tab) is not repeated.
  for (const title of here ? here.trail : []) if (crumbs.at(-1)?.title !== title) crumbs.push({ title });
  return { tabs, tab, groups: tab ? tab.groups : groups, crumbs };
}

/** Every page slug the sidebar holds, for links the shell only draws when their page exists. */
export function slugsOf(groups) {
  const model = modelOf(groups);
  model.slugs ??= new Set(groups.flatMap((group) => pagesOf(group.items).map((page) => page.slug)));
  return model.slugs;
}

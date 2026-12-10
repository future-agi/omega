const titlesBySite = new WeakMap();
const key = (title) => title.trim().replace(/\s+/g, " ").toLowerCase();

function counts(titles) {
  const totals = new Map();
  for (const title of titles) {
    const id = key(title);
    totals.set(id, (totals.get(id) ?? 0) + 1);
  }
  return totals;
}

function buildTitles(site) {
  const groupsBySlug = new Map();
  // Use the resolved sidebar groups behind the agent sections, retaining nested group names.
  function place(group) {
    for (const item of group.items) {
      if (item.items) place(item);
      else groupsBySlug.set(item.page.slug, group.title);
    }
  }
  for (const group of site.shell?.groups ?? site.groups ?? []) place(group);

  const bareCounts = counts(site.sequence.map(({ title }) => title));
  const titles = new Map();
  const qualified = [];
  for (const { slug, title } of site.sequence) {
    if (bareCounts.get(key(title)) === 1) titles.set(slug, title);
    else {
      const group = groupsBySlug.get(slug);
      const scope = group && key(group) !== key(title) ? group : null;
      const slugLabel = key(slug) === key(title) ? `page: ${slug}` : slug;
      qualified.push({ slug, title, fallback: scope ? `${scope}, ${slug}` : slugLabel, label: `${title} (${scope ?? slugLabel})` });
    }
  }

  const used = new Set([...titles.values()].map(key));
  const labelCounts = counts(qualified.map(({ label }) => label));
  // Reserve unambiguous labels before assigning slug-based fallbacks.
  for (const { slug, label } of qualified) {
    const id = key(label);
    if (labelCounts.get(id) !== 1 || used.has(id)) continue;
    titles.set(slug, label);
    used.add(id);
  }
  for (const { slug, title, fallback } of qualified) {
    if (titles.has(slug)) continue;
    let label = `${title} (${fallback})`;
    for (let n = 2; used.has(key(label)); n += 1) label = `${title} (${fallback}, ${n})`;
    titles.set(slug, label);
    used.add(key(label));
  }
  return titles;
}

/** A page's display title in an llms index, scoped to one site build. */
export function indexTitle(site, page) {
  if (!titlesBySite.has(site)) titlesBySite.set(site, buildTitles(site));
  return titlesBySite.get(site).get(page.slug) ?? page.title;
}

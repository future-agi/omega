import { describe, expect, it } from "vitest";

import { normalizeSiteSpec, sectionDomId } from "./normalize.js";
import { siteSystemPrompt } from "./prompt.js";
import { renderSiteHtml } from "./render.js";

const HERO = { kind: "hero", headline: "Happy walks for happy dogs" };
const SERVICE = {
  kind: "features",
  title: "What we do",
  features: [{ title: "Daily walk", description: "One hour in the park." }],
};
const HOURS = {
  kind: "text",
  title: "Hours and price",
  blocks: [{ heading: "Hours", body: "Monday to Friday, 9 to 5" }],
};
const CONTACT = { kind: "cta", title: "Say hello", cta: { label: "Call us", href: "tel:5550100" } };

const site = (sections: readonly object[], more: object = {}) => ({
  name: "Dog walks",
  sections,
  ...more,
});

/** Every link of the drawn site: its words, its address and the kind of part, or the page, that a press leads to. */
function pressed(raw: unknown): { label: string; href: string; to: string | undefined }[] {
  const html = renderSiteHtml(normalizeSiteSpec(raw)).replace(/<(style|script)>[^]*?<\/\1>/g, "");
  const ids = [...html.matchAll(/ id="([^"]*)"/g)].map((found) => found[1]!);
  expect(new Set(ids).size, `each name once: ${ids.join(", ")}`).toBe(ids.length);
  for (const id of ids) expect(id).toMatch(/^[\p{L}\p{M}\p{N}]+(-[\p{L}\p{M}\p{N}]+)*$/u);
  return [...html.matchAll(/<a[^>]* href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((found) => {
    const [, href, label] = found as unknown as [string, string, string];
    const part = new RegExp(
      `<(?:section|footer) class="[^"]*" id="${href.slice(1)}">[^]*?<h[1-4]>([^<]*)<`,
    );
    const to = !href.startsWith("#")
      ? href
      : href.startsWith("#/")
        ? html.includes(`data-path="${href.slice(1)}"`)
          ? href
          : undefined
        : ids.includes(href.slice(1))
          ? (part.exec(html)?.[1] ?? "footer")
          : undefined;
    return { label: label.replace("&amp;", "&"), href, to };
  });
}
const target = (raw: unknown, label: string) =>
  pressed(raw).find((link) => link.label === label)?.to;

describe("the links of a made site", () => {
  it("asks for a name of every section, and for links to these names only", () => {
    const prompt = siteSystemPrompt();
    expect(prompt).toContain('"id": string');
    expect(prompt).toContain("Never link to a section that is not there");
  });

  it("lead to the names that the sections have", () => {
    const raw = site(
      [
        { ...HERO, id: "top", primaryCta: { label: "See prices", href: "#hours" } },
        { ...SERVICE, id: "walks" },
        { ...HOURS, id: "hours" },
        { ...CONTACT, id: "contact" },
      ],
      {
        nav: [
          { label: "Walks", href: "#walks" },
          { label: "Prices", href: "#hours" },
          { label: "Contact", href: "#contact" },
        ],
      },
    );
    expect(pressed(raw)).toEqual([
      { label: "Dog walks", href: "#/", to: "#/" },
      { label: "Walks", href: "#walks", to: "What we do" },
      { label: "Prices", href: "#hours", to: "Hours and price" },
      { label: "Contact", href: "#contact", to: "Say hello" },
      { label: "See prices", href: "#hours", to: "Hours and price" },
      { label: "Call us", href: "tel:5550100", to: "tel:5550100" },
    ]);
  });

  it("lead somewhere also when the sections have no names: the section takes the name of the link", () => {
    const raw = site(
      [
        {
          ...HERO,
          primaryCta: { label: "Book a walk", href: "#contact" },
          secondaryCta: { label: "See hours and price", href: "#details" },
        },
        SERVICE,
        HOURS,
        CONTACT,
      ],
      {
        nav: [
          { label: "Service", href: "#features" },
          { label: "Hours & price", href: "#details" },
          { label: "Book a walk", href: "#contact" },
        ],
      },
    );
    expect(pressed(raw).slice(1)).toEqual([
      { label: "Service", href: "#features", to: "What we do" },
      { label: "Hours & price", href: "#details", to: "Hours and price" },
      { label: "Book a walk", href: "#contact", to: "Say hello" },
      { label: "Book a walk", href: "#contact", to: "Say hello" },
      { label: "See hours and price", href: "#details", to: "Hours and price" },
      { label: "Call us", href: "tel:5550100", to: "tel:5550100" },
    ]);
  });

  it("are found by the words of the link when its name fits nothing, and lead to the contact when they fit nothing either", () => {
    const more = { kind: "text", title: "Our park", blocks: [{ body: "Trees." }] };
    const raw = (label: string, href: string) =>
      site([HERO, SERVICE, more, HOURS, CONTACT], { nav: [{ label, href }] });
    expect(target(raw("Prices", "#s3"), "Prices")).toBe("Hours and price");
    expect(target(raw("Daily walks", "#x"), "Daily walks")).toBe("What we do");
    expect(target(raw("Park", "#park"), "Park")).toBe("Our park");
    expect(target(raw("Home", "#home"), "Home")).toBe(HERO.headline);
    expect(target(raw("Careers", "#careers"), "Careers")).toBe("Say hello");
    expect(target(raw("Get started", "#"), "Get started")).toBe("Say hello");
    const care = { kind: "text", title: "Pet care", blocks: [{ body: "Food and water." }] };
    const jobs = site([HERO, care, CONTACT], { nav: [{ label: "Careers", href: "#careers" }] });
    expect(target(jobs, "Careers")).toBe("Say hello");
    expect(target(site([SERVICE], { nav: [{ label: "Jobs", href: "#jobs" }] }), "Jobs")).toBe(
      "footer",
    );
  });

  it("never lead to the section they stand in", () => {
    const button = (id?: string, more: object = {}) => {
      const cta = { ...CONTACT, ...(id && { id }), cta: { label: "Contact us", href: "#contact" } };
      const nav = [{ label: "Contact", href: "#contact" }];
      return pressed(site([HERO, { ...SERVICE, id: "features" }, cta], { nav, ...more }));
    };
    for (const links of [button("contact"), button()]) {
      expect(links.find((link) => link.label === "Contact")?.to).toBe("Say hello");
      expect(links.find((link) => link.label === "Contact us")?.to).toBe("footer");
    }
  });

  it("reach a page of the site by its name, when no section has that name", () => {
    const raw = (id: string) => ({
      name: "Dog walks",
      nav: [
        { label: "Prices", href: "#prices" },
        { label: "Contact", href: "#contact" },
      ],
      pages: [
        { path: "/", sections: [HERO, { ...SERVICE, id }, { ...CONTACT, id: "contact" }] },
        {
          path: "/prices",
          sections: [
            { kind: "text", title: "What it costs", id: "costs", blocks: [{ body: "20 an hour" }] },
            { ...CONTACT, title: "Ask us", cta: { label: "All prices", href: "#prices" } },
          ],
        },
      ],
    });
    expect(target(raw("features"), "Prices")).toBe("#/prices");
    expect(target(raw("features"), "Contact")).toBe("Say hello");
    expect(target(raw("prices"), "Prices")).toBe("What we do");
    // On the page itself a link to the page would do nothing.
    expect(target(raw("features"), "All prices")).not.toBe("#/prices");
    expect(target(raw("features"), "All prices")).toBeDefined();
  });

  it("make a name safe, and give a name that two sections have to the second one with a number", () => {
    const raw = site(
      [
        HERO,
        { ...HOURS, id: '#Öffnungszeiten & "Preise"><script>' },
        { ...SERVICE, id: "park" },
        { ...CONTACT, id: "Park" },
      ],
      {
        nav: [
          { label: "A", href: '#Öffnungszeiten & "Preise"><script>' },
          { label: "B", href: "#%C3%B6ffnungszeiten-preise-script" },
          { label: "C", href: "#park" },
          { label: "D", href: "#100%" },
        ],
      },
    );
    const links = pressed(raw);
    expect(links.slice(1, 5).map((link) => link.to)).toEqual([
      "Hours and price",
      "Hours and price",
      "What we do",
      "Say hello",
    ]);
    expect(links[1]!.href).toBe("#öffnungszeiten-preise-script");
    expect(links[4]!.href).toBe("#park-2");
  });

  it("stay on their own page of a site with several, and reach a page by its path", () => {
    const raw = {
      name: "Dog walks",
      nav: [
        { label: "Home", href: "/" },
        { label: "Prices", href: "#/our-prices" },
        { label: "Team", href: "#features" },
        { label: "Log in", href: "/login" },
      ],
      pages: [
        { path: "/", sections: [HERO, { ...SERVICE, id: "features" }] },
        {
          path: "/Our Prices",
          sections: [
            {
              kind: "hero",
              headline: "Prices",
              primaryCta: { label: "All walks", href: "#features" },
            },
            { ...SERVICE, title: "Every walk", id: "features" },
          ],
        },
      ],
    };
    expect(pressed(raw)).toEqual([
      { label: "Dog walks", href: "#/", to: "#/" },
      { label: "Home", href: "#/", to: "#/" },
      { label: "Prices", href: "#/our-prices", to: "#/our-prices" },
      { label: "Team", href: "#features", to: "What we do" },
      { label: "Log in", href: "/login", to: "/login" },
      { label: "All walks", href: "#features-2", to: "Every walk" },
    ]);
  });

  it("keep the numbered name of a menu that a saved site has, and are the same in every drawing", () => {
    const spec = normalizeSiteSpec(site([HERO, SERVICE, HOURS]));
    expect(spec.nav.map((item) => item.href)).toEqual([
      `#${sectionDomId(0, 1)}`,
      `#${sectionDomId(0, 2)}`,
    ]);
    const html = renderSiteHtml(spec);
    for (const { href } of spec.nav) expect(html).toContain(` id="${href.slice(1)}"`);
    expect(renderSiteHtml(JSON.parse(JSON.stringify(spec)))).toBe(html);
  });
});

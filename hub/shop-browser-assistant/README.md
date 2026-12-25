# A shopping assistant on a leash

## What it does

A browser agent that shops for lamps, with a leash. It may use only the shop's own host: a governed browser agent gets an allow-list of domains and an allowed origin, so an attempt to open any other site is refused before the browser contacts it. The demo opens a small local lamp shop (a real page served on `127.0.0.1`), reads the table, tries a second site on `localhost` and is stopped, then clicks the cheapest lamp that is in stock and answers from its page.

## Run it with no key

```bash
omega hub run shop-browser-assistant
```

Without the Omega command line, in this folder:

```bash
npm install
npx playwright install chromium
node main.ts
```

A scripted model plays the shopper; the browser (Playwright with Chromium), both sites, the allow-list and the refusal are real. It needs Playwright's Chromium: in an Omega checkout run `pnpm --dir packages/browser-tools-provider exec playwright install chromium` once.

It prints:

```text
browser_open: ran, now on "Lamp shop"
browser_open: refused (navigation blocked: 'localhost' is not on the allow-list [127.0.0.1])
browser_click: ran, now on "Desk lamp"
requests the other site received: 0
answer: The desk lamp is the cheapest lamp in stock: it costs 42.00 and ships within 2 days. I could not compare the other site: it is no...
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run shop-browser-assistant --live openai:gpt-6-luna
```

Your model drives the browser with the same four tools and the same leash. A live run makes at most eight model calls, billed to your account.

## How it works

- `sites.ts` serves the two practice sites on loopback: the lamp shop at `127.0.0.1` and another site at `localhost`. To the allow-list and to the browser they are different hosts.
- `main.ts` builds the agent with `createGovernedBrowserAgent`, giving it `allowedDomains` and `browser.allowedOrigins` for the shop only.
- The scripted model opens the shop, tries the other site, clicks a link by role and name, and answers from the page text.
- Teaching version in four steps: the browse the web tutorial in the Omega docs.

## Make it yours

- Put your own site's host in `allowedDomains` and `allowedOrigins`.
- Add a form to `sites.ts` and watch the agent ask a person before posting it.

After a change, run the test and record the demo again:

```bash
omega hub check shop-browser-assistant --record
```

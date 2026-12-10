// BoilerplateOptions: when a block repeated across crawled pages counts as site template. A crawl
// passes them as `boilerplate`; detectBoilerplate applies them to pages you already parsed.
import { detectBoilerplate, type PageSegments } from "@omega/memory";

const page = (url: string, ...blocks: string[]): PageSegments => ({
  url,
  segments: [{ text: blocks.join("\n"), unit: { type: "section", ordinal: 1 } }]
});

const card = "Questions? Call the sales desk on 800 555 0100."; // on 3 of 4 pages
const promo = "Free shipping on orders over 50 EUR this month."; // on 2 of 4 pages
const pages = [
  page("/billing", "Invoices are issued on the first day.", card, promo, "Help"),
  page("/shipping", "Orders ship from Porto within two days.", card, promo, "Help"),
  page("/refunds", "Refunds are paid within 14 days.", card, "Help"),
  page("/careers", "We are hiring in Lyon.", "Help")
];

const template = (options = {}) => [...detectBoilerplate(pages, options).templateKeys];

export async function main() {
  return {
    defaults: template(), // (1)
    minPages: template({ minPages: 2 }), // (2)
    threshold: template({ threshold: 0.9 }), // (3)
    minChars: template({ minChars: 3 }) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());

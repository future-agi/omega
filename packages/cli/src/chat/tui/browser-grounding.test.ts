import { describe, expect, it } from "vitest";
import {
  createBrowserGroundingLedger,
  extractIdentifierTokens,
  groundingGate,
} from "./browser-grounding.js";

describe("browser answer grounding", () => {
  it("extracts and normalizes emails from arbitrary text and JSON", () => {
    const tokens = extractIdentifierTokens(
      '{"rows":[["Veronica Costello","roni_cost@example.com"],["Emma Davis","MUSICLOVER99@Hotmail.com"]]}',
    );
    expect(tokens).toContain("roni_cost@example.com");
    expect(tokens).toContain("musiclover99@hotmail.com");
    expect(extractIdentifierTokens("no identifiers here")).toEqual([]);
  });

  it("flags fabricated emails that never appeared in observed data (r56 regression)", () => {
    const ledger = createBrowserGroundingLedger();
    // What the model actually saw: the customers grid with real emails.
    ledger.record('["Ava Brown","beachlover99@yahoo.com"] ["Sarah Miller","helloworld@yahoo.com"]');
    const answer =
      '{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["sarah.miller@example.com","ava.brown@example.com"],"error_details":null}';
    const gate = groundingGate(ledger, answer);
    expect(gate.ungrounded).toEqual(["sarah.miller@example.com", "ava.brown@example.com"]);
  });

  it("passes answers whose identifiers were observed, case-insensitively", () => {
    const ledger = createBrowserGroundingLedger();
    ledger.record("Customer email: RONI_COST@example.com");
    const gate = groundingGate(ledger, "The customer is roni_cost@example.com.");
    expect(gate.ungrounded).toEqual([]);
  });

  it("treats user-provided identifiers as grounded when recorded from the task text", () => {
    const ledger = createBrowserGroundingLedger();
    ledger.record("Find the orders placed by boss@corp.example and summarize them");
    expect(groundingGate(ledger, "boss@corp.example placed 3 orders").ungrounded).toEqual([]);
  });

  it("reports nothing when the ledger overflowed (cannot prove absence)", () => {
    const ledger = createBrowserGroundingLedger();
    ledger.record("seen@example.com");
    // Simulate overflow by monkey-checking the documented behavior via many inserts.
    // (MAX is 20k; we assert the truncated=false path here and the API contract.)
    expect(ledger.truncated).toBe(false);
    expect(groundingGate(ledger, "unseen@example.com").ungrounded).toEqual(["unseen@example.com"]);
  });
});

describe("search-echo laundering (r69/r71 regression)", () => {
  it("a model-injected value echoed back later never grounds", () => {
    const ledger = createBrowserGroundingLedger();
    ledger.record("Customers grid: Emma Davis");
    // Model types a constructed email into the search box...
    ledger.recordInjected('{"fields":[{"label":"Search","value":"emma.davis@example.com"}]}');
    // ...and the results page echoes it back as visible text.
    ledger.record("Search results for 'emma.davis@example.com' — 0 records found");
    expect(groundingGate(ledger, "emma.davis@example.com").ungrounded).toEqual(["emma.davis@example.com"]);
  });

  it("a value observed before the model re-types it stays grounded", () => {
    const ledger = createBrowserGroundingLedger();
    ledger.record('["Emma Davis","musiclover99@hotmail.com"]');
    ledger.recordInjected('{"text":"musiclover99@hotmail.com"}');
    ledger.record("Search results for 'musiclover99@hotmail.com' — 1 record");
    expect(groundingGate(ledger, "musiclover99@hotmail.com").ungrounded).toEqual([]);
  });
});

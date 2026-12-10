import { describe, expect, it } from "vitest";
import {
  BrowserNavigationRepetitionTracker,
  OMEGA_BROWSER_REPEATED_CHALLENGE_THRESHOLD,
  OMEGA_BROWSER_REPEATED_OPEN_THRESHOLD,
  repetitionOriginKey,
  repetitionUrlKey,
} from "./navigation-repetition.js";

describe("browser navigation repetition tracker", () => {
  it("stays silent for the first opens of one URL and fires on the third", () => {
    const tracker = new BrowserNavigationRepetitionTracker();
    const url = "https://search.example.test/?q=goldfinger+ending";
    expect(tracker.observeOpen(url)).toBeUndefined();
    expect(tracker.observeOpen(url)).toBeUndefined();
    const notice = tracker.observeOpen(url);
    expect(notice).toMatchObject({
      status: "repeated-navigation",
      subject: "https://search.example.test/?q=goldfinger+ending",
      count: OMEGA_BROWSER_REPEATED_OPEN_THRESHOLD,
    });
    // ...and keeps reporting with a rising count while the loop continues.
    expect(tracker.observeOpen(url)).toMatchObject({ status: "repeated-navigation", count: 4 });
  });

  it("keeps the query string significant: different queries are different fetches", () => {
    const tracker = new BrowserNavigationRepetitionTracker();
    expect(tracker.observeOpen("https://search.example.test/?q=one")).toBeUndefined();
    expect(tracker.observeOpen("https://search.example.test/?q=two")).toBeUndefined();
    expect(tracker.observeOpen("https://search.example.test/?q=three")).toBeUndefined();
    // A paginated API walk (?page=1..4) is legitimate distinct content and must never be flagged.
    for (let page = 1; page <= 4; page += 1) {
      expect(tracker.observeOpen(`https://api.example.test/data?page=${page}`)).toBeUndefined();
    }
  });

  it("ignores the fragment when comparing opens", () => {
    expect(repetitionUrlKey("https://a.test/p?x=1#top")).toBe("https://a.test/p?x=1");
    expect(repetitionUrlKey("not a url#frag")).toBe("not a url");
  });

  it("escalates per-origin walls from the second observation, across different paths", () => {
    const tracker = new BrowserNavigationRepetitionTracker();
    expect(tracker.observeChallenge("https://engine.test/search?q=one")).toBeUndefined();
    const notice = tracker.observeChallenge("https://engine.test/search?q=two");
    expect(notice).toMatchObject({
      status: "repeated-origin-challenge",
      subject: "https://engine.test",
      count: OMEGA_BROWSER_REPEATED_CHALLENGE_THRESHOLD,
    });
    expect(notice?.requiredStrategyChange).toContain("https://engine.test");
    // A wall from a DIFFERENT origin is its own first occurrence.
    expect(tracker.observeChallenge("https://other.test/blocked")).toBeUndefined();
  });

  it("tracks opens and walls independently", () => {
    const tracker = new BrowserNavigationRepetitionTracker();
    tracker.observeOpen("https://engine.test/search?q=one");
    tracker.observeOpen("https://engine.test/search?q=one");
    expect(tracker.observeChallenge("https://engine.test/search?q=one")).toBeUndefined();
  });

  it("resets when a browser session is discarded", () => {
    const tracker = new BrowserNavigationRepetitionTracker();
    const url = "https://api.example.test/data";
    tracker.observeOpen(url);
    tracker.observeOpen(url);
    tracker.observeChallenge("https://walled.test/");
    tracker.reset();
    expect(tracker.observeOpen(url)).toBeUndefined();
    expect(tracker.observeChallenge("https://walled.test/")).toBeUndefined();
  });

  it("derives the origin key defensively", () => {
    expect(repetitionOriginKey("https://Sub.Domain.test:8443/a?b=c")).toBe("https://sub.domain.test:8443");
    expect(repetitionOriginKey("not a url#frag")).toBe("not a url");
  });
});

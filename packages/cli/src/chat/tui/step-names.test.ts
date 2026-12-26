import { describe, expect, it } from "vitest";
import { commandWords } from "./command-words.js";
import { stepName, stepPhrase, type NamedStep } from "./step-names.js";

const step = (kind: NamedStep["kind"], about: string): NamedStep => ({
  kind,
  about,
  ...(kind === "run" ? { command: commandWords(about) } : {}),
});
const now = (kind: NamedStep["kind"], about: string): string =>
  stepPhrase(step(kind, about), "running").join(" ");
const past = (kind: NamedStep["kind"], about: string): string =>
  stepPhrase(step(kind, about), "ok").join(" ");

describe("a step in the words of a person", () => {
  it("a search by its words, without the signs of a pattern", () => {
    expect(past("search", "Welcome to our corner shop|/hello")).toBe(
      'searched for "Welcome to our corner shop" and "/hello"',
    );
    expect(now("search", "refund in src")).toBe('searching for "refund" in src');
    expect(now("search", "*.ts in .")).toBe('searching for "*.ts"');
    expect(now("search", "\\\\bsignIn\\\\(|session\\\\.start.*".replaceAll("\\\\", "\\"))).toBe(
      'searching for "signIn" and "session.start"',
    );
    expect(past("search", "a|b|c|d in src")).toBe('searched for "a", "b" and 2 more in src');
    expect(past("search", "files")).toBe("searched the files");
    expect(past("search", "maxResults=50")).toBe("searched the files");
    expect(past("search", "the web for laptops under 900")).toBe(
      'searched the web for "laptops under 900"',
    );
    expect(past("search", "the web")).toBe("searched the web");
  });

  it("a folder, git and other commands without their options", () => {
    expect(past("list", "this folder")).toBe("looked through this folder");
    expect(now("list", "src")).toBe("looking through src");
    expect(past("run", "git diff --no-ext-diff --unified=0")).toBe("looked at the changes");
    expect(now("run", "git status --short && git diff --stat")).toBe("looking at the changes");
    expect(past("run", "git --no-pager log -5 --oneline")).toBe("looked at the history");
    expect(past("run", "git commit -m 'Fix it'")).toBe("ran git commit");
    expect(past("run", "rm -rf build")).toBe("ran rm build");
    expect(past("run", "npm run build --silent")).toBe("ran npm run build");
    expect(past("run", "npm test -- login")).toBe("ran the tests");
    expect(past("run", "npm test")).toBe("ran npm test");
    expect(past("run", "CI=1 npm test")).toBe("ran the tests");
    expect(past("run", "PORT=3000 npm start")).toBe("ran npm start");
    expect(past("use", "Shop update price · sku=12 price=3")).toBe("used Shop update price");
    const known = "from what the model knows, nothing was looked up";
    expect(past("answer", known)).toBe(`answered ${known}`);
    expect(now("answer", known)).toBe("answering from what the model knows");
    expect(now("use", "Mcp Linear Get Issue · id=OPS-1")).toBe("using Linear get issue");
  });

  it("where no word stands in front of it", () => {
    expect(stepName(step("search", "refund|total in src"))).toBe(
      'a search for "refund" and "total" in src',
    );
    expect(stepName(step("list", "src"))).toBe("a look through src");
    expect(stepName(step("run", "git diff --stat"))).toBe("git diff");
    expect(stepName(step("change", "src/a.ts"))).toBe("src/a.ts");
  });
});

import { describe, expect, it } from "vitest";
import { redactVisibleCredentialAndPathText } from "./sensitive-text-redaction.js";

const HIDDEN = [
  "C:\\Users\\me\\.ssh\\id_rsa",
  "c:\\users\\me\\.SSH\\id_rsa",
  "C:\\\\Users\\\\me\\\\.ssh\\\\id_rsa",
  "C:\\Users\\me/.ssh\\id_rsa",
  "C:\\Users\\me\\.ssh",
  "C:/Users/me/.AWS/credentials",
  "C:/Users/me/AppData/Roaming/gcloud/credentials.db",
  "~\\.ssh\\id_rsa",
  "~/.ssh\\id_rsa",
  "~\\.aws\\credentials",
  "C:\\Users\\me\\.omega\\auth.json",
  "C:\\Users\\me\\.config\\gh\\hosts.yml",
  "C:\\Users\\me\\AppData\\Roaming\\gcloud\\credentials.db",
  "C:\\Users\\me\\AppData\\Roaming\\GitHub CLI\\hosts.yml",
];

describe("credential paths written the Windows way", () => {
  it.each(HIDDEN)("%s is hidden", (file) => {
    expect(redactVisibleCredentialAndPathText(file)).toBe("[redacted-local-path]");
    expect(redactVisibleCredentialAndPathText(`cat "${file}" failed`)).toBe(
      'cat "[redacted-local-path]" failed',
    );
  });

  it("shows other paths, and hides the Unix ones as before", () => {
    expect(redactVisibleCredentialAndPathText("C:\\work\\proj\\src\\a.ts")).toBe(
      "C:\\work\\proj\\src\\a.ts",
    );
    expect(redactVisibleCredentialAndPathText("C:\\Users\\me\\notes.txt")).toBe("~\\notes.txt");
    expect(redactVisibleCredentialAndPathText("~\\.configure\\a")).toBe("~\\.configure\\a");
    expect(redactVisibleCredentialAndPathText("/home/me/.ssh/id_rsa")).toBe(
      "[redacted-local-path]",
    );
  });

  it.each([
    ["inside ~/.ssh", "inside ~/.ssh"],
    ["/Users/me/.omega", "~/.omega"],
    ["mac:/Users/me/.ssh", "mac:~/.ssh"],
    ['{"text":"~/.omega\\nnext"}', '{"text":"~/.omega\\nnext"}'],
    ["~/.CONFIG", "~/.CONFIG"],
  ])("Unix text %s stays as it was", (text, shown) => {
    expect(redactVisibleCredentialAndPathText(text)).toBe(shown);
  });
});

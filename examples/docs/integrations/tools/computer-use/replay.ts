// "Computer use": replay a session record as one HTML document; a password is redacted when the record is written. No desktop, no model.
import { ComputerUseSessionRecord, renderComputerUseReplayHtml } from "@omega/computer-use-provider";

// A 1x1 PNG, standing in for a desktop screenshot.
const PNG = Uint8Array.from(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
);

export async function main(): Promise<string> {
  const record = new ComputerUseSessionRecord({ clock: () => new Date("2026-01-01T00:00:00Z") });
  record.append({ kind: "session.started" });
  record.append({ kind: "action", tool: "computer_type", action: { type: "type", text: "hunter2-not-a-real-secret", sensitive: true }, risk: "medium", detail: "typed into the login form" }); // (1)
  record.append({ kind: "action", tool: "computer_key", action: { type: "key", keys: "ctrl+s" }, risk: "medium" }); // (2)
  record.append({ kind: "takeover.started", detail: "a person took the desktop" }); // (3)
  record.append({ kind: "takeover.ended" });
  await record.appendScreenshot(PNG, { tool: "computer_screenshot", activeWindow: "Editor" });
  const html = await renderComputerUseReplayHtml(record.events(), {
    title: "Session 1",
    loadScreenshot: (ref) => record.screenshot(ref.id) // (4)
  }); // (5)
  console.log(html.length > 0 ? "replay rendered" : "empty replay");
  return html;
}

if (process.argv[1] === import.meta.filename) await main();

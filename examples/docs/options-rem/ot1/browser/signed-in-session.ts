// contextOptions.storageState: sign in once, save the browser's cookies and local storage to a file,
// and start the next browser from that file, signed in. The fixture's /login form sets a session
// cookie, and /whoami says who it signs in.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const whoami = new URL("/whoami", site).href;
  const dir = await mkdtemp(path.join(tmpdir(), "browser-state-"));
  const stateFile = path.join(dir, "state.json");
  const lines: string[] = [];
  try {
    const first = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      await first.open({ url: new URL("/login", site).href });
      await first.type({ label: "Name", text: "ada", pressEnter: true }); // (1)
      const signedIn = await first.open({ url: whoami });
      lines.push(`first browser, after signing in: ${signedIn.textPreview}`);
      const state = (await first.storageState()) as { cookies: { name: string }[] }; // (2)
      await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
      lines.push(`saved: cookies ${state.cookies.map((cookie) => cookie.name).join(", ")}`);
    } finally {
      await first.close();
    }

    const second = createOmegaPlaywrightBrowserToolsProvider({
      contextOptions: { storageState: stateFile }, // (3)
      screenshot: false
    });
    const fresh = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    try {
      const restored = await second.open({ url: whoami });
      lines.push(`second browser, from the file: ${restored.textPreview}`);
      lines.push(`a browser without it: ${(await fresh.open({ url: whoami })).textPreview}`);
    } finally {
      await second.close();
      await fresh.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true }); // (4)
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);

// Runs evaluate-from-code.ts from this checkout: local examples, then, with OMEGA_URL and OMEGA_TOKEN set and an entry id
// as the argument, the dataset (made first when the serve has none) and the experiment steps. The token comes from the environment, not the command line.
import { connect, isRemoteAgentError } from "@omega/sdk";
import { scoreADataset, scoreLocalExamples, startAndWait } from "./evaluate-from-code.ts";

const { OMEGA_URL: url, OMEGA_TOKEN: token } = process.env;
const entry = process.argv[2];

// A fresh serve has no "arithmetic" dataset: adding its first row makes it.
async function ensureDataset(serveUrl: string, serveToken: string) {
  const client = connect(serveUrl, { token: serveToken });
  try {
    await client.datasets.get("arithmetic");
  } catch (error) {
    if (!isRemoteAgentError(error) || error.status !== 404) throw error;
    await client.datasets.addRow("arithmetic", { input: "2+2", output: "4" });
    await client.datasets.addRow("arithmetic", { input: "3+3", output: "6" });
  }
}

console.log(await scoreLocalExamples());
if (url && token && entry) {
  await ensureDataset(url, token);
  console.log(await scoreADataset(url, token));
  console.log(await startAndWait(url, token, entry));
}

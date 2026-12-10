// Run Omega's sandbox conformance kit against a Daytona machine. Needs DAYTONA_API_KEY.
import { runSandboxConformance } from "@omega/core";
import { createDaytonaSandboxProvider, type DaytonaOptions } from "@omega/sandbox-hosted-provider";

export async function main(options: DaytonaOptions = {}) {
  const provider = createDaytonaSandboxProvider(options); // (1)
  try {
    const report = await runSandboxConformance(provider, { label: "daytona" });
    console.log(`${report.passed} passed, ${report.failed} failed`);
    return report;
  } finally {
    await provider.close(); // (2)
  }
}

if (process.argv[1] === import.meta.filename) await main();

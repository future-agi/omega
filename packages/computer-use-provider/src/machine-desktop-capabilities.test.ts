import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import type * as sdk from "./index.js";
import type { CreateMachineDesktopOptions } from "./index.js";

// Compiled below as a consumer would use the SDK; never starts a machine.
async function consumer(
  createMachineDesktop: typeof sdk.createMachineDesktop,
  createProvider: NonNullable<CreateMachineDesktopOptions["createProvider"]>,
  options: Omit<CreateMachineDesktopOptions, "createDesktop">,
  signal: AbortSignal
) {
  const standard = await createMachineDesktop();
  standard.desktop.frames({ signal });
  await standard.desktop.openViewer();

  const configured = await createMachineDesktop({ image: "desktop" });
  configured.desktop.frames({ signal });
  await configured.desktop.openViewer();

  const injected: import("./index.js").MachineDesktop = await createMachineDesktop({ createProvider });
  // @ts-expect-error An injected provider need not stream commands.
  injected.desktop.frames({ signal });
  // @ts-expect-error An injected provider need not host a viewer.
  await injected.desktop.openViewer();

  const unknown = await createMachineDesktop(options);
  // @ts-expect-error The options may carry an injected provider.
  await unknown.desktop.openViewer();

  const custom = { async start() {}, async stop() {}, label: "custom" };
  const made = await createMachineDesktop({ createDesktop: () => custom });
  made.desktop.label.toUpperCase();
  // @ts-expect-error A custom desktop has exactly the capabilities it supplies.
  await made.desktop.openViewer();
}

it("types frames and openViewer as required only for the built-in machine desktop", () => {
  // Vitest normally transpiles without checking types, and the package excludes tests from tsc.
  const path = fileURLToPath(import.meta.url);
  const program = ts.createProgram([path], {
    strict: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022
  });
  const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(path));
  expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
});

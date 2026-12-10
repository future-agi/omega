// FullAccessToolkitOptions: `permissionController` and `permissionEnforcement` put a grant check
// inside the file and terminal tools; `enableViewImage` adds `view_image`.
import {
  createFullAccessAgentToolkit,
  InMemoryPermissionStore,
  LocalSandbox,
  PermissionController,
  type ToolExecutionContext
} from "@omega/core";

export async function main(root: string, context: Omit<ToolExecutionContext, "sandbox">) {
  const store = new InMemoryPermissionStore();
  const { registry, tools } = createFullAccessAgentToolkit({
    fullAccess: false,
    permissionController: new PermissionController(store), // (1)
    permissionEnforcement: { mode: "approval-required" }, // (2)
    enableViewImage: true // (3)
  });
  const run = { ...context, sandbox: new LocalSandbox({ mode: "local", root }) };
  const fileWrite = registry.get("file_write")!;
  const attempt = Promise.resolve(fileWrite.execute({ path: "report.md", content: "draft" }, run));
  const write = await attempt.then(() => "written", (error: Error) => error.message); // (4)
  const pending = await store.listRequests({ status: "pending" });
  return { write, pending, hasViewImage: tools.some((tool) => tool.name === "view_image") };
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.cwd(), {} as never));

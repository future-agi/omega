/** @module nav/help: the Help tab (spec 2.9, CR1, A4.4, amendment A4 E3). */
import { tab, under } from "./_lib.mjs";

export const HELP = tab("Help", [
  { title: "Overview", items: [{ page: "help/index", title: "Help" }] },
  {
    title: "Troubleshooting",
    items: under("help/troubleshooting/", [
      ["index", "Overview"],
      ...["install-and-build", "running-agents", "models-and-keys", "model-provider-errors", "tools-and-mcp", "memory"],
      ...["workflows-and-durable-runs", "societies-and-subagents", "evals-and-releases", "channels-and-gateway"],
      ...["sandbox-and-shell", "deploy", "diagnostics", "*"]
    ])
  },
  { title: "FAQ", items: [{ page: "help/faq", title: "FAQ" }, "help/get-help"] },
  { title: "Known issues", items: ["help/known-issues"] },
  { title: "Deprecations", items: ["help/deprecations"] },
  { title: "Changelog & versioning", items: ["help/whats-new", { page: "releases/1.17.6", title: "Omega 1.17.6 release notes" }, { page: "releases/1.17.5", title: "Omega 1.17.5 release notes" }, { page: "releases/1.17.4", title: "Omega 1.17.4 release notes" }, { page: "releases/1.17.3", title: "Omega 1.17.3 release notes" }, { page: "releases/1.17.2", title: "Omega 1.17.2 release notes" }, { page: "releases/1.17.1", title: "Omega 1.17.1 release notes" }, { page: "releases/1.17.0", title: "Omega 1.17.0 release notes" }, { page: "releases/1.16.0", title: "Omega 1.16.0 release notes" }, { page: "releases/1.15.3", title: "Omega 1.15.3 release notes" }, { page: "releases/1.15.2", title: "Omega 1.15.2 release notes" }, { page: "releases/1.15.1", title: "Omega 1.15.1 release notes" }, { page: "releases/1.15.0", title: "Omega 1.15.0 release notes" }, { page: "releases/1.14.6", title: "Omega 1.14.6 release notes" }, { page: "releases/1.14.5", title: "Omega 1.14.5 release notes" }, { page: "releases/1.14.4", title: "Omega 1.14.4 release notes" }, { page: "releases/1.14.3", title: "Omega 1.14.3 release notes" }, { page: "releases/1.14.2", title: "Omega 1.14.2 release notes" }, { page: "releases/1.14.1", title: "Omega 1.14.1 release notes" }, { page: "releases/1.14.0", title: "Omega 1.14.0 release notes" }, { page: "releases/1.13.2", title: "Omega 1.13.2 release notes" }, { page: "releases/1.13.1", title: "Omega 1.13.1 release notes" }, { page: "releases/1.13.0", title: "Omega 1.13.0 release notes" }, { page: "releases/1.12.3", title: "Omega 1.12.3 release notes" }, { page: "releases/1.12.2", title: "Omega 1.12.2 release notes" }, { page: "releases/1.12.1", title: "Omega 1.12.1 release notes" }, { page: "releases/1.12.0", title: "Omega 1.12.0 release notes" }, { page: "releases/1.11.0", title: "Omega 1.11.0 release notes" }, { page: "releases/1.10.1", title: "Omega 1.10.1 release notes" }, { page: "releases/1.10.0", title: "Omega 1.10.0 release notes" }, { page: "releases/1.9.3", title: "Omega 1.9.3 release notes" }, { page: "releases/1.9.2", title: "Omega 1.9.2 release notes" }, { page: "releases/1.9.1", title: "Omega 1.9.1 release notes" }, { page: "releases/1.9.0", title: "Omega 1.9.0 release notes" }, { page: "releases/1.8.3", title: "Omega 1.8.3 release notes" }, { page: "releases/1.8.2", title: "Omega 1.8.2 release notes" }, { page: "releases/1.8.1", title: "Omega 1.8.1 release notes" }, { page: "releases/1.8.0", title: "Omega 1.8.0 release notes" }, { page: "releases/1.7.0", title: "Omega 1.7.0 release notes" }, { page: "releases/1.6.0", title: "Omega 1.6.0 release notes" }, { page: "releases/1.5.0", title: "Omega 1.5.0 release notes" }, { page: "releases/1.4.1", title: "Omega 1.4.1 release notes" }, { page: "releases/1.0.1", title: "Omega 1.0.1 release notes" }, { page: "releases/1.0.0", title: "Omega 1.0.0 release notes" }, "help/changelog", "help/versioning", "help/upgrading", "help/*"] },
  { title: "Background", items: ["help/background/*"] },
  {
    title: "Contributing",
    items: [
      { page: "contributing/index", title: "Contributing" },
      { page: "contributing/architecture", title: "Architecture" },
      { page: "contributing/open-core-boundary", title: "Open-core boundary" },
      { page: "contributing/security", title: "Security policy" },
      { title: "Decision records", items: ["contributing/adr/*"] },
      ...under("contributing/", ["writing-docs", "build-an-integration", "docs-quality"]),
      { page: "contributing/docs-site", title: "This docs site" },
      "contributing/*"
    ]
  }
]);

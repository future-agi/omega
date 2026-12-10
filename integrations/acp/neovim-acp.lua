-- Drop-in Neovim ACP adapter configuration for Omega
return {
  acp = {
    omega = {
      name = "Omega",
      command = { "node", vim.fn.expand("~/omega/integrations/acp/omega-acp.mjs") },
      protocol = "acp",
      transport = "stdio",
      capabilities = {
        streaming = true,
        diffs = true,
        permissions = true,
      },
    },
  },
}

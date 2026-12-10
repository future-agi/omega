"""Real SDK export reached through an explicit bridge, not automatic activation."""
from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient

client = ClaudeSDKClient(options=ClaudeAgentOptions(
    model="claude-opus-5-5",
    tools=[],
    setting_sources=[],
))

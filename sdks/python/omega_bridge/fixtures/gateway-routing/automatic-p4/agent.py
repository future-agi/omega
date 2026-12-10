"""Real Claude Agent SDK; deployment configuration supplies the model URL and key.

No options.env override: this fixture must exercise the selected child environment.
Importing creates a client without connecting; only a served run calls the model.
"""
from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient

client = ClaudeSDKClient(options=ClaudeAgentOptions(
    model="claude-opus-5-5",
    tools=[],
    setting_sources=[],
))

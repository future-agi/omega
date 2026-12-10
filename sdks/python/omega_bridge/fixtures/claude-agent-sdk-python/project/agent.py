"""Native Claude Agent SDK project; importing constructs but does not connect.

The runner supplies an isolated HOME/config and localhost model gateway.
No credentials, transport replacement, or runner-specific wrapper lives here.
"""

from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient

client = ClaudeSDKClient(
    options=ClaudeAgentOptions(
        model="claude-opus-5-5",
        tools=[],
        setting_sources=[],
        env={"ANTHROPIC_BASE_URL": "http://127.0.0.1:8765"},
    )
)

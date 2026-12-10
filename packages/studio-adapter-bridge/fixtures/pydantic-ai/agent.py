"""A support agent written with Pydantic AI, as its own docs write one. Nothing here knows about Omega."""
from pydantic_ai import Agent

agent = Agent(
    "anthropic:claude-sonnet-4-5",
    instructions="You are a support agent. Be concise: answer in one sentence.",
    defer_model_check=True,
)

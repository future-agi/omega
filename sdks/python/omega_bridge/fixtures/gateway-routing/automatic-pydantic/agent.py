"""Real Pydantic AI/OpenAI client; no provider, HTTP transport or model substitute.

Defer credential lookup until a run: the automatic discovery probe intentionally
starts without application credentials. OpenAIProvider uses OPENAI_BASE_URL.
"""
from pydantic_ai import Agent

agent = Agent("openai-chat:gateway-fixture", defer_model_check=True, retries=0)

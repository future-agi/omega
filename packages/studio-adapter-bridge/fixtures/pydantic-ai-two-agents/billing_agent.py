"""A second agent whose import fails: it needs a package the image does not install (local C8)."""
from pydantic_ai import Agent

import missing_billing_sdk  # noqa: F401  (not installed: ModuleNotFoundError at import)

agent = Agent("anthropic:claude-sonnet-4-5", instructions="You handle billing questions.", defer_model_check=True)

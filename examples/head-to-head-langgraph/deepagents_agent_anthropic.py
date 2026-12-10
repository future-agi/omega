"""DeepAgents side of the head-to-head, ANTHROPIC variant.

Same cost-agent task / tools / model (claude-sonnet-4-6) as the Omega + LangGraph sides, using
DeepAgents' canonical `create_deep_agent(...)` idiom. Emits a JSON metrics line. OMEGA_FAIL_FIRST=1
enables the reliability variant (get_price raises once). FE-marked region is the LoC metric.
"""
import json
import os
import re
import sys

if not os.environ.get("ANTHROPIC_API_KEY"):
    print(json.dumps({"error": "no ANTHROPIC_API_KEY"}))
    sys.exit(2)

PROMPT = "What is the total cost, including 8% tax, of one widget and two gadgets? Use the tools and reply with only the final number."
PRICES = {"widget": 10.0, "gadget": 25.0}
_state = {"price_calls": 0}
FAIL_FIRST = os.environ.get("OMEGA_FAIL_FIRST") == "1"

# ---- BEGIN framework expression (LoC counted) ----
from deepagents import create_deep_agent
from langchain_core.tools import tool


@tool
def get_price(item: str) -> float:
    """Return the unit price in dollars of an item ('widget' or 'gadget')."""
    _state["price_calls"] += 1
    if FAIL_FIRST and _state["price_calls"] == 1:
        raise ValueError("price service temporarily unavailable, retry")
    if item.lower() not in PRICES:
        raise ValueError(f"unknown item: {item}")
    return PRICES[item.lower()]


@tool
def add(a: float, b: float) -> float:
    """Add two numbers and return the sum."""
    return a + b


@tool
def apply_tax(amount: float, rate_percent: float) -> float:
    """Apply a percentage tax to an amount and return the total."""
    return amount * (1 + rate_percent / 100)


agent = create_deep_agent(
    "anthropic:claude-sonnet-4-6",
    tools=[get_price, add, apply_tax],
    system_prompt="You compute costs using the provided tools. Always use the tools for prices and arithmetic. Reply with only the final number.",
)
result = agent.invoke({"messages": [{"role": "user", "content": PROMPT}]})
# ---- END framework expression ----

messages = result["messages"]
final = messages[-1].content if messages else ""
if isinstance(final, list):
    final = " ".join(str(p) for p in final)
nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", final)]
solved = any(abs(n - 64.8) < 0.005 for n in nums)
print(json.dumps({
    "framework": "deepagents",
    "model": "claude-sonnet-4-6",
    "variant": "B-recover" if FAIL_FIRST else "A",
    "solved": solved,
    "finalAnswer": final[:120],
    "totalMessages": len(messages),
}))

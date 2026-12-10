"""LangGraph side of the head-to-head, ANTHROPIC variant (see experiments/head-to-head-langgraph/README.md).

Identical to langgraph_agent.py but runs on Anthropic (claude-sonnet-4-6) so it can be compared
apples-to-apples with the Omega side on the SAME frontier model. Uses LangGraph/LangChain's canonical
prebuilt `create_agent` idiom. Emits a JSON metrics line. OMEGA_FAIL_FIRST=1 enables the reliability
variant (get_price raises once). Region between the FE markers is what the LoC metric counts.
Run with the langgraph venv python; needs ANTHROPIC_API_KEY in env.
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
from langchain.agents import create_agent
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


agent = create_agent(
    "anthropic:claude-sonnet-4-6",
    tools=[get_price, add, apply_tax],
    system_prompt="You compute costs using the provided tools. Always use the tools for prices and arithmetic. Reply with only the final number.",
)
result = agent.invoke({"messages": [{"role": "user", "content": PROMPT}]})
# ---- END framework expression ----

messages = result["messages"]
ai_messages = [m for m in messages if m.__class__.__name__ == "AIMessage"]
final = messages[-1].content if messages else ""
if isinstance(final, list):
    final = " ".join(str(p) for p in final)
in_tok = sum((getattr(m, "usage_metadata", None) or {}).get("input_tokens", 0) for m in ai_messages)
out_tok = sum((getattr(m, "usage_metadata", None) or {}).get("output_tokens", 0) for m in ai_messages)
nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", final)]
solved = any(abs(n - 64.8) < 0.005 for n in nums)
print(json.dumps({
    "framework": "langgraph",
    "model": "claude-sonnet-4-6",
    "variant": "B-recover" if FAIL_FIRST else "A",
    "solved": solved,
    "finalAnswer": final[:120],
    "modelCalls": len(ai_messages),
    "priceToolCalls": _state["price_calls"],
    "totalMessages": len(messages),
    "tokens": {"input": in_tok, "output": out_tok},
}))

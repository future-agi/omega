"""LangGraph side of the MULTI-AGENT (sequential pipeline) head-to-head.

planner -> solver(tools) -> verifier, same task / model (gpt-4o-mini) / tools as the Omega
side. Uses LangGraph's most concise sequential idiom: StateGraph(...).add_sequence([...]) with
create_agent nodes. Emits a JSON metrics line. FE-marked region is what the LoC metric counts.
"""
import json
import os
import re
import sys
from pathlib import Path

_envp = os.environ.get("OMEGA_ENV_FILE")
if _envp:
    _envp = Path(_envp).expanduser().resolve()
    for line in _envp.read_text().splitlines():
        m = re.match(r"^([A-Za-z0-9_]+)=(.*)$", line.strip())
        if m and os.environ.get(m.group(1)) is None:
            os.environ[m.group(1)] = m.group(2).strip("\"'")
if not os.environ.get("OPENAI_API_KEY"):
    print(json.dumps({"error": "no OPENAI_API_KEY"}))
    sys.exit(2)

PROMPT = "A widget and two gadgets are purchased, with 8% sales tax on the subtotal. What is the total cost?"

# ---- BEGIN framework expression (LoC counted) ----
from langchain.agents import create_agent
from langchain_core.tools import tool
from langgraph.graph import StateGraph, START, MessagesState


@tool
def get_price(item: str) -> float:
    """Return the unit price in dollars of an item ('widget' or 'gadget')."""
    return {"widget": 10.0, "gadget": 25.0}[item.lower()]


@tool
def add(a: float, b: float) -> float:
    """Add two numbers and return the sum."""
    return a + b


@tool
def apply_tax(amount: float, rate_percent: float) -> float:
    """Apply a percentage tax to an amount and return the total."""
    return amount * (1 + rate_percent / 100)


planner = create_agent("openai:gpt-4o-mini", tools=[], system_prompt="Break the purchasing question into explicit arithmetic steps (which prices to fetch, what to add, what tax to apply). Output the plan only.")
solver = create_agent("openai:gpt-4o-mini", tools=[get_price, add, apply_tax], system_prompt="Follow the plan. Use get_price, add, and apply_tax to compute the total. State the computed total.")
verifier = create_agent("openai:gpt-4o-mini", tools=[], system_prompt="Check the solver's arithmetic and reply with ONLY the final total as a number.")


def planner_node(state: MessagesState) -> dict:
    return {"messages": [planner.invoke({"messages": state["messages"]})["messages"][-1]]}


def solver_node(state: MessagesState) -> dict:
    return {"messages": [solver.invoke({"messages": state["messages"]})["messages"][-1]]}


def verifier_node(state: MessagesState) -> dict:
    return {"messages": [verifier.invoke({"messages": state["messages"]})["messages"][-1]]}


graph = StateGraph(MessagesState).add_sequence([planner_node, solver_node, verifier_node])
graph.add_edge(START, "planner_node")
app = graph.compile()
result = app.invoke({"messages": [{"role": "user", "content": PROMPT}]})
# ---- END framework expression ----

final = result["messages"][-1].content
if isinstance(final, list):
    final = " ".join(str(p) for p in final)
nums = [float(x) for x in re.findall(r"\d+(?:\.\d+)?", final)]
solved = any(abs(n - 64.8) < 0.005 for n in nums)
print(json.dumps({"framework": "langgraph", "topology": "sequential", "solved": solved, "finalAnswer": final[:120]}))

"""Small LangGraph graphs without a key: straight, loop, fails, slow, asks, nested, and one whose node is called agent."""
import time
from typing import Annotated, TypedDict
from operator import add
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, AnyMessage, HumanMessage
from langgraph.graph import END, START, StateGraph
from langgraph.graph.message import add_messages
from langgraph.types import Send, interrupt


class State(TypedDict, total=False):
    claim: str
    kind: str
    cost: int
    round: int
    answer: str
    notes: Annotated[list, add]


def model(text):
    return GenericFakeChatModel(messages=iter([AIMessage(content=text)] * 50))


def classify(state):
    said = model("water damage").invoke([HumanMessage(content=f"Classify {state.get('claim')}")])
    return {"kind": said.content, "notes": ["classified"]}


def lookup(state):
    time.sleep(0.2)
    return {"notes": [f"policy for {state['kind']}"]}


def estimate(state):
    return {"cost": 420, "notes": ["estimated"]}


def finish(state):
    return {"answer": f"{state.get('claim')}: {state.get('kind')}, {state.get('cost')} euros"}


def build(edges, **nodes):
    graph = StateGraph(State)
    for name, step in nodes.items():
        graph.add_node(name, step)
    for source, target in edges:
        graph.add_edge(source, target)
    return graph


straight = build([(START, "classify"), ("classify", "lookup"), ("classify", "estimate"), ("lookup", "finish"), ("estimate", "finish"), ("finish", END)],
                 classify=classify, lookup=lookup, estimate=estimate, finish=finish).compile()


def draft(state):
    return {"round": state.get("round", 0) + 1, "notes": [f"draft {state.get('round', 0) + 1}"]}


def check(state):
    return {"notes": [f"checked {state['round']}"]}


_loop = build([(START, "draft"), ("draft", "check")], draft=draft, check=check, finish=finish)
_loop.add_conditional_edges("check", lambda s: "finish" if s["round"] >= 3 else "draft", ["draft", "finish"])
_loop.add_edge("finish", END)
loop = _loop.compile()


def boom(state):
    raise ValueError("The policy service answered 503 for claim " + str(state.get("claim")))


fails = build([(START, "classify"), ("classify", "boom"), ("boom", "finish"), ("finish", END)], classify=classify, boom=boom, finish=finish).compile()


def wait_short(state):
    time.sleep(6)
    return {"notes": ["waited"]}


# A loop, and then a step that takes a while: a pass can be opened while the run goes on.
_slow_loop = build([(START, "draft"), ("draft", "check")], draft=draft, check=check, wait_short=wait_short)
_slow_loop.add_conditional_edges("check", lambda s: "wait_short" if s["round"] >= 2 else "draft", ["draft", "wait_short"])
_slow_loop.add_edge("wait_short", END)
slow_loop = _slow_loop.compile()


def wait_long(state):
    time.sleep(25)
    return {"notes": ["waited"]}


slow = build([(START, "classify"), ("classify", "wait_long"), ("wait_long", "finish"), ("finish", END)], classify=classify, wait_long=wait_long, finish=finish).compile()


def approve(state):
    said = interrupt({"question": "Pay 420 euros?"})
    return {"notes": [f"person said {said}"]}


asks = build([(START, "classify"), ("classify", "approve"), ("approve", "finish"), ("finish", END)], classify=classify, approve=approve, finish=finish).compile()

inner = build([(START, "lookup"), ("lookup", "estimate"), ("estimate", END)], lookup=lookup, estimate=estimate).compile()
nested = build([(START, "classify"), ("classify", "costs"), ("costs", "finish"), ("finish", END)], classify=classify, costs=inner, finish=finish).compile()


class Offer(TypedDict, total=False):
    price: int
    discount: int
    said: str


# An offer that a person says yes to, inside a graph of its own; what it costs is worked out after the answer.
def set_price(state):
    return {"price": 1000, "discount": 0}


def ask_manager(state):
    return {"said": str(interrupt({"question": f"Offer {state['price']} minus {state['discount']}?"}))}


def work_out(state):
    return {"price": state["price"] - state["discount"]}


class Quote(TypedDict, total=False):
    claim: str
    price: int
    said: str


_offer = StateGraph(Offer)
_offer.add_node("set_price", set_price)
_offer.add_node("ask_manager", ask_manager)
_offer.add_node("work_out", work_out)
_offer.add_edge(START, "set_price")
_offer.add_edge("set_price", "ask_manager")
_offer.add_edge("ask_manager", "work_out")
_offer.add_edge("work_out", END)
_quote = StateGraph(Quote)
_quote.add_node("offer", _offer.compile())
_quote.add_edge(START, "offer")
_quote.add_edge("offer", END)
nested_ask = _quote.compile()


class Part(TypedDict):
    room: str


def split(state):
    return {"notes": ["split"]}


def inspect(state):
    # The first one sent is the last one done.
    time.sleep({"kitchen": 0.4, "hall": 0.3, "cellar": 0.2, "attic": 0.1}[state["room"]])
    return {"notes": [f"{state['room']} inspected"]}


_fan_out = build([(START, "split"), ("inspect", "finish"), ("finish", END)], split=split, inspect=inspect, finish=finish)
_fan_out.add_conditional_edges("split", lambda s: [Send("inspect", {"room": room}) for room in ("kitchen", "hall", "cellar", "attic")], ["inspect"])
fan_out = _fan_out.compile()


def ask_in_attic(state):
    if state["room"] != "attic":
        return inspect(state)
    return {"notes": [f"attic: {interrupt({'question': 'Is the attic open?'})}"]}


# Several at once, one of which asks: after the answer only that one runs again.
_fan_ask = build([(START, "split"), ("inspect", "finish"), ("finish", END)], split=split, inspect=ask_in_attic, finish=finish)
_fan_ask.add_conditional_edges("split", lambda s: [Send("inspect", {"room": room}) for room in ("kitchen", "hall", "attic")], ["inspect"])
fan_ask = _fan_ask.compile()


def no_policy(state):
    time.sleep(0.2)
    raise ValueError("The policy service answered 503")


def wait_longer(state):
    time.sleep(3)
    return {"notes": ["waited"]}


# One step fails while another still runs.
two_ways = build([(START, "classify"), ("classify", "waits"), ("classify", "breaks"), ("waits", "finish"), ("breaks", "finish"), ("finish", END)],
                 classify=classify, waits=wait_longer, breaks=no_policy, finish=finish).compile()


def break_in_hall(state):
    if state["room"] == "hall":
        return no_policy(state)
    if state["room"] == "attic":
        return wait_longer(state)
    return inspect(state)


# Several runs of one step at once, one of which fails: the server has one time for all of them.
fan_break = build([(START, "split"), ("inspect", "finish"), ("finish", END)], split=split, inspect=break_in_hall, finish=finish)
fan_break.add_conditional_edges("split", lambda s: [Send("inspect", {"room": room}) for room in ("kitchen", "hall", "attic")], ["inspect"])
fan_break = fan_break.compile()


def long_report(state):
    return {"answer": "page " * 60_000}


long_value = build([(START, "long_report"), ("long_report", "estimate"), ("estimate", END)], long_report=long_report, estimate=estimate).compile()


# A loop whose second pass makes a page too long to be stored, in a state that the steps after it are given and give on.
def write_page(state):
    turn = state.get("round", 0) + 1
    return {"round": turn, "answer": "page " * 60_000 if turn == 2 else f"page {turn}"}


def read_page(state):
    return {"cost": state["round"], "answer": state["answer"]}


_long_pass = build([(START, "write"), ("write", "read")], write=write_page, read=read_page)
_long_pass.add_conditional_edges("read", lambda s: END if s["round"] >= 3 else "write", ["write", END])
long_pass = _long_pass.compile()


class Chat(TypedDict):
    messages: Annotated[list[AnyMessage], add_messages]


def answer(state):
    return {"messages": [model("The refund was sent.").invoke(state["messages"])]}


def polish(state):
    return {"messages": [AIMessage(content="The refund was sent on Friday.")]}


_chat = StateGraph(Chat)
_chat.add_node("agent", answer)
_chat.add_node("polish", polish)
_chat.add_edge(START, "agent")
_chat.add_edge("agent", "polish")
_chat.add_edge("polish", END)
named_agent = _chat.compile()

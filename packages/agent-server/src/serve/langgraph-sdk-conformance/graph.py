"""The graphs the SDK conformance suite runs: plain LangGraph, no Omega code."""
import asyncio
import operator
from typing import Annotated, TypedDict

from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage
from langgraph.config import get_stream_writer
from langgraph.graph import END, START, StateGraph, add_messages
from langgraph.types import interrupt


class State(TypedDict):
    steps: Annotated[list[str], operator.add]
    note: str
    messages: Annotated[list, add_messages]


def before(state: State):
    get_stream_writer()({"custom": "before"})
    return {"steps": ["before"]}


def inner(state: State):
    return {"steps": ["inner"]}


def speak(state: State):
    reply = GenericFakeChatModel(messages=iter([AIMessage(content="hello from the model")])).invoke("hi")
    return {"steps": ["speak"], "messages": [reply]}


def ask(state: State):
    answer = interrupt({"question": "Approve?"})
    return {"steps": ["ask:" + str(answer)]}


def finish(state: State):
    return {"steps": ["finish"]}


async def nap(state: State):
    await asyncio.sleep(2.5)
    return {"steps": ["nap"]}


sub_builder = StateGraph(State)
sub_builder.add_node("inner", inner)
sub_builder.add_edge(START, "inner")
sub_builder.add_edge("inner", END)

agent_builder = StateGraph(State)
agent_builder.add_node("before", before)
agent_builder.add_node("sub", sub_builder.compile())
agent_builder.add_node("speak", speak)
agent_builder.add_node("ask", ask)
agent_builder.add_node("finish", finish)
agent_builder.add_edge(START, "before")
agent_builder.add_edge("before", "sub")
agent_builder.add_edge("sub", "speak")
agent_builder.add_edge("speak", "ask")
agent_builder.add_edge("ask", "finish")
agent_builder.add_edge("finish", END)
agent = agent_builder.compile()

plain_builder = StateGraph(State)
plain_builder.add_node("before", before)
plain_builder.add_node("finish", finish)
plain_builder.add_edge(START, "before")
plain_builder.add_edge("before", "finish")
plain_builder.add_edge("finish", END)
plain = plain_builder.compile()

slow_builder = StateGraph(State)
slow_builder.add_node("nap", nap)
slow_builder.add_edge(START, "nap")
slow_builder.add_edge("nap", END)
slow = slow_builder.compile()

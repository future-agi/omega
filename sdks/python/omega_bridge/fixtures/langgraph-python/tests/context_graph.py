"""Provider-free real LangGraph fixture; nodes read Runtime.context, not configurable."""
from pathlib import Path
from typing import Literal
from typing_extensions import NotRequired, TypedDict
from langchain_core.runnables import RunnableConfig
from langgraph.graph import StateGraph
from langgraph.runtime import Runtime


class Nested(TypedDict):
    value: str


class Context(TypedDict):
    label: Literal["A", "B"]
    optional: NotRequired[str]
    thread_id: NotRequired[str]
    nested: NotRequired[Nested]


class State(TypedDict, total=False):
    ping: str
    label: str
    context: dict | None
    host_thread: str
    count: int


def node(state: State, runtime: Runtime[Context], config: RunnableConfig) -> State:
    # A side-effect marker proves malformed/invalid requests did not execute this node.
    with Path("node-calls").open("a") as marker:
        marker.write("called\n")
    context = runtime.context
    return {"label": "ABSENT" if context is None else context.get("label", "EMPTY"),
            "context": context, "host_thread": config["configurable"]["thread_id"],
            "count": state.get("count", 0) + 1}


graph = (StateGraph(State, context_schema=Context).add_node("read_context", node)
         .set_entry_point("read_context").set_finish_point("read_context").compile())
plain = (StateGraph(State).add_node("read_context", node)
         .set_entry_point("read_context").set_finish_point("read_context").compile())

# A historical checkpoint before read_context has two downstream root checkpoints.
# Only node() reads runtime.context / writes the existing execution marker.
replay_graph = (StateGraph(State, context_schema=Context)
                .add_node("prepare", lambda state: {"ping": state.get("ping", "")})
                .add_node("read_context", node)
                .add_node("finish", lambda state: {"ping": state.get("ping", "")})
                .add_edge("prepare", "read_context").add_edge("read_context", "finish")
                .set_entry_point("prepare").set_finish_point("finish").compile())


def invoke(request):
    """Explicit callable compatibility control: extension fields still belong to the callable."""
    return request

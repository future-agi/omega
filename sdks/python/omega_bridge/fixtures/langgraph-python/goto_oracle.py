"""LangGraph 1.2.22 oracle for a native goto: node runs, interrupts, final state and pending interrupts, per graph, mode and resume form.
A "run" is a node entry (an interrupted ask counts). Counts are taken after the first interrupt. Checkpointer: InMemorySaver. No model, no network.
A join is a list edge (post waits for all its sources since its last run)."""
import json, operator
from typing import Annotated, TypedDict
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt

RUNS: list[str] = []

class S(TypedDict, total=False):
    log: Annotated[list, operator.add]
    n: int

def plain(name):
    def node(state):
        RUNS.append(name)
        return {"log": [name]}
    node.__name__ = name
    return node

def asking(name):
    def node(state):
        RUNS.append(name)
        value = interrupt({"asked": name})
        return {"log": [f"{name}={value}"]}
    node.__name__ = name
    return node

def sub_graph():
    def inner():
        sg = StateGraph(S)
        sg.add_node("sx", plain("sx"))
        sg.add_edge(START, "sx")
        sg.add_edge("sx", END)
        return sg.compile()
    return inner

def make(name, saver):
    if name == "loop":
        g = StateGraph(S)
        g.add_node("input", plain("input")); g.add_node("body", plain("body")); g.add_node("ask", asking("ask"))
        def gate(state):
            RUNS.append("gate"); return {"log": ["gate"], "n": state.get("n", 0) + 1}
        g.add_node("gate", gate)
        g.add_edge(START, "input"); g.add_edge("input", "body"); g.add_edge("body", "ask"); g.add_edge("ask", "gate")
        g.add_conditional_edges("gate", lambda s: "body" if s.get("n", 0) < 3 else END, ["body", END])
        return g.compile(checkpointer=saver)
    if name == "d1":
        # input > body > ask (a wait) > gate > out, a loop edge gate > body taken until three passes are spent, and a second branch body > b2 > gate.
        # gate is a join of ask and b2 (a list edge), as a native node with two incoming edges is. Passes are counted the way native counts them,
        # per node and pass: a pass starts when body runs, gate belongs to the pass of the body runs so far and takes the loop edge while that
        # pass is below the third, so a run of gate that a goto adds does not spend a pass of its own.
        g = StateGraph(S)
        g.add_node("input", plain("input")); g.add_node("ask", asking("ask")); g.add_node("b2", plain("b2")); g.add_node("out", plain("out"))
        def body(state):
            RUNS.append("body"); return {"log": ["body"], "n": state.get("n", 0) + 1}
        g.add_node("body", body)
        def gate(state):
            RUNS.append("gate"); return {"log": ["gate"]}
        g.add_node("gate", gate)
        g.add_edge(START, "input"); g.add_edge("input", "body"); g.add_edge("body", "ask"); g.add_edge("body", "b2"); g.add_edge(["ask", "b2"], "gate")
        g.add_conditional_edges("gate", lambda s: "body" if s.get("n", 0) < 3 else "out", ["body", "out"])
        g.add_edge("out", END)
        return g.compile(checkpointer=saver)
    spec = SPECS[name]
    g = StateGraph(S)
    for node in spec["nodes"]:
        if node in spec.get("asks", ()): g.add_node(node, asking(node))
        elif node == "sub": g.add_node(node, sub_graph()())
        else: g.add_node(node, plain(node))
    g.add_edge(START, "input")
    for edge in spec["edges"]:
        g.add_edge(*edge) if not isinstance(edge[0], list) else g.add_edge(edge[0], edge[1])
    g.add_edge(spec["end"], END)
    return g.compile(checkpointer=saver)

SPECS = {
  "join":  {"nodes": ["input", "pre", "d", "ask", "b", "c", "post"], "asks": ["ask"], "end": "post",
            "edges": [("input", "pre"), ("input", "d"), ("pre", "ask"), ("ask", "b"), ("ask", "c"), (["b", "c", "d"], "post")], "gotos": ["pre", "d", "b", "post"]},
  "chain": {"nodes": ["input", "a", "bb", "c", "ask", "e"], "asks": ["ask"], "end": "e",
            "edges": [("input", "a"), ("a", "bb"), ("bb", "c"), ("c", "ask"), ("ask", "e")], "gotos": ["a", "bb", "c"]},
  "sub":   {"nodes": ["input", "pre", "ask", "post", "sub"], "asks": ["ask"], "end": "post",
            "edges": [("input", "pre"), ("input", "sub"), ("pre", "ask"), (["ask", "sub"], "post")], "gotos": ["pre", "sub"]},
  "seq":   {"nodes": ["input", "w", "ask", "post"], "asks": ["w", "ask"], "end": "post",
            "edges": [("input", "w"), ("w", "ask"), ("ask", "post")], "gotos": ["w"], "setup": ["w1"]},
  "tail":  {"nodes": ["input", "pre", "ask", "post", "fin", "done"], "asks": ["ask", "fin"], "end": "done",
            "edges": [("input", "pre"), ("pre", "ask"), ("ask", "post"), ("post", "fin"), ("fin", "done")], "gotos": ["pre", "post", "fin"]},
  "loop":  {"gotos": ["body", "gate"]},
  "d1":    {"gotos": ["body", "gate", "b2"]},
  # j2x: x is fed by two separate edges, which LangGraph reads as an OR trigger (x runs when either source has), where a native node with two
  # incoming edges is a join (it waits for both).
  "j2x":   {"nodes": ["input", "a", "g", "ask", "x"], "asks": ["ask"], "end": "x",
            "edges": [("input", "a"), ("input", "g"), ("g", "ask"), ("a", "x"), ("ask", "x")], "gotos": ["a"]},
  # earlier graphs. stag: a join whose sources arrive in different steps. fan: a node that ran beside the wait. fanjoin: a fan-out source and a join.
  # twowaits: two waits fed by one node. Rows for them go through `sequence` (a list of commands).
  "stag":  {"nodes": ["input", "a", "b", "b2", "post", "ask", "e"], "asks": ["ask"], "end": "e",
            "edges": [("input", "a"), ("input", "b"), ("b", "b2"), (["a", "b2"], "post"), ("post", "ask"), ("ask", "e")], "gotos": ["a", "b"]},
  "fan":   {"nodes": ["input", "f", "ask", "b", "c", "d"], "asks": ["ask"], "end": "d",
            "edges": [("input", "f"), ("f", "ask"), ("f", "b"), ("b", "c"), ("ask", "d")], "gotos": ["b"]},
  "fanjoin": {"nodes": ["input", "f", "a", "b", "ask", "z", "fin"], "asks": ["ask"], "end": "fin",
            "edges": [("input", "f"), ("f", "a"), ("f", "b"), ("a", "ask"), (["b", "ask"], "z"), ("z", "fin")], "gotos": ["z", "f"]},
  # Graphs for a goto beside a wait. ws: a wait feeding b, then post. down: a wait feeding a chain b > c > e.
  "ws":    {"nodes": ["input", "a", "ask", "b", "post"], "asks": ["ask"], "end": "post",
            "edges": [("input", "a"), ("a", "ask"), ("ask", "b"), ("b", "post")], "gotos": ["b"]},
  "down":  {"nodes": ["input", "a", "ask", "b", "c", "e"], "asks": ["ask"], "end": "e",
            "edges": [("input", "a"), ("a", "ask"), ("ask", "b"), ("b", "c"), ("c", "e")], "gotos": ["b", "c"]},
  # Graphs for a goto beside a second wait. rw2: a wait feeding b, then a second wait w2, then e. rw: b feeds c and w2, which join at e.
  "rw2":   {"nodes": ["input", "a", "ask", "b", "w2", "e"], "asks": ["ask", "w2"], "end": "e",
            "edges": [("input", "a"), ("a", "ask"), ("ask", "b"), ("b", "w2"), ("w2", "e")], "gotos": ["b"]},
  "rw":    {"nodes": ["input", "a", "ask", "b", "c", "w2", "e"], "asks": ["ask", "w2"], "end": "e",
            "edges": [("input", "a"), ("a", "ask"), ("ask", "b"), ("b", "c"), ("b", "w2"), (["c", "w2"], "e")], "gotos": ["b"]},
  # rj: a wait feeding j and k, which join at e.
  "rj":    {"nodes": ["input", "a", "ask", "j", "k", "e"], "asks": ["ask"], "end": "e",
            "edges": [("input", "a"), ("a", "ask"), ("ask", "j"), ("ask", "k"), (["j", "k"], "e")], "gotos": ["j", "k"]},
  "twowaits": {"nodes": ["input", "feed", "w1", "w2", "post"], "asks": ["w1", "w2"], "end": "post",
            "edges": [("input", "feed"), ("feed", "w1"), ("feed", "w2"), (["w1", "w2"], "post")], "gotos": ["feed"]},
}

def pending(graph, config):
    snap = graph.get_state(config)
    return {"next": sorted(snap.next), "tasks": sorted(task.name for task in snap.tasks),
            "interrupts": [(i.id[:8], i.value) for i in snap.interrupts], "values": snap.values}

def case(name, mode, goto, form):
    """mode: resume | resume+goto | goto.  form: bare (resume=V), dict (resume={interrupt_id: V}), none (no resume)."""
    graph = make(name, InMemorySaver())
    config = {"configurable": {"thread_id": f"{name}-{mode}-{goto}-{form}"}}
    RUNS.clear()
    graph.invoke({"log": []}, config)
    for answer in SPECS[name].get("setup", []):
        graph.invoke(Command(resume=answer), config)
    iid = graph.get_state(config).interrupts[0].id
    RUNS.clear()
    value = "ans"
    resume = {"bare": value, "dict": {iid: value}, "none": None}[form]
    if mode == "resume": command = Command(resume=resume) if form != "none" else None
    elif mode == "resume+goto": command = Command(resume=resume, goto=goto)
    else: command = Command(goto=goto)
    out = graph.invoke(command, config)
    counts = {}
    for n in RUNS: counts[n] = counts.get(n, 0) + 1
    return {"graph": name, "mode": mode, "goto": goto, "form": form, "runs": dict(sorted(counts.items())), "order": list(RUNS),
            "interrupts": [(i.id[:8], i.value) for i in (out.get("__interrupt__", []) if isinstance(out, dict) else [])],
            "final": pending(graph, config)}

def drain(name, mode, goto):
    """First call as the case says, then Command(resume=V) until nothing is pending. Total runs."""
    graph = make(name, InMemorySaver())
    config = {"configurable": {"thread_id": f"drain-{name}-{mode}-{goto}"}}
    graph.invoke({"log": []}, config)
    for answer in SPECS[name].get("setup", []):
        graph.invoke(Command(resume=answer), config)
    RUNS.clear()
    graph.invoke(Command(resume="ans", goto=goto) if mode == "resume+goto" else Command(resume="ans"), config)
    calls = 1
    while graph.get_state(config).interrupts and calls < 20:
        graph.invoke(Command(resume="ans"), config); calls += 1
    counts = {}
    for n in RUNS: counts[n] = counts.get(n, 0) + 1
    return {"drain": True, "graph": name, "mode": mode, "goto": goto, "calls": calls, "runs": dict(sorted(counts.items())), "final_log": graph.get_state(config).values.get("log")}

def sequence(name, commands):
    """commands: strings 'resume', 'goto:a', 'goto:a+b', 'resume+goto:a+b'. Runs all of them on one thread after the first interrupt; the node runs
    are totalled after the first interrupt; the answer is 'ans'. Returns the totals, the interrupts the last command reported and the pending ones."""
    graph = make(name, InMemorySaver())
    config = {"configurable": {"thread_id": f"seq-{name}-{'|'.join(commands)}"}}
    RUNS.clear()
    graph.invoke({"log": []}, config)
    for answer in SPECS[name].get("setup", []):
        graph.invoke(Command(resume=answer), config)
    first_runs = list(RUNS)
    RUNS.clear()
    last = None
    origin = graph.get_state(config).config
    for text in commands:
        if text == "fork:resume":
            # A fork at the checkpoint before the commands: a goto creates no checkpoint of its own, so the goto's work stays there.
            last = graph.invoke(Command(resume="ans"), origin)
            continue
        if text == "drain":
            # Answer whichever waits are pending, one id at a time, until none is.
            for _ in range(20):
                pend = graph.get_state(config).interrupts
                if not pend: break
                last = graph.invoke(Command(resume={pend[0].id: "ans"}), config)
            continue
        head = text.split(":", 1)[0].split("+")
        resume = any(part.split("@")[0] == "resume" for part in head)
        which = next((part.split("@")[1] for part in head if part.startswith("resume@")), None)
        goto = text.split(":", 1)[1].split("+") if ":" in text else None
        kwargs = {}
        if resume:
            if which is None: kwargs["resume"] = "ans"
            else:
                ids = {i.value["asked"]: i.id for i in graph.get_state(config).interrupts}
                kwargs["resume"] = {ids[which]: "ans"}
        if goto: kwargs["goto"] = goto if len(goto) > 1 else goto[0]
        last = graph.invoke(Command(**kwargs), config)
    counts = {}
    for n in RUNS: counts[n] = counts.get(n, 0) + 1
    asked = sorted({i.value["asked"] for i in (last.get("__interrupt__", []) if isinstance(last, dict) else [])})
    whole = {}
    for n in first_runs + list(RUNS): whole[n] = whole.get(n, 0) + 1
    return {"sequence": True, "graph": name, "commands": commands, "runs": dict(sorted(counts.items())), "runs_with_first": dict(sorted(whole.items())), "waiting": asked,
            "pending": sorted({i.value["asked"] for i in graph.get_state(config).interrupts})}

SEQUENCES = [
    ("stag", ["resume"]), ("stag", ["resume+goto:a+b"]), ("stag", ["goto:a", "goto:b", "resume"]),
    ("join", ["resume+goto:pre", "resume"]),
    ("j2x", ["resume"]), ("j2x", ["goto:a", "resume"]), ("j2x", ["resume+goto:a"]),
    ("fan", ["resume"]), ("fan", ["goto:b"]), ("fan", ["resume+goto:b"]),
    ("fanjoin", ["resume"]), ("fanjoin", ["resume+goto:z"]), ("fanjoin", ["goto:f"]), ("fanjoin", ["resume+goto:f"]),
    ("twowaits", ["resume@w1", "drain"]),
    ("twowaits", ["resume@w1", "goto:feed", "drain"]),
    ("twowaits", ["resume@w1", "resume@w2+goto:feed", "drain"]),
    # d1: the loop with a second branch into gate (see make), with the commands drained until nothing waits.
    ("d1", ["resume", "drain"]), ("d1", ["resume+goto:body", "drain"]), ("d1", ["goto:gate", "drain"]), ("d1", ["resume+goto:gate", "drain"]),
    ("d1", ["goto:b2", "drain"]), ("d1", ["resume+goto:b2", "drain"]), ("d1", ["goto:b2", "resume", "drain"]),
    ("d1", ["resume+goto:body+b2", "drain"]), ("d1", ["goto:body", "goto:b2", "resume", "drain"]),
    # a goto-only command, then the answer: the nodes the goto ran trigger their successors in the step that answers the wait.
    ("ws", ["goto:b", "resume"]), ("ws", ["goto:b", "drain"]), ("down", ["goto:c", "resume"]), ("down", ["goto:b", "resume", "drain"]),
    # a goto of a node that ran where the wait stopped runs nothing, also on the second and third goto-only command.
    ("fan", ["goto:b", "goto:b"]), ("fan", ["goto:b", "goto:b", "resume"]), ("fan", ["goto:b", "goto:b", "goto:b"]),
    ("d1", ["goto:gate", "goto:gate", "goto:gate", "drain"]), ("d1", ["goto:b2", "goto:b2", "drain"]),
    # where native and LangGraph still differ (workflow-goto-oracle-rows.test.ts, DIFFERENCES).
    ("fanjoin", ["goto:z", "drain"]), ("fan", ["goto:f", "drain"]), ("d1", ["resume", "resume+goto:body", "drain"]),
    ("j2x", ["goto:x", "drain"]), ("j2x", ["goto:g", "drain"]), ("j2x", ["resume+goto:g", "resume+goto:x", "drain"]),
    ("d1", ["goto:gate", "goto:gate", "drain"]), ("join", ["goto:pre", "goto:pre", "drain"]), ("stag", ["goto:post", "goto:b", "drain"]),
    # a goto-only command runs the carried ready nodes late; a second goto of a node de-dups; a ready successor that is a wait.
    ("down", ["goto:b", "goto:b"]), ("down", ["goto:b", "goto:b", "drain"]), ("down", ["goto:b", "goto:b", "resume"]),
    ("down", ["goto:b", "goto:c", "resume", "drain"]), ("down", ["goto:c", "goto:b", "resume", "drain"]),
    ("fanjoin", ["goto:z", "goto:z", "drain"]), ("fan", ["goto:f", "goto:f", "drain"]),
    ("rw2", ["goto:b", "drain"]), ("rw2", ["goto:b", "goto:b", "drain"]), ("rw", ["goto:b", "resume"]), ("rw", ["goto:b", "goto:b", "drain"]), ("rw", ["goto:b", "drain"]),
    # a second goto over HTTP (the four sequences of the studio test), and the goto-only fork.
    ("join", ["goto:pre", "goto:pre"]), ("join", ["goto:pre", "resume+goto:pre"]), ("join", ["goto:pre", "goto:d"]), ("join", ["resume+goto:pre", "goto:pre"]),
    ("ws", ["goto:b", "fork:resume"]),
    ("d1", ["goto:body", "goto:gate", "drain"]), ("d1", ["goto:gate", "goto:gate", "goto:gate"]),
    # a second goto alone then the answer; a join fed by two nodes of one wait; a fork at the checkpoint before a goto, on more graphs.
    ("join", ["goto:pre", "goto:pre", "resume"]), ("join", ["goto:pre", "goto:pre", "resume", "drain"]),
    ("rj", ["goto:k", "drain"]), ("rj", ["goto:j", "drain"]), ("rj", ["goto:k", "goto:j", "drain"]), ("rj", ["goto:k", "goto:j", "resume"]),
    ("d1", ["goto:gate", "fork:resume"]), ("d1", ["goto:gate", "fork:resume", "drain"]),
    ("down", ["goto:b", "fork:resume"]), ("down", ["goto:b", "fork:resume", "drain"]), ("down", ["goto:c", "fork:resume"]), ("down", ["goto:c", "fork:resume", "drain"]),
    ("rw", ["goto:b", "fork:resume"]), ("rw", ["goto:b", "fork:resume", "drain"]), ("rw2", ["goto:b", "fork:resume"]), ("rw2", ["goto:b", "fork:resume", "drain"]),
    ("fanjoin", ["goto:z", "fork:resume"]), ("fanjoin", ["goto:z", "fork:resume", "drain"]), ("fan", ["goto:f", "fork:resume"]), ("fan", ["goto:f", "fork:resume", "drain"]),
    ("rw2", ["resume", "goto:b", "goto:b", "drain"]),
]

TABLE_GRAPHS = ["join", "chain", "sub", "seq", "tail", "loop"]

def main():
    rows = []
    for name, spec in ((n, SPECS[n]) for n in TABLE_GRAPHS):
        for form in ("bare", "dict", "none"):
            rows.append(case(name, "resume", None, form))
            for goto in spec["gotos"]:
                rows.append(case(name, "resume+goto", goto, form))
        for goto in spec["gotos"]:
            rows.append(case(name, "goto", goto, "none"))
    for row in rows: print(json.dumps(row, default=str))
    for d in [drain("loop", "resume", None)] + [drain("loop", "resume+goto", g) for g in SPECS["loop"]["gotos"]]: print(json.dumps(d, default=str))
    for name, commands in SEQUENCES:
        print(json.dumps(sequence(name, commands), default=str))
    print()
    for row in rows:
        print(f'{row["graph"]:6} {row["mode"]:12} {str(row["goto"]):5} {row["form"]:5} runs={row["runs"]} waiting={row["final"]["next"]} interrupts={len(row["interrupts"])}')

if __name__ == "__main__":
    main()

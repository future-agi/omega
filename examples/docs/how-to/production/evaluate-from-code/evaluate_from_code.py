# Score your own function over examples with your own scoring functions, from code.
from omega_client import aevaluate, connect, evaluate


# A stand-in for a call to your own agent or model.
def answer(question):
    return {"2+2": "4", "3+3": "7"}.get(question, "unknown")


# An evaluator declares the arguments it wants: input, output, reference, example.
def exact_match(output, reference):
    return {"key": "exact_match", "score": 1 if output == reference else 0}


def score_local_examples():
    examples = [{"input": "2+2", "reference": "4"}, {"input": "3+3", "reference": "6"}]  # (1)
    run = evaluate(answer, examples, [exact_match], name="arithmetic")
    summary = run["summary"]
    mean = summary["scores"]["exact_match"]["mean"]
    failed_evaluators = len(summary["evaluatorErrors"])
    return (f"{run['name']}: {summary['total']} examples, {summary['failed']} failed, "
            f"{failed_evaluators} evaluators failed, exact_match mean {mean}")


def score_a_dataset(url, token):
    client = connect(url, token)
    run = evaluate(answer, "arithmetic", [exact_match], client=client, max_concurrency=2)  # (1)
    outputs = " ".join(f"{row['example']['id']}={row['output']}" for row in run["results"])
    return f"{run['summary']['total']} rows: {outputs}"


def start_and_wait(url, token, entry):
    client = connect(url, token)
    started = client.experiments.start({"dataset": "arithmetic", "entry": entry})  # (1)
    experiment = client.experiments.wait(started["id"], timeout=60)
    header = f"{experiment['id']} {experiment['status']} ({experiment['done']} of {experiment['total']} rows)"
    rows = [f"row {r['index']}: {r['status']}, output {r.get('output', 'none')}, score {none(r['score'])}"
            for r in experiment["results"]]  # (2)
    return "\n".join([header, *rows])


def none(value):
    return "none" if value is None else value

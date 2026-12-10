# Trace your own Python functions and an OpenAI-style client in process, with no server and no key.
import sys
from types import SimpleNamespace

from omega_client import FileTraceSink, InMemoryTraceSink, set_trace_sink, traced, wrap_openai


# A stand-in for `OpenAI()`: any object with chat.completions.create works.
def create(**body):
    message = {"role": "assistant", "content": "Order A-1042 has shipped."}
    return {
        "model": body["model"],
        "choices": [{"message": message, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 18, "completion_tokens": 6},
    }


stand_in = SimpleNamespace(
    api_key="placeholder-key-not-recorded",
    chat=SimpleNamespace(completions=SimpleNamespace(create=create)),
)
client = wrap_openai(stand_in)


@traced(name="answer", kind="chain")  # (1)
def answer(question):
    messages = [{"role": "user", "content": question}]
    reply = client.chat.completions.create(model="gpt-4o-mini", messages=messages)  # (2)
    return reply["choices"][0]["message"]["content"]


def main():
    sink = InMemoryTraceSink()
    set_trace_sink(sink)  # (1)
    print(answer("Where is order A-1042?"))
    span_ids = {event["data"]["spanId"] for event in sink.events}
    for event in sink.events:
        data = event["data"]
        indent = "  " if data.get("parentSpanId") in span_ids else ""
        attributes = data["attributes"]
        used = attributes.get("gen_ai.usage.input_tokens")
        out = attributes.get("gen_ai.usage.output_tokens")
        usage = "" if used is None else f" ({used} in, {out} out)"
        print(f"{indent}{data['name']} {data['status']}{usage}")
    set_trace_sink(None)


def write_to_file(path):
    set_trace_sink(FileTraceSink(path))  # (1)
    answer("Where is order A-1042?")
    set_trace_sink(None)


def read_from_file(path):
    for event in FileTraceSink(path).list():  # (2)
        print(event["data"]["name"], event["data"]["status"])


if __name__ == "__main__":
    if len(sys.argv) > 1:
        write_to_file(sys.argv[1])  # (1)
        read_from_file(sys.argv[1])
    else:
        main()

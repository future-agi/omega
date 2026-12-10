from omega_client import connect


def connect_to_deployment(url, token):
    client = connect(url, token, timeout=45)
    return client, client.entries()


def remember_on_thread(client, entry_id):
    thread = client.threads.create({"entryId": entry_id})
    first = client.runs.wait({"input": "remember blue"}, thread_id=thread["id"])
    second = client.runs.wait({"input": "recall color"}, thread_id=thread["id"])
    return thread, first, second, client.threads.state(thread["id"])


def read_reply(client, entry_id):
    stream = client.runs.stream(
        {"entry": entry_id, "input": "hello"},
        stream_mode=["messages", "updates", "values"],
    )
    try:
        yield from stream
    finally:
        stream.close()


def run_assistant(client, assistant_id, prompt):
    assistant = client.assistants.get(assistant_id)
    return client.runs.wait({
        "entry": assistant["entryId"], "preset": {"id": assistant_id}, "input": prompt,
    })


def answer_interrupt(client, interrupt_id, answer, idempotency_key):
    interrupt = client.interrupts.get(interrupt_id)
    if "answer" not in interrupt["decisions"]:
        raise ValueError("This interrupt does not accept an answer.")
    return client.interrupts.resolve(
        interrupt_id, {"decision": "answer", "answer": answer},
        background=True, idempotency_key=idempotency_key,
    )


def ask_deployed_agent(client, entry_id, prompt, run_id, call_id, cancel_event=None):
    from omega_client import as_tool

    tool = as_tool(client, name="remote_answer", description="Ask the deployed agent a question.", entry=entry_id)
    return tool.execute({"input": prompt}, run_id=run_id, call_id=call_id, cancel_event=cancel_event)

"""Cloud-only model binding; the real packaged bootstrap discovers the project."""
import importlib.abc
import importlib.machinery
import json
import runpy
import sys
from pathlib import Path

from pydantic_ai import Agent, models
from pydantic_ai.messages import ModelResponse, TextPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel

models.ALLOW_MODEL_REQUESTS = False
calls = 0


def answer(messages, info):
    global calls
    calls += 1
    prompts = [part.content for message in messages for part in message.parts
               if isinstance(part, UserPromptPart)]
    if prompts[-1] == "raise-private":
        raise RuntimeError("private-provider-detail-must-not-escape")
    return ModelResponse(parts=[TextPart(json.dumps({
        "first": prompts[0], "current": prompts[-1], "prompts": prompts,
        "calls": calls, "native": True,
    }))])


class BindModel(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname != "production_testing":
            return None
        spec = importlib.machinery.PathFinder.find_spec(fullname, path)
        assert spec is not None and spec.loader is not None
        original = spec.loader

        class Loader(importlib.abc.Loader):
            def create_module(self, spec):
                return original.create_module(spec)

            def exec_module(self, module):
                original.exec_module(module)
                assert type(module.agent) is Agent
                assert module.agent.model == "{{ anthropic:medium }}"
                assert calls == 0
                module.agent.model = FunctionModel(answer)
                assert isinstance(module.agent.model, FunctionModel)

        spec.loader = Loader()
        return spec


if __name__ == "__main__":
    assert sys.flags.isolated and sys.flags.dont_write_bytecode
    bootstrap = Path(sys.argv[1]).resolve()
    assert bootstrap.name == "bootstrap.py" and bootstrap.parent.name == "omega_bridge"
    assert not Path(__file__).resolve().is_relative_to(Path.cwd())
    sys.meta_path.insert(0, BindModel())
    sys.argv = [str(bootstrap)]  # No positional module:export target.
    runpy.run_path(str(bootstrap), run_name="__main__")

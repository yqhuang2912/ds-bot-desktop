import json
import pathlib
import re
import runpy
import sys

repo = pathlib.Path(__file__).resolve().parents[1]
driver = repo.parent.parent / "devconfig/cua-background/driver-qa.py"
profile = sys.argv[1]
assert re.fullmatch(r"worker-step09-[a-z0-9-]+", profile)
qa = runpy.run_path(str(driver))


def init():
    home = repo.parent.parent / "devconfig" / profile / "dsh"
    home.mkdir(parents=True, mode=0o700, exist_ok=False)
    (home / "bot").mkdir()
    (home / "bot/state.json").write_text(json.dumps({
        "version": 1, "prefs": {"defaultBotModel": "magpie/deepseek-v4.1-flash"},
    }) + "\n")
    (home / "profiles/ds-bot").mkdir(parents=True)
    (home / "profiles/ds-bot/cordis.patch.yml").write_text("""\
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: llm-pi-ai
  config:
    providers:
      magpie:
        displayName: Magpie
        api: openai-completions
        baseURL: http://127.0.0.1:3425/v1
        apiKeyEnv: MAGPIE_API_KEY
        models:
          - id: deepseek-v4.1-flash
            name: DeepSeek V4.1 Flash (Magpie)
            contextWindow: 1048576
            maxTokens: 384000
""")


def select(snapshot, role, label, current=None):
    matches = [
        row for row in snapshot["elements"]
        if row["role"] == role and row.get("label", "") == label and row.get("enabled", True)
        and (current is None or row.get("value") == current)
    ]
    if len(matches) != 1:
        raise RuntimeError(f"Expected one {role} with label {label!r}, found {len(matches)}")
    return matches[0]["element_token"]


def act(steps):
    target, _, _ = qa["scoped"]()
    snapshot = qa["tree"]()
    actions = [
        {"tool": tool, "args": {"element_token": select(snapshot, role, label, current), **args}}
        for tool, role, label, args, current in steps
    ]
    result = qa["call"]("run_steps", **target, steps=actions, delivery_mode="background",
                       observe={"include_screenshot": False, "tree_format": "elements"})
    assert qa["front"]() != target["pid"]
    if not result["ok"]:
        raise RuntimeError(json.dumps(result["steps"], ensure_ascii=False))
    return result.get("observation")


def click(role, label):
    return "click", role, label, {}, None


def set_value(role, label, value, current=None):
    return "set_value", role, label, {"value": value}, current


def snap(filename):
    assert pathlib.Path(filename).name == filename and filename.startswith("09-")
    target, _, _ = qa["scoped"]()
    path = repo / "evidence" / filename
    qa["call"]("get_window_state", **target, include_accessibility_tree=False,
               include_screenshot=True, screenshot_format="jpeg", screenshot_out_file=str(path))
    assert path.stat().st_size > 1000


if __name__ == "__main__":
    action, *args = sys.argv[2:]
    if action == "init":
        init()
    elif action == "tree":
        qa["dump"](qa["tree"]())
    elif action == "click":
        act([click(*args)])
    elif action == "value":
        act([set_value(*args)])
    elif action == "send":
        label, message = args
        act([set_value("AXTextArea", label, message)])
        actual = qa["row"]("AXTextArea", label)["value"]
        assert actual == message, f"Composer showed {actual!r}"
        act([click("AXButton", "发送")])
    elif action == "snap":
        snap(*args)
    else:
        raise ValueError("Choose init, tree, click, value, send or snap")

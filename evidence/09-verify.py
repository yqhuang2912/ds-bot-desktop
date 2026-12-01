import datetime
import json
import pathlib
import re
import sqlite3
import subprocess
import sys

repo = pathlib.Path(__file__).resolve().parents[1]
phase = sys.argv[1]
assert re.fullmatch(r"worker-step09-[a-z0-9-]+", phase)
profile = repo.parent.parent / "devconfig" / phase
dsh = profile / "dsh"
state = json.loads((dsh / "bot/state.json").read_text())
room, = state["rooms"].values()
room_id = room["id"]
manager_id = room["admin"]
worker_id, = set(room["members"]) - {manager_id}
assert state["bots"][manager_id]["name"] == "客户经理"
assert state["bots"][worker_id]["name"] == "开发甲"
assert room["taskGroup"] and room["mode"] == "admin"
expected = "木棉-17"
model = "deepseek-v4.1-flash"
assert all(state["bots"][bot_id]["model"] == f"magpie/{model}" for bot_id in (manager_id, worker_id))


def read_rows(body):
    return [json.loads(line) for line in body.splitlines() if line.strip()]


def session_events(bot_id):
    session_id = room["sessions"][bot_id]
    log, = (dsh / "sessions").glob(f"*/{session_id}/session.v4.jsonl.zstd")
    return read_rows(subprocess.check_output(["zstd", "-dc", str(log)], stderr=subprocess.DEVNULL).decode())


def text_blocks(blocks):
    return "".join(block["text"] for block in blocks if block["type"] == "text")


db = sqlite3.connect((dsh / "bot/coordination.sqlite").as_uri() + "?mode=ro", uri=True)
db.row_factory = sqlite3.Row
with db:
    call, = map(dict, db.execute("""SELECT call_id, child_work_id, room_id, caller_bot_id, callee_bot_id,
      return_address, status, delivery_status, result_summary, result_ref FROM calls"""))
    work, = map(dict, db.execute("""SELECT work_id, bot_id, room_id, session_id, status, result_summary, meta_json
      FROM works WHERE work_id = ?""", (call["child_work_id"],)))
db.close()
work["meta"] = json.loads(work.pop("meta_json"))
assert call["room_id"] == work["room_id"] == room_id
assert call["caller_bot_id"] == manager_id and call["callee_bot_id"] == work["bot_id"] == worker_id
assert work["session_id"] == room["sessions"][worker_id]
assert call["return_address"] == f"room:{room_id}:{manager_id}"
assert call["status"] == work["status"] == "done" and call["delivery_status"] == "delivered"
assert call["result_summary"] == work["result_summary"] == expected

ledger = read_rows((dsh / f"bot/ledger/group-{room_id}.jsonl").read_text())
request, = [row for row in ledger if row.get("who") == "User" and expected in row.get("text", "")]
assert "@" not in request["text"]
dispatch, = [row for row in ledger if row.get("botId") == manager_id and row.get("route", {}).get("kind") == "request"]
assert dispatch["route"]["to"] == [worker_id]
result, = [row for row in ledger if row.get("botId") == worker_id and row.get("text") == expected]
assert result["route"]["callId"] == work["work_id"] and result["route"]["to"] == [manager_id]
mention, = [row for row in ledger if row.get("who") == "User" and row.get("text", "").startswith("@开发甲")]
check_in, = [row for row in ledger if row.get("botId") == worker_id and row.get("text") == "点名-09"]
assert check_in["route"]["kind"] == "visible"

manager = session_events(manager_id)
member = session_events(worker_id)
tool_call, = [event for event in manager if event["type"] == "tool/call" and event["data"]["name"] == "delegate_work"]
args = json.loads(tool_call["data"]["arguments"])
assert args["to"] == "开发甲" and expected in args["goal"]
tool_result, = [event for event in manager if event["type"] == "tool/result"
                and event["data"]["message"]["toolCallId"] == tool_call["data"]["callId"]]
assert not tool_result["data"]["message"]["isError"]

received, = [event for event in member if event["type"] == "user/message"
             and event["data"]["source"].get("work") == work["work_id"]]
source = received["data"]["source"]
assert source["askedBy"] == manager_id and source["roomId"] == room_id
delivered_text = text_blocks(received["data"]["content"])
assert args["goal"] in delivered_text
if phase != "worker-step09-baseline":
    criteria = args["acceptance_criteria"]
    assert criteria and criteria in delivered_text
    assert work["meta"]["delegation"] == {
        "goal": args["goal"], "acceptanceCriteria": criteria, "callerName": "客户经理", "calleeName": "开发甲",
    }


def model_event(events, seq):
    event, = [event for event in events if event["seq"] == seq]
    assert event["type"] == "assistant/message"
    message = event["data"]["message"]
    source = message["source"]
    assert source["provider"] == "magpie" and source["model"] == model
    return {"seq": seq, "time": event["time"], "provider": source["provider"], "model": source["model"],
            "text": text_blocks(message["content"])}


def reply(events, expected):
    events = [event for event in events if event["type"] == "assistant/message"
              and text_blocks(event["data"]["message"]["content"]) == expected]
    event, = events
    return model_event(events, event["seq"])


worker_result = reply(member, expected)
mention_result = reply(member, "点名-09")
manager_request, = [event for event in manager if event["type"] == "user/message"
                    and request["text"] in text_blocks(event["data"]["content"])]
offset = int((profile / "usage-offset").read_text())
with (pathlib.Path.home() / ".config/magpie/usage.jsonl").open("rb") as usage_file:
    usage_file.seek(offset)
    usage = read_rows(usage_file.read().decode())
window_start = request["time"] / 1000
window_end = (mention_result["time"] + 200) / 1000
usage = [{key: row.get(key) for key in ("t", "ep", "model", "served", "status", "stop", "ms", "response_id")}
         for row in usage if row.get("agent") == "dsh"
         and window_start <= datetime.datetime.fromisoformat(row["t"]).timestamp() <= window_end]
assert usage and all(row["model"] == row["served"] == model and row["status"] == 200 for row in usage)

report = {
    "profile": phase,
    "room": {key: room[key] for key in ("id", "name", "taskGroup", "admin", "members", "sessions")},
    "windowLaunch": read_rows((profile / "cua-background.jsonl").read_text()),
    "userRequest": request,
    "managerReceipt": {"seq": manager_request["seq"], "time": manager_request["time"]},
    "modelToolCall": {"seq": tool_call["seq"], "time": tool_call["time"], "name": tool_call["data"]["name"],
                      "id": tool_call["data"]["callId"], "arguments": args},
    "toolResult": {"seq": tool_result["seq"], "time": tool_result["time"],
                   "text": text_blocks(tool_result["data"]["message"]["content"])},
    "dispatch": dispatch,
    "workerReceipt": {"seq": received["seq"], "time": received["time"], "roomId": source["roomId"],
                      "askedBy": source["askedBy"], "workId": source["work"],
                      "lines": [line for line in delivered_text.splitlines() if expected in line or "delegated request" in line]},
    "work": work, "call": call, "groupResult": result, "workerModelResult": worker_result,
    "plainMention": {"user": mention, "reply": check_in, "modelResult": mention_result, "totalCallsAfter": 1},
    "magpieRequestsByTimeWindow": usage,
}
print(json.dumps(report, ensure_ascii=False, indent=2))

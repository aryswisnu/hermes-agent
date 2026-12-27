"""``message_agent(new_session=...)`` opens a chat the user can go to, so its call reaches Desktop even
with tool activity hidden. Ordinary messages and the terminal stay as quiet as that setting asks."""

import json

import pytest

from tui_gateway import server

_NEW_CHAT = {"target": "qa, ops", "message": "check", "new_session": "QA"}
_ACK = {"status": "queued", "fan_out": [
    {"to": "@qa", "status": "queued", "delivery_id": "d1", "session_id": "local-qa", "session_profile": "qa",
     "source_profile": "default", "source_session_id": "local-me"},
    {"to": "@ops", "error": "NOT sent: its gateway is down"}]}


def _call(monkeypatch, source, args, ack):
    """The events one finished ``message_agent`` call shows a client whose tool activity is hidden."""
    monkeypatch.setitem(server._sessions, "sid", {"agent": None, "source": source, "tool_progress_mode": "off"})
    events = []
    monkeypatch.setattr(server, "_emit", lambda event, _sid, payload=None: events.append((event, payload)))
    server._on_tool_start("sid", "call-1", "message_agent", args)
    server._on_tool_complete("sid", "call-1", "message_agent", args, json.dumps(ack))
    return events


def test_desktop_gets_the_new_chat_receipts_with_activity_hidden(monkeypatch):
    start, complete = _call(monkeypatch, "desktop", _NEW_CHAT, _ACK)
    assert (start[0], complete[0]) == ("tool.start", "tool.complete")
    assert start[1]["tool_id"] == complete[1]["tool_id"] == "call-1"
    assert complete[1]["args"]["new_session"] == "QA" and complete[1]["result"] == _ACK


@pytest.mark.parametrize("source, args", [
    ("desktop", {"target": "qa", "message": "check"}),
    ("desktop", {"target": "qa", "message": "check", "new_session": "  "}),
    ("desktop", {"target": "qa", "cancel": "d1", "new_session": "QA"}),
    ("tui", _NEW_CHAT),
])
def test_hidden_activity_stays_hidden_everywhere_else(monkeypatch, source, args):
    assert _call(monkeypatch, source, args, {"status": "queued"}) == []


@pytest.mark.parametrize("source, shown", [("desktop", ["tool.start", "tool.complete"]), ("tui", ["tool.complete"])])
def test_a_hand_off_that_failed_is_still_shown(monkeypatch, source, shown):
    """The new-chat rule only adds events: a refused call keeps reaching the terminal as any failed tool does."""
    events = _call(monkeypatch, source, _NEW_CHAT, {"error": "canonical Bot Chat target is unavailable"})
    assert [event for event, _payload in events] == shown
    assert "unavailable" in events[-1][1]["result"]["error"]

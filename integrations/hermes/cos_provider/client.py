"""Opt-in, text-only delegated chat client for the CoS Control API."""
from __future__ import annotations

import http.client
import json
import os
import re
import sys
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

MAX_TEXT_UNITS = 64_000  # CoS's JavaScript string limit, not a token entitlement.
MAX_JSON = 2 * 1024 * 1024
MAX_EVENTS = 4096
MODEL_PART = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")


class CoSError(RuntimeError):
    """A terminal client error; do not automatically resend or change routes."""


@dataclass(frozen=True)
class ModelChoice:
    model: str
    effort: str
    label: str

    @property
    def id(self):
        return f"cos/{self.model}/{self.effort}"


def control_dir():
    if os.getenv("COS_CONTROL_DIR"):
        return Path(os.environ["COS_CONTROL_DIR"]).expanduser()
    if sys.platform == "win32":
        root = Path(os.environ["APPDATA"])
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support"
    else:
        root = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config")
    return root / "chat-on-steroids" / "control-api"


def compile_prompt(messages):
    # Roles are data in a delegated chat, not native system/function messages.
    rows = []
    for message in messages or []:
        role, content = message.get("role"), message.get("content")
        if (role not in {"system", "developer", "user", "assistant"}
                or not isinstance(content, str) or message.get("tool_calls")):
            raise CoSError("CoS adapter supports text-only history, not Hermes tool calls or attachments")
        rows.append({"role": role, "content": content})
    if not rows or not any(r["role"] == "user" for r in rows):
        raise CoSError("CoS adapter needs a user message")
    text = ("Answer the following delegated conversation using CoS's own available tools only. "
            "Do not simulate Hermes tool calls. Return a final text answer.\n"
            + json.dumps(rows, ensure_ascii=False, separators=(",", ":")))
    if len(text.encode("utf-16-le")) // 2 > MAX_TEXT_UNITS:
        raise CoSError("CoS input exceeds its 64000-character limit")
    return text


class TurnRecord:
    """Only a confirmed input and its own completed turn can produce a result."""

    def __init__(self, input_id):
        self.input_id = input_id
        self.events = {}

    @staticmethod
    def validate(event):
        if (not isinstance(event, dict) or not isinstance(event.get("kind"), str)
                or (event.get("turnId") is not None and not isinstance(event["turnId"], str))
                or (event["kind"] == "assistant_message" and not isinstance(event.get("message"), dict))):
            raise CoSError("Malformed CoS event; result is unverified")
        if (type(event.get("position")) is not int or type(event.get("seq")) is not int
                or event["position"] < 0 or event["seq"] < 0 or event.get("unreadable")):
            raise CoSError("Unreadable CoS event; result is unverified")

    def add(self, event):
        self.validate(event)
        position = event["position"]
        previous = self.events.get(position)
        if previous is not None and previous["seq"] == event["seq"] and previous != event:
            raise CoSError("Conflicting CoS event revision")
        if previous is None or previous["seq"] < event["seq"]:
            self.events[position] = event
        if len(self.events) > MAX_EVENTS:
            raise CoSError("CoS event budget exceeded")

    def turn(self):
        events = list(self.events.values())
        if any(e.get("kind") == "chat_error" and
               (e.get("blocking") or e.get("retryAt")) for e in events):
            raise CoSError("CoS reported a blocking provider error; stop the workflow")
        users = [e for e in events if e.get("kind") == "user_message"]
        if len(users) > 1 or any(e.get("inputId") not in (None, self.input_id) for e in users):
            raise CoSError("CoS session contains another input; cannot attribute the answer")
        if not users or users[0].get("inputId") != self.input_id or users[0].get("inputDelivery") != "confirmed":
            return None
        turns = {e["turnId"] for e in events if e.get("turnId") and e["kind"] in
                 ("turn_start", "turn_end", "assistant_message")}
        if len(turns) > 1:
            raise CoSError("Multiple turns in the delegated chat; cannot attribute the answer")
        if not turns:
            return None
        turn = next(iter(turns))
        user = users[0]
        starts = [e for e in events if e["kind"] == "turn_start" and e.get("turnId") == turn]
        # A native echo carries a section marker, while the generation owns the answer.
        # Prefer the recorder's question identity even when the final was published first.
        linked = [e["questionId"] for e in starts if e.get("questionId") is not None]
        if linked:
            if not user.get("messageId"):
                return None
            if any(not isinstance(q, str) or q != user["messageId"] for q in linked):
                raise CoSError("CoS generation belongs to a different question")
        elif user.get("turnId") != turn:
            if not starts:
                return None
            if user.get("turnId") or any(e["position"] <= user["position"]
                                         for e in events if e.get("turnId") == turn):
                raise CoSError("CoS generation cannot be attributed to the confirmed input")
        return turn

    def stop_target(self):
        turn = self.turn()
        if not turn or not any(
                (e["kind"] == "user_message" and e.get("turnId") == turn) or
                (e["kind"] == "turn_start" and e.get("turnId") == turn and e.get("questionId"))
                for e in self.events.values()):
            return None
        boundaries = [e for e in self.events.values() if e.get("turnId") == turn
                      and e["kind"] in ("turn_start", "turn_end")]
        if boundaries and max(boundaries, key=lambda e: e["seq"])["kind"] == "turn_start":
            return turn
        return None

    def result(self):
        turn = self.turn()
        if not turn:
            return None
        events = [e for e in self.events.values() if e.get("turnId") == turn]
        boundaries = [e for e in events if e["kind"] in ("turn_start", "turn_end")]
        if not boundaries:
            return None
        latest = max(boundaries, key=lambda e: e["seq"])
        if latest["kind"] != "turn_end":
            return None
        if latest.get("outcome") != "completed":
            raise CoSError("CoS turn did not complete")
        final = sorted((e for e in events if e["kind"] == "assistant_message" and e.get("final") is True),
                       key=lambda e: e["position"])
        if not final:
            return None  # A final message can be recorded after the end.
        texts = []
        for e in final:
            m = e.get("message", {})
            if m.get("truncated") is not False or not isinstance(m.get("text"), str):
                raise CoSError("CoS recorded answer is truncated or unavailable; read it in the app")
            texts.append(m["text"])
        result = "\n\n".join(texts)
        if not result.strip():
            raise CoSError("CoS completed without a text answer")
        return result


class ControlClient:
    """One listener generation and one explicitly selected, dedicated chat per request."""

    def __init__(self, directory=None):
        try:
            directory = Path(directory) if directory is not None else control_dir()
            self.endpoint = json.loads((directory / "endpoint.json").read_text(encoding="utf-8"))
            self.token = (directory / "token").read_text(encoding="utf-8").strip()
            self.port = self.endpoint["port"]
            if (type(self.port) is not int or not 1 <= self.port <= 65535
                    or self.endpoint["protocol"] != 1 or not self.endpoint["startedAt"]
                    or type(self.endpoint["pid"]) is not int
                    or not re.fullmatch(r"[A-Za-z0-9._~-]{16,512}", self.token)):
                raise ValueError("invalid descriptor")
        except (OSError, KeyError, TypeError, ValueError):
            raise CoSError("CoS Control API is not available; enable it in the app") from None

    def request(self, method, path, body=None, *, timeout=10):
        # HTTPConnection never honors proxy environment variables or follows redirects.
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json; charset=utf-8"
        try:
            conn.request(method, path, body=None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8"),
                         headers=headers)
            response = conn.getresponse()
            data = response.read(MAX_JSON + 1)
            if len(data) > MAX_JSON:
                raise CoSError("CoS response exceeds the client size limit")
            payload = json.loads(data)
            if not isinstance(payload, dict):
                raise CoSError("Invalid CoS response")
            if response.status not in (200, 202):
                code = payload.get("error")
                code = code if isinstance(code, str) and MODEL_PART.fullmatch(code) else "request_failed"
                raise CoSError(f"CoS HTTP {response.status}: {code}")
            return payload
        except (OSError, ValueError, http.client.HTTPException):
            raise CoSError("CoS request failed; delivery may be unknown. Do not resend automatically") from None
        finally:
            conn.close()

    def health(self, *, actions=False, timeout=10):
        h = self.request("GET", "/v1/health", timeout=timeout)
        if (h.get("ok") is not True or h.get("protocol") != 1
                or h.get("pid") != self.endpoint["pid"]
                or h.get("listenerStartedAt") != self.endpoint["startedAt"]):
            raise CoSError("CoS listener changed or is incompatible")
        if "/v1/models" not in h.get("routes", []):
            raise CoSError("CoS does not advertise model discovery")
        if actions and (h.get("actions", {}).get("enabled") is not True
                        or "POST /v1/inputs" not in h["actions"].get("routes", [])
                        or "/v1/sessions/{id}/events" not in h.get("routes", [])):
            raise CoSError("CoS Allow actions or required routes are unavailable")
        return h

    @staticmethod
    def model_choices(catalog):
        if catalog.get("state") != "ready" or not isinstance(catalog.get("models"), list):
            raise CoSError("CoS model catalog is not ready; refresh the picker in the app")
        choices = {}
        for row in catalog["models"]:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not MODEL_PART.fullmatch(row["id"]):
                raise CoSError("CoS model catalog has an unsupported identifier")
            if not isinstance(row.get("efforts"), list):
                raise CoSError("Invalid CoS effort catalog")
            for effort in row["efforts"]:
                if not isinstance(effort, str) or not MODEL_PART.fullmatch(effort):
                    raise CoSError("Invalid CoS effort identifier")
                choice = ModelChoice(row["id"], effort, str(row.get("label") or row["id"]))
                choices[choice.id] = choice
        if not choices:
            raise CoSError("CoS model catalog is empty")
        return list(choices.values())

    def discover(self, *, timeout=10):
        self.health(timeout=timeout)
        return self.model_choices(self.request("GET", "/v1/models", timeout=timeout))

    @staticmethod
    def check_receipt(row, input_id, choice):
        if (not isinstance(row, dict) or row.get("id") != input_id or row.get("sessionId") != input_id
                or row.get("model") != choice.model or row.get("reasoningEffort") != choice.effort):
            raise CoSError("CoS receipt does not match this input, session and picker selection")
        state, delivery = row.get("state"), row.get("delivery")
        if (delivery == "not_sent" or state in ("cancelled", "failed")
                or (delivery == "unconfirmed" and state not in ("queued", "browser", "tool"))):
            raise CoSError("CoS input did not have a confirmed delivery; check the app before retrying")

    def run(self, model, text, *, timeout=120, cancelled=None):
        cancelled = cancelled if cancelled is not None else threading.Event()
        deadline = time.monotonic() + timeout

        def remaining():
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise CoSError("CoS wait expired; the chat may still be running. Check the app")
            return min(10, seconds)

        self.health(actions=True, timeout=remaining())
        choices = self.model_choices(self.request("GET", "/v1/models", timeout=remaining()))
        choice = next((row for row in choices if row.id == model), None)
        if choice is None:
            raise CoSError("Requested CoS model/effort is no longer available")
        if cancelled.is_set():
            raise CoSError("CoS request cancelled before sending")
        input_id = str(uuid.uuid4())
        # Never retry a POST, even when transport failed before its response.
        try:
            reply = self.request("POST", "/v1/inputs", {"id": input_id, "text": text,
                "model": choice.model, "reasoningEffort": choice.effort}, timeout=remaining())
            if reply.get("replayed") is not False:
                raise CoSError("CoS did not prove fresh admission")
            self.check_receipt(reply["input"], input_id, choice)
        except (CoSError, KeyError, TypeError):
            raise CoSError(f"CoS input {input_id}: admission not verified; check the app before retrying") from None
        record = TurnRecord(input_id)
        cursor, delivered = 0, reply["input"].get("delivery") == "sent"
        try:
            while not cancelled.is_set():
                if not delivered:
                    rows = self.request("GET", "/v1/inputs?limit=50", timeout=remaining()).get("inputs", [])
                    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
                        raise CoSError("Malformed CoS input list")
                    for row in rows:
                        if row.get("id") == input_id:
                            self.check_receipt(row, input_id, choice)
                            delivered = row.get("delivery") == "sent"
                            break
                page = self.request("GET", f"/v1/sessions/{input_id}/events?from={cursor}&limit=100&kinds=user_message,turn_start,turn_end,assistant_message,chat_error", timeout=remaining())
                events, next_cursor = page.get("events"), page.get("nextFrom")
                if (not isinstance(events, list) or type(next_cursor) is not int or next_cursor < cursor
                        or (events and next_cursor <= cursor)):
                    raise CoSError("CoS event cursor is invalid")
                for item in events:
                    record.validate(item)
                    if (item.get("kind") == "assistant_message" and item.get("final") is True
                            and item.get("message", {}).get("truncated") is True):
                        seq = item.get("seq")
                        if type(seq) is not int or not 0 <= seq <= 10_000_000:
                            raise CoSError("Invalid CoS sequence")
                        expanded = self.request("GET", f"/v1/sessions/{input_id}/events?from={seq}"
                                                "&limit=1&kinds=assistant_message&expandFinal=1",
                                                timeout=remaining()).get("events")
                        if (not isinstance(expanded, list) or len(expanded) != 1 or not isinstance(expanded[0], dict)
                                or any(expanded[0].get(key) != item.get(key) for key in
                                       ("seq", "position", "kind", "turnId", "messageId", "final"))):
                            raise CoSError("CoS answer changed during expanded read")
                        item = expanded[0]
                    record.add(item)
                cursor = next_cursor
                # The input receipt may outlive the limited outbox via the confirmed event.
                remaining()
                result = record.result()
                if not cancelled.is_set() and result is not None and len(events) < 100:
                    return result
                if len(events) < 100:
                    cancelled.wait(min(1.0, remaining()))
            raise CoSError(f"CoS input {input_id}: cancelled locally. Verify Stop in CoS")
        finally:
            if cancelled.is_set() or time.monotonic() >= deadline:
                try:
                    turn = record.stop_target()
                    if turn:
                        self.request("POST", f"/v1/sessions/{input_id}/stop", {"turnId": turn}, timeout=3)
                except CoSError:
                    pass  # Local termination never proves a remote stop.



class DelegatedClient:
    """Hermes external-process client facade; CoS, not Hermes, executes CoS tools."""

    HERMES_SKIP_TRANSPORT_WRAP = True

    def __init__(self, **kwargs):
        self.base_url = "process://cos"
        self.api_key = "cos"
        self.is_closed = False
        self._active = None
        self._lock = threading.Lock()
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def cancel(self):
        with self._lock:
            if self._active is not None:
                self._active.set()

    def close(self):
        self.is_closed = True
        self.cancel()

    def create(self, *, model=None, messages=None, stream=False, timeout=None, **kwargs):
        if stream:
            raise CoSError("CoS records complete events, not native token streaming")
        if kwargs.get("tool_choice") not in (None, "auto", "none") or kwargs.get("function_call") not in (None, "none"):
            raise CoSError("CoS cannot satisfy required Hermes tool calls")
        with self._lock:
            if self.is_closed or self._active is not None:
                raise CoSError("CoS client is closed or busy")
            self._active = cancelled = threading.Event()
        try:
            text = compile_prompt(messages)
            seconds = min(1800, timeout) if isinstance(timeout, (int, float)) and timeout > 0 else 120
            result = ControlClient().run(model, text, timeout=seconds, cancelled=cancelled)
            message = SimpleNamespace(content=result, tool_calls=None, reasoning=None,
                                      reasoning_content=None, reasoning_details=None)
            return SimpleNamespace(choices=[SimpleNamespace(message=message, finish_reason="stop")],
                                   usage=None, model=model)
        finally:
            with self._lock:
                self._active = None

"""Exercise the real stdio MCP transport against an isolated Hermes HTTP fixture."""
import asyncio
import json
import sys
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    def test_missing_replay_flag_does_not_resubmit(self):
        from hermes_gateway import Gateway, GatewayError
        with patch.dict("os.environ", {"COS_HERMES_KEY": uuid.uuid4().hex, "COS_HERMES_PORT": "8642"}):
            gateway = Gateway()
        reply = {"run_id": "run_" + uuid.uuid4().hex, "status": "queued"}
        with patch.object(gateway, "request", return_value=reply) as request:
            with self.assertRaisesRegex(GatewayError, "admission"):
                gateway.start("test", str(uuid.uuid4()), "")
            request.assert_called_once()

    async def test_stop_during_poll(self):
        from hermes_gateway import hermes_status, hermes_stop
        started = asyncio.Event()
        loop = asyncio.get_running_loop()
        stopped = threading.Event()

        def inspect(task):
            loop.call_soon_threadsafe(started.set)
            return {"run_id": "fixture", "status": "stopped" if stopped.is_set() else "running"}

        with patch("hermes_gateway.Gateway") as factory:
            gateway = factory.return_value
            gateway.inspect.side_effect = inspect
            gateway.request.return_value = {"run_id": "fixture", "status": "stopping"}
            poll = asyncio.create_task(hermes_status("task", wait_seconds=2))
            await asyncio.wait_for(started.wait(), 2)
            reply = await hermes_stop("task")
            self.assertEqual(reply["status"], "stopping")
            self.assertFalse(poll.done())
            stopped.set()
            self.assertEqual((await poll)["status"], "stopped")

    async def test_stdio_lifecycle(self):
        key = uuid.uuid4().hex
        run = "run_" + uuid.uuid4().hex
        state = {"run_id": run, "status": "running", "session_id": "session-one"}
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.headers.get("Authorization") != "Bearer " + key:
                    self.send_error(401)
                    return
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
                calls.append((self.command, self.path, body, self.headers.get("Idempotency-Key")))
                reply = dict(state)
                if self.path == "/v1/runs":
                    reply = {"run_id": run, "status": "queued", "replayed": False}
                if self.path.endswith("/steer"):
                    reply["accepted"] = True
                if self.path.endswith("/stop"):
                    reply["status"] = "stopping"
                self.send_response(202 if self.path == "/v1/runs" else 200)
                self.end_headers()
                self.wfile.write(json.dumps(reply).encode())

            do_POST = do_GET

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
            thread.start()
            try:
                params = StdioServerParameters(command=sys.executable,
                    args=[str(Path(__file__).with_name("hermes_gateway.py").resolve())],
                    env={"COS_HERMES_PORT": str(server.server_port), "COS_HERMES_KEY": key})
                async with stdio_client(params) as streams, ClientSession(*streams) as client:
                    await client.initialize()
                    self.assertEqual({t.name for t in (await client.list_tools()).tools},
                                     {"hermes_start", "hermes_status", "hermes_stop", "hermes_steer"})

                    async def call(name, fail=False, **args):
                        result = await client.call_tool("hermes_" + name, args)
                        self.assertEqual(result.isError, fail, result.content)
                        return result.structuredContent

                    rid = str(uuid.uuid4())
                    admission = await call("start", prompt="test", request_id=rid)
                    self.assertIs(admission["replayed"], False)
                    task = admission["task"]
                    self.assertEqual(calls, [("POST", "/v1/runs", {"input": "test"}, "cos-" + rid)])
                    await call("stop", fail=True, task=task + "0")
                    self.assertEqual(len(calls), 1)
                    self.assertTrue((await call("steer", task=task, message="follow"))["accepted"])
                    self.assertEqual(calls[-1][1:3], (f"/v1/runs/{run}/steer", {"input": "follow"}))
                    state.update(status="waiting_for_approval", approval={"private": "hidden"})
                    self.assertEqual(await call("status", task=task, wait_seconds=1), {"status": "waiting_for_approval"})
                    await call("steer", fail=True, task=task, message="follow")
                    self.assertEqual((await call("stop", task=task))["status"], "stopping")
                    self.assertEqual(calls[-1][1], f"/v1/runs/{run}/stop")
                    state.update(status="completed", output="x"*8000 + "ç")
                    self.assertEqual((await call("status", task=task))["next_offset"], 8000)
                    self.assertEqual(await call("status", task=task, offset=8000),
                                     {"output": "ç", "next_offset": None, "status": "completed"})
                    await call("start", prompt="next", request_id=str(uuid.uuid4()), previous_task=task)
                    self.assertEqual(calls[-1][2], {"input": "next", "session_id": "session-one"})
                    state.update(partial=True)
                    await call("status", fail=True, task=task)
                    state.update(run_id="other")
                    await call("stop", fail=True, task=task)
                    self.assertEqual(calls[-1][0], "GET")
            finally:
                server.shutdown()
                thread.join()

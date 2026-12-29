"""Exercise the real stdio MCP transport against an isolated Hermes HTTP fixture."""
import json
import sys
import threading
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


class GatewayTests(unittest.IsolatedAsyncioTestCase):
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
                if self.path.endswith("/steer"):
                    reply["accepted"] = True
                if self.path.endswith("/stop"):
                    reply["status"] = "stopping"
                self.send_response(200)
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
                    task = (await call("start", prompt="test", request_id=rid))["task"]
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

import json
import tempfile
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import unittest
from pathlib import Path
from unittest.mock import patch
from types import ModuleType
import importlib
import importlib.util

sys.path.insert(0, str(Path(__file__).resolve().parent / "cos_provider"))
from client import CoSError, ControlClient, TurnRecord, compile_prompt


def event(seq, kind, **kw):
    return dict(seq=seq, position=seq, kind=kind, **kw)


def answer(seq, text="done", **kw):
    return event(seq, "assistant_message", turnId="turn", final=True,
                 message={"text": text, "truncated": False, "chars": len(text)}, **kw)


class TurnTests(unittest.TestCase):
    def setUp(self):
        self.r = TurnRecord("input-id")

    def record(self, *events):
        for e in events:
            self.r.add(e)

    def confirmed(self):
        return event(1, "user_message", inputId="input-id", inputDelivery="confirmed",
                     messageId="native", turnId="turn")

    def test_no_answer_before_exact_delivery_and_end(self):
        self.record(answer(3), event(4, "turn_end", turnId="turn", outcome="completed"))
        self.assertIsNone(self.r.result())
        self.record(self.confirmed(), event(2, "turn_start", turnId="turn"))
        self.assertEqual(self.r.result(), "done")

    def test_revision_order_and_multiple_answer_parts(self):
        self.record(self.confirmed(), event(2, "turn_start", turnId="turn"),
                    answer(3, "old"), answer(4, "second"),
                    dict(answer(5, "new"), position=3),
                    event(6, "turn_end", turnId="turn", outcome="completed"))
        self.assertEqual(self.r.result(), "new\n\nsecond")

    def test_conflicting_revision_fails(self):
        self.record(answer(3))
        with self.assertRaises(CoSError):
            self.record(answer(3, "different"))

    def test_malformed_event_fails_closed(self):
        for bad in (None, {}, answer(-1), dict(answer(3), turnId=[]),
                    dict(answer(3), message=None)):
            with self.subTest(bad=bad), self.assertRaises(CoSError):
                self.record(bad)

    def test_unrelated_turn_fails(self):
        self.record(self.confirmed(), event(2, "turn_start", turnId="other"))
        with self.assertRaises(CoSError):
            self.r.result()

    def test_truncated_final_refused(self):
        self.record(self.confirmed(), event(2, "turn_start", turnId="turn"),
                    dict(answer(3), message={"text": "cut", "truncated": True, "chars": 9000}),
                    event(4, "turn_end", turnId="turn", outcome="completed"))
        with self.assertRaises(CoSError):
            self.r.result()

    def test_stopped_turn_is_not_success(self):
        self.record(self.confirmed(), event(2, "turn_start", turnId="turn"),
                    answer(3), event(4, "turn_end", turnId="turn", outcome="stopped"))
        with self.assertRaises(CoSError):
            self.r.result()

    def test_delivered_input_without_turn_id_can_bind_unique_turn(self):
        self.record(dict(self.confirmed(), turnId=None),
                    event(2, "turn_start", turnId="turn"), answer(3),
                    event(4, "turn_end", turnId="turn", outcome="completed"))
        self.assertEqual(self.r.result(), "done")

    def test_native_question_marker_is_not_generation(self):
        self.record(dict(self.confirmed(), turnId="section"),
                    event(2, "turn_start", turnId="g-1", questionId="native"))
        self.assertEqual(self.r.stop_target(), "g-1")
        self.record(dict(answer(3), turnId="g-1"),
                    event(4, "turn_end", turnId="g-1", outcome="completed"))
        self.assertEqual(self.r.result(), "done")

    def test_fast_final_before_question(self):
        self.record(answer(0), dict(self.confirmed(), turnId=None),
                    event(2, "turn_start", turnId="turn", questionId="native"),
                    event(3, "turn_end", turnId="turn", outcome="completed"))
        self.assertEqual(self.r.result(), "done")

    def test_foreign_question_never_owns_generation(self):
        self.record(self.confirmed(), event(2, "turn_start", turnId="turn", questionId="other"))
        with self.assertRaises(CoSError):
            self.r.stop_target()

    def test_foreign_user_input_refused(self):
        self.record(self.confirmed(), event(2, "user_message", inputId="foreign"))
        with self.assertRaises(CoSError):
            self.r.result()

    def test_blocking_error_refuses_even_with_answer(self):
        self.record(self.confirmed(), event(2, "chat_error", blocking=True),
                    event(3, "turn_start", turnId="turn"), answer(4),
                    event(5, "turn_end", turnId="turn", outcome="completed"))
        with self.assertRaises(CoSError):
            self.r.result()


class CatalogTests(unittest.TestCase):
    def test_exact_pairs_no_invented_models(self):
        rows = ControlClient.model_choices({"state": "ready", "models": [
            {"id": "model-a", "label": "Model A", "efforts": ["none", "high"]},
            {"id": "model-b", "label": "Model B", "efforts": ["medium"]},
        ]})
        self.assertEqual([(r.id, r.model, r.effort) for r in rows], [
            ("cos/model-a/none", "model-a", "none"),
            ("cos/model-a/high", "model-a", "high"),
            ("cos/model-b/medium", "model-b", "medium")])

    def test_unknown_catalog_refused(self):
        with self.assertRaises(CoSError):
            ControlClient.model_choices({"state": "pending", "models": []})

    def test_prompt_rejects_unsupported_image_and_tool_history(self):
        for m in [{"role": "user", "content": [{"type": "image_url"}]},
                  {"role": "tool", "content": "result"},
                  {"role": "assistant", "content": "", "tool_calls": [{"id": "x"}]}]:
            with self.subTest(m=m), self.assertRaises(CoSError):
                compile_prompt([m])

    def test_prompt_preserves_unicode_and_bounds(self):
        self.assertIn("Türkçe", compile_prompt([{"role":"user", "content":"Türkçe"}]))
        with self.assertRaises(CoSError):
            compile_prompt([{"role":"user", "content":"🧪"*32001}])


class LoopbackTests(unittest.TestCase):
    def setUp(self):
        self.posts = []
        self.long_reply = False
        self.expired = False
        self.catalog = {"state": "ready", "models": [{"id": "model-a", "label": "A", "efforts": ["none"]}]}
        self.token = "fixture-not-a-real-token"
        self.listener = "test-generation"
        self.lose_response = False
        self.action_enabled = True
        self.invalid_receipt = False
        self.cancel_on_read = False
        self.cancel = threading.Event()
        case = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, obj, status=200):
                payload = json.dumps(obj).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def do_GET(self):
                if self.headers.get("Authorization") != "Bearer " + case.token:
                    return self.reply({"error": "unauthorized"}, 401)
                if self.path == "/v1/health":
                    return self.reply({"ok": True, "protocol": 1, "pid": 10, "listenerStartedAt": case.listener,
                                       "routes": ["/v1/models", "/v1/sessions/{id}/events"],
                                       "actions": {"enabled": case.action_enabled, "routes": ["POST /v1/inputs"]}})
                if self.path == "/v1/models":
                    return self.reply(case.catalog)
                if self.path.startswith("/v1/inputs?"):
                    return self.reply({"inputs": [case.receipt]})
                if "/events?" in self.path:
                    entries = [event(1, "user_message", inputId=case.receipt["id"], inputDelivery="confirmed",
                                     turnId="turn"), event(2, "turn_start", turnId="turn")]
                    if case.long_reply and "expandFinal=1" in self.path:
                        return self.reply({"events": [answer(3, "x"*9000)], "nextFrom": 4})
                    if case.long_reply:
                        entries += [dict(answer(3), message=dict(text="x"*4000, chars=9000, truncated=True)),
                                    event(4, "turn_end", turnId="turn", outcome="completed")]
                    elif case.cancel_on_read:
                        case.cancel.set()
                    else:
                        entries += [answer(3), event(4, "turn_end", turnId="turn", outcome="completed")]
                    return self.reply({"events": entries, "nextFrom": entries[-1]["seq"]+1})
                return self.reply({"error": "not_found"}, 404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                case.posts.append((self.path, body))
                if self.path.endswith("/stop"):
                    return self.reply({"live": {"stopPending": True}}, 202)
                case.receipt = {"id": body["id"], "sessionId": body["id"], "model": body["model"],
                                "reasoningEffort": body["reasoningEffort"], "delivery": "sent", "state": "sent"}
                if case.invalid_receipt:
                    case.receipt["reasoningEffort"] = "high"
                if case.lose_response:
                    self.close_connection = True
                    return
                return self.reply({"input": case.receipt, "replayed": False}, 202)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": .01}, daemon=True)
        self.thread.start()
        self.tmp = tempfile.TemporaryDirectory()
        directory = Path(self.tmp.name)
        (directory / "endpoint.json").write_text(json.dumps({"protocol": 1, "port": self.server.server_port,
                                                             "pid": 10, "startedAt": self.listener}))
        (directory / "token").write_text(self.token)
        self.client = ControlClient(directory)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.tmp.cleanup()

    def test_one_real_loopback_post_and_exact_choice(self):
        self.assertEqual(self.client.run("cos/model-a/none", "test", timeout=3), "done")
        self.assertEqual(len(self.posts), 1)
        path, body = self.posts[0]
        self.assertEqual(path, "/v1/inputs")
        self.assertEqual((body["model"], body["reasoningEffort"]), ("model-a", "none"))
        self.assertNotIn("sessionId", body)

    def test_wait_for_browser_ack_without_resending(self):
        original = self.client.request
        def request(method, path, *args, **kwargs):
            reply = original(method, path, *args, **kwargs)
            if path == "/v1/inputs":
                reply["input"].update(state="browser", delivery="unconfirmed")
            return reply
        with patch.object(self.client, "request", side_effect=request):
            self.assertEqual(self.client.run("cos/model-a/none", "test", timeout=3), "done")
        self.assertEqual(len(self.posts), 1)

    def test_settled_ambiguity_is_terminal(self):
        choice = ControlClient.model_choices(self.catalog)[0]
        for state in ("cancelled", "sent", "failed"):
            with self.assertRaises(CoSError):
                ControlClient.check_receipt(dict(id="a", sessionId="a", model=choice.model,
                    reasoningEffort=choice.effort, state=state, delivery="unconfirmed"), "a", choice)

    def test_long_final_read_without_resend(self):
        self.long_reply = True
        self.assertEqual(self.client.run("cos/model-a/none", "test", timeout=3), "x"*9000)
        self.assertEqual(len(self.posts), 1)

    def test_mismatched_expanded_message_never_replayed(self):
        self.long_reply = True
        original = self.client.request

        def request(method, path, *args, **kwargs):
            page = original(method, path, *args, **kwargs)
            if "expandFinal=1" in path:
                page["events"][0]["messageId"] = "other"
            return page

        with patch.object(self.client, "request", side_effect=request):
            with self.assertRaisesRegex(CoSError, "changed"):
                self.client.run("cos/model-a/none", "test", timeout=3)
        self.assertEqual(len(self.posts), 1)

    def test_deadline_stops_bound_running_turn(self):
        original = self.client.request
        def request(method, path, **kwargs):
            page = original(method, path, **kwargs)
            if "/events?" in path:
                page["events"] = page["events"][:2]
                self.expired = True
            return page
        with patch.object(self.client, "request", side_effect=lambda method, path, *args, **kw:
                          original(method, path, *args, **kw) if args else request(method, path, **kw)), \
                patch("client.time.monotonic", side_effect=lambda: 10 if self.expired else 0):
            with self.assertRaisesRegex(CoSError, "expired"):
                self.client.run("cos/model-a/none", "test", timeout=3)
        self.assertEqual(self.posts[-1], (f"/v1/sessions/{self.posts[0][1]['id']}/stop", {"turnId": "turn"}))

    def test_missing_selected_model_does_not_send(self):
        with self.assertRaises(CoSError):
            self.client.run("cos/model-a/high", "test", timeout=3)
        self.assertEqual(self.posts, [])

    def test_disabled_actions_does_not_send(self):
        self.action_enabled = False
        with self.assertRaises(CoSError):
            self.client.run("cos/model-a/none", "test", timeout=3)
        self.assertEqual(self.posts, [])

    def test_stale_listener_does_not_send(self):
        self.listener = "different"
        with self.assertRaises(CoSError):
            self.client.run("cos/model-a/none", "test", timeout=3)
        self.assertEqual(self.posts, [])

    def test_lost_admission_never_replays(self):
        self.lose_response = True
        with self.assertRaises(CoSError):
            self.client.run("cos/model-a/none", "test", timeout=3)
        self.assertEqual(len(self.posts), 1)

    def test_wrong_receipt_never_replays(self):
        self.invalid_receipt = True
        with self.assertRaises(CoSError):
            self.client.run("cos/model-a/none", "test", timeout=3)
        self.assertEqual(len(self.posts), 1)

    def test_cancel_stops_only_exact_owned_turn(self):
        self.cancel_on_read = True
        with self.assertRaises(CoSError):
            self.client.run("cos/model-a/none", "test", timeout=3, cancelled=self.cancel)
        self.assertEqual(len(self.posts), 2)
        self.assertEqual(self.posts[1], (f"/v1/sessions/{self.posts[0][1]['id']}/stop", {"turnId":"turn"}))


class ProfileContractTests(unittest.TestCase):
    """Use the installed SDK when available, with a separate offline contract check."""

    @unittest.skipUnless(importlib.util.find_spec("hermes_sdk"), "Hermes SDK unavailable")
    def test_real_sdk_registration(self):
        from hermes_sdk.providers import ProviderProfile
        import cos_provider
        profile, = cos_provider.plugin.providers
        self.assertIsInstance(profile, ProviderProfile)
        self.assertEqual(profile.name, "cos")
        self.assertTrue(profile.process_runs_own_tools)
        with patch.object(cos_provider, "ControlClient") as api:
            api.return_value.discover.return_value = [
                cos_provider.client.ModelChoice("fixture", "none", "Fixture")]
            self.assertEqual(profile.fetch_models(), ["cos/fixture/none"])
            self.assertEqual(profile.discover_models()[0]["id"], "cos/fixture/none")
        client = profile.create_client()
        client.close()
        self.assertTrue(client.is_closed)

    def test_profile_registration_chooses_explicit_delegation(self):
        sdk = ModuleType("hermes_sdk")
        provider_module = ModuleType("hermes_sdk.providers")
        profiles = []

        class Profile:
            def __init__(self, **kwargs):
                self.__dict__.update(kwargs)

        class Plugin:
            def provider(self, profile):
                profiles.append(profile)

        sdk.Plugin = Plugin
        provider_module.ProviderProfile = Profile
        with patch.dict(sys.modules, {"hermes_sdk": sdk, "hermes_sdk.providers": provider_module}):
            sys.modules.pop("cos_provider", None)
            sys.modules.pop("cos_provider.client", None)
            module = importlib.import_module("cos_provider")
            p = profiles[0]
            self.assertEqual(p.name, "cos")
            self.assertEqual(p.auth_type, "external_process")
            self.assertTrue(p.process_runs_own_tools)
            self.assertTrue(p.strict_client)
            self.assertFalse(p.supports_streaming)
            self.assertEqual(p.fallback_models, ())
            verdict = p.classify_api_error(Exception("fixture"))
            self.assertFalse(verdict["retryable"])
            self.assertFalse(verdict["should_fallback"])
            self.assertFalse(verdict["should_rotate_credential"])
            with patch.object(module, "ControlClient") as client:
                client.return_value.discover.return_value = []
                self.assertEqual(p.fetch_models(), [])
            delegated = p.create_client()
            with self.assertRaises(module.CoSError):
                delegated.chat.completions.create(model="cos/model-a/none", messages=[], stream=True)


class RegressionTests(unittest.TestCase):
    def test_old_turn_cannot_supply_answer_or_stop_target(self):
        r = TurnRecord("mine")
        for item in [event(1, "turn_start", turnId="turn"), answer(2),
                     event(3, "turn_end", turnId="turn", outcome="completed"),
                     event(4, "user_message", inputId="mine", inputDelivery="confirmed")]:
            r.add(item)
        with self.assertRaises(CoSError):
            r.turn()

    def test_required_tool_rejected_before_send(self):
        from client import DelegatedClient
        with patch("client.ControlClient") as api:
            for choice in ("required", {"type": "function", "function": {"name": "example"}}):
                with self.assertRaises(CoSError):
                    DelegatedClient().create(messages=[dict(role="user", content="test")], tool_choice=choice)
            api.assert_not_called()

    def test_cancel_is_request_scoped(self):
        from client import DelegatedClient
        client = DelegatedClient()
        with patch("client.ControlClient") as api:
            def cancel(*args, **kwargs):
                client.cancel()
                self.assertTrue(kwargs["cancelled"].is_set())
                raise CoSError("cancelled")
            api.return_value.run.side_effect = cancel
            with self.assertRaises(CoSError):
                client.create(messages=[dict(role="user", content="test")])
            api.return_value.run.side_effect = None
            api.return_value.run.return_value = "next"
            result = client.create(messages=[dict(role="user", content="next")])
            self.assertEqual(result.choices[0].message.content, "next")


if __name__ == "__main__":
    unittest.main()

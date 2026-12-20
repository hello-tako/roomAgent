from __future__ import annotations

import hashlib
import hmac
import json
import sys
import unittest
from pathlib import Path
from typing import Dict, List, Optional, Tuple

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from kumiro_sdk import (  # noqa: E402
    KumiroApiError,
    KumiroClient,
    TransportResponse,
    verify_webhook_signature,
)
from kumiro_sdk.client import verify_connector_signature  # noqa: E402

TEST_BASE_URL = "https://api.kumiro.example"
TEST_TOKEN = "placeholder-kmr-bot-token"


class KumiroPythonSdkTests(unittest.TestCase):
    def test_methods_and_auth_header(self) -> None:
        recorded: List[Tuple[str, str, Dict[str, str], Optional[bytes]]] = []

        def mock_transport(
            method: str,
            url: str,
            headers: Dict[str, str],
            body: Optional[bytes],
            _timeout: float,
        ) -> TransportResponse:
            recorded.append((method, url, headers, body))
            if url.endswith("/v1/status"):
                return TransportResponse(
                    200,
                    {"content-type": "application/json"},
                    json.dumps({"ok": True, "api_version": "v1", "org_id": "org_1", "scopes": ["room.read"]}).encode(),
                )
            if url.endswith("/v1/me"):
                return TransportResponse(
                    200,
                    {"content-type": "application/json"},
                    json.dumps({"org_id": "org_1", "actor_type": "employee", "actor_id": "emp_1"}).encode(),
                )
            if url.endswith("/v1/rooms"):
                return TransportResponse(
                    200,
                    {"content-type": "application/json"},
                    json.dumps({"rooms": [{"id": "room_1", "name": "General"}]}).encode(),
                )
            if url.endswith("/v1/rooms/room_1/messages?limit=15&after_seq=3") and method == "GET":
                return TransportResponse(
                    200,
                    {"content-type": "application/json"},
                    json.dumps({"room_id": "room_1", "events": [{"seq": 4, "event_id": "evt_4"}]}).encode(),
                )
            if url.endswith("/v1/rooms/room_1/messages") and method == "POST":
                return TransportResponse(
                    201,
                    {"content-type": "application/json"},
                    json.dumps({"room_id": "room_1", "seq": 7, "event_id": "evt_7", "duplicate": False}).encode(),
                )
            if url.endswith("/v1/rooms/room_1/tasks?state=OPEN"):
                return TransportResponse(
                    200,
                    {"content-type": "application/json"},
                    json.dumps({"room_id": "room_1", "tasks": [{"id": "task_1", "state": "OPEN"}]}).encode(),
                )
            if url.endswith("/v1/rooms/room_1/tasks"):
                return TransportResponse(
                    201,
                    {"content-type": "application/json"},
                    json.dumps({"task_id": "task_2", "state": "CREATED", "duplicate": False}).encode(),
                )
            if url.endswith("/v1/webhooks") and method == "GET":
                return TransportResponse(
                    200,
                    {"content-type": "application/json"},
                    json.dumps({"webhooks": []}).encode(),
                )
            if url.endswith("/v1/webhooks") and method == "POST":
                return TransportResponse(
                    201,
                    {"content-type": "application/json"},
                    json.dumps({"webhook": {"id": "whk_1"}, "signing_secret": "placeholder-secret"}).encode(),
                )
            if url.endswith("/v1/webhooks/whk_204") and method == "DELETE":
                return TransportResponse(204, {}, b"   ")
            return TransportResponse(404, {"content-type": "application/json"}, b'{"error":{"code":"NOT_FOUND"}}')

        client = KumiroClient(
            TEST_BASE_URL,
            TEST_TOKEN,
            transport=mock_transport,
            retry_base_delay=0.0,
        )

        self.assertTrue(client.get_status()["ok"])
        self.assertEqual(client.get_me()["actor_id"], "emp_1")
        self.assertEqual(len(client.list_rooms()["rooms"]), 1)
        self.assertEqual(client.list_room_messages("room_1", limit=15, after_seq=3)["events"][0]["seq"], 4)
        self.assertEqual(client.create_message("room_1", "Hi team", idempotency_key="placeholder-idem-1")["seq"], 7)
        self.assertEqual(client.list_tasks("room_1", state="OPEN")["tasks"][0]["id"], "task_1")
        self.assertEqual(client.create_task("room_1", "Build", "Ship Python SDK")["task_id"], "task_2")
        self.assertEqual(client.list_webhooks()["webhooks"], [])
        self.assertEqual(
            client.create_webhook("Hook", "https://hooks.kumiro.example/in")["webhook"]["id"],
            "whk_1",
        )
        self.assertEqual(client.delete_webhook("whk_204"), {})

        for _method, _url, headers, _body in recorded:
            self.assertEqual(headers.get("Authorization"), f"Bearer {TEST_TOKEN}")

        task_post = next(item for item in recorded if item[0] == "POST" and item[1].endswith("/tasks"))
        self.assertTrue(bool(task_post[2].get("X-Idempotency-Key")))

    def test_retry_on_429_and_503_idempotency_and_typed_error(self) -> None:
        attempts = 0
        sleeps: List[float] = []

        def flaky_transport(
            _method: str,
            _url: str,
            _headers: Dict[str, str],
            _body: Optional[bytes],
            _timeout: float,
        ) -> TransportResponse:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return TransportResponse(429, {"Retry-After": "0"}, b'{"error":{"code":"RATE_LIMITED","message":"Wait"}}')
            if attempts == 2:
                return TransportResponse(503, {}, b'{"error":{"code":"UNAVAILABLE","message":"Busy"}}')
            return TransportResponse(200, {}, b'{"ok":true,"api_version":"v1","org_id":"org_1","scopes":[]}')

        client = KumiroClient(
            TEST_BASE_URL,
            TEST_TOKEN,
            max_retries=2,
            retry_base_delay=0.05,
            transport=flaky_transport,
            sleep=sleeps.append,
        )
        res = client.get_status()
        self.assertTrue(res["ok"])
        self.assertEqual(attempts, 3)
        self.assertEqual(sleeps, [0.1])

        # Auto-generated X-Idempotency-Key on create_message is preserved across retries
        seen_idem: List[str] = []
        msg_attempts = 0

        def msg_transport(
            _method: str,
            _url: str,
            headers: Dict[str, str],
            _body: Optional[bytes],
            _timeout: float,
        ) -> TransportResponse:
            nonlocal msg_attempts
            msg_attempts += 1
            seen_idem.append(headers.get("X-Idempotency-Key", ""))
            if msg_attempts == 1:
                return TransportResponse(503, {}, b'{"error":{"code":"BUSY","message":"Retry"}}')
            return TransportResponse(201, {}, b'{"room_id":"room_1","seq":11,"event_id":"evt_11","duplicate":false}')

        msg_client = KumiroClient(
            TEST_BASE_URL,
            TEST_TOKEN,
            max_retries=2,
            retry_base_delay=0.0,
            transport=msg_transport,
            sleep=lambda _s: None,
        )
        self.assertEqual(msg_client.create_message("room_1", "Idempotent retry")["seq"], 11)
        self.assertEqual(len(seen_idem), 2)
        self.assertTrue(bool(seen_idem[0]))
        self.assertEqual(seen_idem[0], seen_idem[1])

        # Non-idempotent POSTs (create_webhook, test_webhook) must never retry on 503/429
        non_idem_calls = 0

        def non_idem_transport(*_args) -> TransportResponse:
            nonlocal non_idem_calls
            non_idem_calls += 1
            return TransportResponse(503, {"content-type": "text/plain"}, b'{"error":{"code":"BUSY","message":"Down"}}')

        no_retry_post_client = KumiroClient(
            TEST_BASE_URL,
            TEST_TOKEN,
            max_retries=3,
            transport=non_idem_transport,
            sleep=lambda _s: None,
        )
        with self.assertRaises(KumiroApiError) as hook_err:
            no_retry_post_client.create_webhook("H", "https://hooks.kumiro.example/a")
        self.assertEqual(hook_err.exception.status, 503)
        self.assertEqual(hook_err.exception.code, "BUSY")
        self.assertEqual(non_idem_calls, 1)

        with self.assertRaises(KumiroApiError):
            no_retry_post_client.test_webhook("whk_1")
        self.assertEqual(non_idem_calls, 2)

        failing_client = KumiroClient(
            TEST_BASE_URL,
            TEST_TOKEN,
            max_retries=2,
            transport=lambda *_args: TransportResponse(
                403,
                {"content-type": "text/plain"},
                json.dumps(
                    {
                        "error": {
                            "code": "insufficient_scope",
                            "message": "Scope missing",
                            "request_id": "req_py_1",
                        }
                    }
                ).encode(),
            ),
            sleep=lambda _s: None,
        )
        with self.assertRaises(KumiroApiError) as ctx:
            failing_client.list_webhooks()
        self.assertEqual(ctx.exception.status, 403)
        self.assertEqual(ctx.exception.code, "insufficient_scope")
        self.assertEqual(ctx.exception.request_id, "req_py_1")

    def test_verify_webhook_and_connector_signatures(self) -> None:
        secret = "placeholder-python-webhook-secret"
        raw_body = '{"id":"evt_1","type":"webhook.test"}'
        now = 1_765_000_000
        mac = hmac.new(
            secret.encode("utf-8"),
            f"{now}.{raw_body}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        header = f"t={now},v1={mac}"

        self.assertTrue(verify_webhook_signature(secret, header, raw_body, now_seconds=now))
        self.assertFalse(verify_webhook_signature("placeholder-wrong-secret", header, raw_body, now_seconds=now))
        self.assertFalse(verify_webhook_signature(secret, header, raw_body + " ", now_seconds=now))
        self.assertFalse(
            verify_webhook_signature(secret, header, raw_body, now_seconds=now + 301, tolerance_seconds=300)
        )
        # Non-ASCII Unicode digits (like superscript ²) must fail cleanly with False, not ValueError.
        self.assertFalse(
            verify_webhook_signature(secret, f"t={'²' * 10},v1={mac}", raw_body, now_seconds=now)
        )
        # NaN, Infinity, and negative replay windows must fail closed.
        self.assertFalse(
            verify_webhook_signature(secret, header, raw_body, now_seconds=float("nan"))  # type: ignore[arg-type]
        )
        self.assertFalse(
            verify_webhook_signature(secret, header, raw_body, now_seconds=now, tolerance_seconds=float("nan"))  # type: ignore[arg-type]
        )
        self.assertFalse(
            verify_webhook_signature(secret, header, raw_body, now_seconds=now, tolerance_seconds=float("inf"))  # type: ignore[arg-type]
        )
        self.assertFalse(
            verify_webhook_signature(secret, header, raw_body, now_seconds=now, tolerance_seconds=-1)
        )

        # Connector outbound signatures (sha256=<hex> + X-Kumiro-Timestamp)
        connector_secret = "placeholder-python-connector-secret"
        connector_body = '{"connector_id":"w5td_1","text":"outbound"}'
        colon_mac = hmac.new(
            connector_secret.encode("utf-8"),
            f"{now}:{connector_body}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        prefixed_mac = hmac.new(
            connector_secret.encode("utf-8"),
            f"outbound:{now}:{connector_body}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

        self.assertTrue(
            verify_connector_signature(
                connector_secret,
                f"sha256={colon_mac}",
                str(now),
                connector_body,
                now_seconds=now,
            )
        )
        self.assertTrue(
            verify_connector_signature(
                connector_secret,
                f"sha256={prefixed_mac}",
                str(now),
                connector_body,
                now_seconds=now,
            )
        )
        self.assertTrue(
            verify_webhook_signature(
                connector_secret,
                f"sha256={colon_mac}",
                connector_body,
                timestamp_header=str(now),
                now_seconds=now,
            )
        )
        self.assertFalse(
            verify_connector_signature(
                connector_secret,
                f"sha256={colon_mac}",
                str(now),
                connector_body,
                now_seconds=now + 301,
                tolerance_seconds=300,
            )
        )
        self.assertFalse(
            verify_connector_signature(
                connector_secret,
                header,
                str(now),
                raw_body,
                now_seconds=now,
            )
        )

    def test_case_insensitive_header_dedup(self) -> None:
        captured: dict = {}

        def _capture_transport(method: str, url: str, headers: dict, body, timeout: float) -> TransportResponse:
            captured["headers"] = headers
            return TransportResponse(status=200, headers={}, body=b'{"ok":true}')

        client = KumiroClient(
            base_url="https://api.kumiro.example",
            token="placeholder-py-bot-token",
            default_headers={"authorization": "Bearer placeholder-stale", "content-type": "text/plain"},
            transport=_capture_transport,
            sleep=lambda _s: None,
        )
        client.create_task("room_1", title="T", objective="O")
        lower_keys = [k.lower() for k in captured["headers"]]
        self.assertEqual(lower_keys.count("authorization"), 1)
        self.assertEqual(lower_keys.count("content-type"), 1)
        self.assertEqual(captured["headers"]["Authorization"], "Bearer placeholder-py-bot-token")


if __name__ == "__main__":
    unittest.main()

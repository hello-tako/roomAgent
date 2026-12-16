from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from kumiro_sdk import (  # noqa: E402
    AsyncKumiroClient,
    AsyncStreamTransportResponse,
    KumiroApiError,
    KumiroClient,
    KumiroEvalResult,
    KumiroRoomEvent,
    KumiroSwarmRun,
    KumiroWorktreeReceipt,
    StreamTransportResponse,
    TransportResponse,
    normalize_dpop_htu,
)

BASE_URL = "https://api.kumiro.example"
TOKEN = "kmr_ett_" + ("b" * 48)
ORG_ID = "org_0123456789abcdef0123456789abcdef"
ROOM_ID = "room_0123456789abcdef0123456789abcdef"
TASK_ID = "task_0123456789abcdef0123456789abcdef"


def _v10_route_responder(
    method: str,
    url: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    recorded: List[Tuple[str, str, Dict[str, str], Optional[Dict[str, Any]]]],
) -> TransportResponse:
    parsed_body = json.loads(body.decode("utf-8")) if body else None
    recorded.append((method, url, dict(headers), parsed_body))

    def _ok(payload: Dict[str, Any], status: int = 200) -> TransportResponse:
        return TransportResponse(status, {"content-type": "application/json"}, json.dumps(payload).encode("utf-8"))

    if url.endswith("/activity"):
        return _ok({"ok": True, "activity_id": "act_py_1", "kind": "thought", "status": "running"})
    if url.endswith("/elicitations") and method == "POST":
        return _ok({"elicitation_id": "elc_1", "elicitation": {"id": "elc_1", "status": "pending"}}, 201)
    if url.endswith("/elicitations") and method == "GET":
        return _ok({"elicitations": [{"id": "elc_1", "elicitation_id": "elc_1", "status": "answered"}]})
    if url.endswith("/worktrees") and method == "POST":
        return _ok(
            {
                "worktree": {
                    "id": "wkt_py_1",
                    "status": "completed",
                    "exit_code": 0,
                    "network_policy": "isolated_no_internet",
                    "adapter": "cloudflare_container",
                    "stdout_log": "pytest ok",
                    "verified_receipt_sha256": "e" * 64,
                    "sandbox_verified": True,
                }
            },
            201,
        )
    if url.endswith("/worktrees/wkt_py_1/logs"):
        return _ok(
            {
                "worktree_id": "wkt_py_1",
                "status": "completed",
                "exit_code": 0,
                "network_policy": "isolated_no_internet",
                "adapter": "cloudflare_container",
                "stdout_log": "pytest ok",
                "verified_receipt_sha256": "e" * 64,
                "sandbox_verified": True,
            }
        )
    if url.endswith("/ephemeral-token"):
        return _ok({"id": "ett_1", "token": TOKEN, "dpop_jkt": "jkt_abc", "scopes": ["room.read"]}, 201)
    if url.endswith("/evals/run"):
        return _ok(
            {
                "eval": {
                    "id": "evl_py_1",
                    "room_id": ROOM_ID,
                    "rubric_name": "Zero Trust Gate",
                    "score": 94.5,
                    "threshold": 85.0,
                    "passed": True,
                    "judge_model": "deterministic",
                    "target_ref": "pr#99",
                    "rationale": "All checks passed",
                    "suite_id": "suite_1",
                }
            }
        )
    if url.endswith("/traces/spans"):
        return _ok({"trace_id": "trace_py_1234", "ingested": 1}, 201)
    if url.endswith("/traces/trace_py_1234/flamegraph"):
        return _ok({"trace_id": "trace_py_1234", "total_duration_ms": 310, "spans": []})
    if url.endswith("/finops/route"):
        return _ok({"requested_model": "claude-opus-4-6", "routed_model": "claude-sonnet-4-6"})
    if url.endswith("/finops/summary"):
        return _ok({"org_id": ORG_ID, "total_spent_microcents": 50_000})
    if url.endswith("/policies/simulate"):
        return _ok({"evaluated_events": 500, "would_forbid": 3})
    if "/memory/search" in url:
        return _ok({"notes": [{"id": "mem_1", "body": "Use DPoP"}], "count": 1})
    if url.endswith("/replays") and method == "POST":
        return _ok({"replay": {"id": "rpl_1", "slug": "py-replay"}}, 201)
    if url.endswith("/v1/public/replays/py-replay"):
        return _ok({"replay": {"id": "rpl_1", "slug": "py-replay"}, "steps": []})
    if url.endswith("/replays/py-replay/fork"):
        return _ok({"room_id": "room_forked_py"}, 201)
    if url.endswith("/mcp/routers"):
        return _ok({"routers": [{"id": "rtr_1", "name": "GitHub"}]})
    if url.endswith("/mcp/routers/rtr_1/invoke"):
        return _ok({"ok": True, "result": {"pulls": []}})
    if url.endswith("/acp"):
        assert parsed_body is not None
        if parsed_body.get("method") == "session/new":
            return _ok({"jsonrpc": "2.0", "id": parsed_body["id"], "result": {"sessionId": "acp_py_1", "head_seq": 2}})
        if parsed_body.get("method") == "session/prompt":
            if parsed_body.get("params", {}).get("text") == "BAD_PROMPT":
                return _ok({"jsonrpc": "2.0", "id": parsed_body["id"], "error": {"code": -32602, "message": "Invalid prompt"}})
            return _ok({"jsonrpc": "2.0", "id": parsed_body["id"], "result": {"sessionId": "acp_py_1", "seq": 3}})
    if url.endswith("/swarms") and method == "POST":
        return _ok(
            {
                "swarm": {
                    "id": "swm_py_1",
                    "room_id": ROOM_ID,
                    "goal": "Audit SDK",
                    "topology": "fan_out_debate_synthesize",
                    "status": "running",
                    "stage": "fan_out",
                    "round": 1,
                    "max_rounds": 3,
                },
                "branches": [{"branch_key": "a", "title": "A", "lease_globs": ["sdks/**"]}],
            },
            201,
        )
    if url.endswith("/swarms") and method == "GET":
        return _ok(
            {
                "swarms": [
                    {
                        "id": "swm_py_1",
                        "room_id": ROOM_ID,
                        "goal": "Audit SDK",
                        "status": "running",
                    }
                ]
            }
        )
    if url.endswith("/swarms/swm_py_1/advance"):
        return _ok(
            {
                "swarm": {
                    "id": "swm_py_1",
                    "room_id": ROOM_ID,
                    "goal": "Audit SDK",
                    "status": "completed",
                    "stage": "rubric_gate",
                },
                "branches": [],
                "eval_result": {"score": 95, "passed": True},
                "recovered_branches": ["a"],
            }
        )
    if url.endswith("/checkpoints"):
        return _ok({"checkpoint": {"id": "chk_py_1", "label": "v10-pre"}}, 201)
    if url.endswith("/checkpoints/chk_py_1/branch"):
        return _ok({"branch": {"id": "rbr_py_1", "name": "exp-1"}, "branch_room_id": "room_exp_1"}, 201)
    if "/kg/query" in url:
        return _ok({"nodes": [{"id": "kgn_1"}], "edges": [], "conflicts": []})
    if url.endswith("/compliance/evidence-bundles"):
        return _ok({"bundle": {"id": "ceb_1"}, "payload_json": {}, "markdown_report": "# EU AI Act"}, 201)
    if url.endswith("/watchdog/scan"):
        return _ok({"resilience_score": 100, "dry_run": True, "findings": [], "incidents_created": []})
    if url.endswith("/sla") and method == "PUT":
        return _ok({"seen_sla_ms": 15000})
    if "/policies/pol_1" in url and method == "PATCH":
        return _ok({"id": "pol_1", "enforcement_mode": "ENFORCE"})

    return TransportResponse(404, {"content-type": "application/json"}, b'{"error":{"code":"NOT_FOUND"}}')


class KumiroV10PythonSdkTests(unittest.TestCase):
    def test_dpop_hook_put_patch_and_retries(self) -> None:
        self.assertEqual(
            normalize_dpop_htu("https://api.kumiro.example/v1/rooms?limit=5#top"),
            "https://api.kumiro.example/v1/rooms",
        )

        proof_calls: List[Tuple[str, str, Optional[str]]] = []
        attempts = 0

        def dpop_provider(htm: str, htu: str, access_token: Optional[str]) -> str:
            proof_calls.append((htm, htu, access_token))
            return f"proof_{len(proof_calls)}_{htm}"

        seen_headers: List[Dict[str, str]] = []

        def transport(
            method: str,
            url: str,
            headers: Dict[str, str],
            body: Optional[bytes],
            _timeout: float,
        ) -> TransportResponse:
            nonlocal attempts
            attempts += 1
            seen_headers.append(dict(headers))
            if method == "PUT" and attempts == 1:
                return TransportResponse(503, {}, b'{"error":{"code":"BUSY","message":"Retry"}}')
            if method == "PATCH" and "no-idem" in url:
                return TransportResponse(503, {}, b'{"error":{"code":"BUSY","message":"Down"}}')
            return TransportResponse(200, {}, b'{"ok":true}')

        client = KumiroClient(
            BASE_URL,
            TOKEN,
            max_retries=2,
            retry_base_delay=0.0,
            transport=transport,
            sleep=lambda _s: None,
            dpop_proof_provider=dpop_provider,
        )

        self.assertEqual(client.auth_scheme, "DPoP")
        res = client.request("PUT", f"/v1/rooms/{ROOM_ID}/sla?foo=1", payload={"seen_sla_ms": 5000})
        self.assertTrue(res["ok"])
        self.assertEqual(attempts, 2)
        self.assertEqual(seen_headers[0]["Authorization"], f"DPoP {TOKEN}")
        self.assertEqual(seen_headers[0]["DPoP"], "proof_1_PUT")
        self.assertEqual(seen_headers[1]["DPoP"], "proof_2_PUT")
        self.assertEqual(proof_calls[0][1], f"{BASE_URL}/v1/rooms/{ROOM_ID}/sla")

        # PATCH without idempotency key does NOT retry
        with self.assertRaises(KumiroApiError) as err:
            client.request("PATCH", f"/orgs/{ORG_ID}/policies/no-idem", payload={"mode": "ENFORCE"})
        self.assertEqual(err.exception.status, 503)
        self.assertEqual(attempts, 3)

        # auth_scheme="DPoP" without provider raises ValueError
        with self.assertRaises(ValueError):
            KumiroClient(BASE_URL, TOKEN, auth_scheme="DPoP")

    def test_normalize_dpop_htu_host_case_default_port_ipv6_and_userinfo(self) -> None:
        self.assertEqual(
            normalize_dpop_htu("HTTPS://API.KUMIRO.EXAMPLE:443/v1/rooms?limit=5#top"),
            "https://api.kumiro.example/v1/rooms",
        )
        self.assertEqual(
            normalize_dpop_htu("HTTP://LOCALHOST:80/v1/rooms"),
            "http://localhost/v1/rooms",
        )
        self.assertEqual(
            normalize_dpop_htu("https://API.KUMIRO.EXAMPLE:8443/v1/rooms"),
            "https://api.kumiro.example:8443/v1/rooms",
        )
        self.assertEqual(
            normalize_dpop_htu("http://LOCALHOST:443/v1/rooms"),
            "http://localhost:443/v1/rooms",
        )
        self.assertEqual(
            normalize_dpop_htu("https://[2001:DB8::1]:443/v1/rooms"),
            "https://[2001:db8::1]/v1/rooms",
        )
        self.assertEqual(
            normalize_dpop_htu("https://[2001:DB8::1]:8443/v1/rooms"),
            "https://[2001:db8::1]:8443/v1/rooms",
        )
        self.assertEqual(
            normalize_dpop_htu("https://API.KUMIRO.EXAMPLE/v1/%7euser/%2f"),
            "https://api.kumiro.example/v1/~user/%2F",
        )

        for bad_url in (
            "https://user:pass@api.kumiro.example/v1/rooms",
            "https://user@api.kumiro.example/v1/rooms",
            "https://:pass@api.kumiro.example/v1/rooms",
            "https://@api.kumiro.example/v1/rooms",
            "https://api.kumiro.example:notaport/v1/rooms",
        ):
            with self.subTest(bad_url=bad_url):
                with self.assertRaises(ValueError):
                    normalize_dpop_htu(bad_url)

    def test_chunked_sse_stream_room_events(self) -> None:
        closed = False
        captured: Dict[str, Any] = {}

        def stream_transport(
            method: str, url: str, headers: Dict[str, str], _timeout: float
        ) -> StreamTransportResponse:
            captured["method"] = method
            captured["url"] = url
            captured["headers"] = dict(headers)

            def _close() -> None:
                nonlocal closed
                closed = True

            # Split multi-byte UTF-8 emoji and frame boundaries across chunks
            raw_stream = (
                'event: ready\ndata: {"room_id":"r1","head_seq":5}\n\n'
                ": keepalive 999\n\n"
                'id: 6\nevent: message.created\ndata: {"type":"message.created","event_id":"evt_6","seq":6,"data":{"body":"Ship 🚀"}}\n\n'
                'id: 7\nevent: agent.activity\ndata: {"type":"agent.activity","event_id":"evt_7","seq":7,"data":{"kind":"tool_call","summary":"Running tests"}}\n\n'
            ).encode("utf-8")
            chunks = [raw_stream[i : i + 17] for i in range(0, len(raw_stream), 17)]
            return StreamTransportResponse(200, {"content-type": "text/event-stream"}, chunks, close=_close)

        client = KumiroClient(
            BASE_URL,
            TOKEN,
            stream_transport=stream_transport,
            dpop_proof_provider=lambda htm, htu, _tok: f"sse_proof_{htm}_{htu}",
        )

        events = list(client.stream_room_events(ROOM_ID, since_seq=5))
        self.assertTrue(closed)
        self.assertEqual(captured["url"], f"{BASE_URL}/v1/rooms/{ROOM_ID}/events?since_seq=5")
        self.assertEqual(captured["headers"]["Last-Event-Id"], "5")
        self.assertEqual(captured["headers"]["Accept"], "text/event-stream")
        self.assertTrue(captured["headers"]["DPoP"].startswith("sse_proof_GET_"))
        self.assertEqual(len(events), 2)
        self.assertIsInstance(events[0], KumiroRoomEvent)
        self.assertEqual(events[0].seq, 6)
        self.assertEqual(events[0].data["body"], "Ship 🚀")
        self.assertEqual(events[1].type, "agent.activity")
        self.assertEqual(events[1]["seq"], 7)

    def test_all_v10_sync_methods_and_dataclasses(self) -> None:
        recorded: List[Tuple[str, str, Dict[str, str], Optional[Dict[str, Any]]]] = []

        def mock_transport(
            method: str, url: str, headers: Dict[str, str], body: Optional[bytes], _timeout: float
        ) -> TransportResponse:
            return _v10_route_responder(method, url, headers, body, recorded)

        client = KumiroClient(BASE_URL, TOKEN, transport=mock_transport, retry_base_delay=0.0)

        self.assertEqual(
            client.emit_activity(ORG_ID, ROOM_ID, kind="thought", summary="Planning")["activity_id"],
            "act_py_1",
        )
        self.assertEqual(
            client.request_input(ORG_ID, ROOM_ID, question="Ship?", options=[{"id": "y", "label": "Yes"}])["elicitation_id"],
            "elc_1",
        )
        self.assertEqual(client.get_elicitation(ORG_ID, ROOM_ID, "elc_1")["status"], "answered")  # type: ignore[index]
        self.assertIsNone(client.get_elicitation(ORG_ID, ROOM_ID, "elc_missing"))

        wt = client.exec_worktree(
            ORG_ID, ROOM_ID, repo_slug="acme/repo", branch_name="feat/v10", command="pytest"
        )
        self.assertIsInstance(wt, KumiroWorktreeReceipt)
        self.assertEqual(wt.worktree_id, "wkt_py_1")
        self.assertTrue(wt.sandbox_verified)
        self.assertEqual(wt["exit_code"], 0)

        wt_logs = client.get_worktree_logs(ORG_ID, ROOM_ID, "wkt_py_1")
        self.assertEqual(wt_logs.stdout_log, "pytest ok")

        tok = client.exchange_task_token(ORG_ID, ROOM_ID, TASK_ID, scopes=["room.read"], dpop_jkt="jkt_abc")
        self.assertEqual(tok["id"], "ett_1")

        evl = client.run_eval(ORG_ID, ROOM_ID, target_ref="pr#99", candidate={"content": "clean"})
        self.assertIsInstance(evl, KumiroEvalResult)
        self.assertTrue(evl.passed)
        self.assertEqual(evl.score, 94.5)

        self.assertEqual(
            client.emit_trace_spans(
                ORG_ID,
                ROOM_ID,
                trace_id="trace_py_1234",
                spans=[{"span_id": "sp_1", "name": "step", "duration_ms": 100}],
                traceparent="00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            )["ingested"],
            1,
        )
        self.assertEqual(client.get_trace_flamegraph(ORG_ID, ROOM_ID, "trace_py_1234")["total_duration_ms"], 310)
        self.assertEqual(
            client.route_model(ORG_ID, room_id=ROOM_ID, requested_model="claude-opus-4-6")["routed_model"],
            "claude-sonnet-4-6",
        )
        self.assertEqual(client.get_finops_summary(ORG_ID)["total_spent_microcents"], 50_000)
        self.assertEqual(client.simulate_policy(ORG_ID, max_events=500)["would_forbid"], 3)
        self.assertEqual(client.search_memory(ORG_ID, ROOM_ID, q="DPoP", kind="decision", limit=5)["count"], 1)
        self.assertEqual(client.create_replay(ORG_ID, ROOM_ID, title="Py Replay")["replay"]["slug"], "py-replay")
        self.assertEqual(client.get_public_replay("py-replay")["replay"]["id"], "rpl_1")
        self.assertEqual(client.fork_replay(ORG_ID, "py-replay", room_name="Fork")["room_id"], "room_forked_py")
        self.assertEqual(len(client.list_mcp_routers(ORG_ID)["routers"]), 1)
        self.assertEqual(len(client.list_mcp_routers(ORG_ID, room_id=ROOM_ID)["routers"]), 1)
        self.assertTrue(
            client.invoke_mcp_router(ORG_ID, "rtr_1", tool_name="list_prs", room_id=ROOM_ID)["ok"]
        )
        self.assertEqual(client.create_acp_session(ORG_ID, room_id=ROOM_ID)["sessionId"], "acp_py_1")
        self.assertEqual(
            client.send_acp_prompt(ORG_ID, room_id=ROOM_ID, session_id="acp_py_1", text="Hi")["seq"],
            3,
        )
        with self.assertRaises(KumiroApiError):
            client.send_acp_prompt(ORG_ID, room_id=ROOM_ID, text="BAD_PROMPT")

        swarm = client.create_swarm(
            ORG_ID,
            ROOM_ID,
            goal="Audit SDK",
            branches=[{"branch_key": "a", "title": "A", "lease_globs": ["sdks/**"]}],
        )
        self.assertIsInstance(swarm, KumiroSwarmRun)
        self.assertEqual(swarm.id, "swm_py_1")
        self.assertEqual(len(swarm.branches), 1)
        swarms = client.list_swarms(ORG_ID, ROOM_ID)
        self.assertEqual(len(swarms), 1)
        self.assertIsInstance(swarms[0], KumiroSwarmRun)
        advanced = client.advance_swarm(ORG_ID, ROOM_ID, "swm_py_1", recover_stale=True)
        self.assertEqual(advanced.status, "completed")
        self.assertEqual(advanced.recovered_branches, ["a"])

        self.assertEqual(client.create_checkpoint(ORG_ID, ROOM_ID, label="v10-pre")["checkpoint"]["id"], "chk_py_1")
        self.assertEqual(
            client.create_room_branch(ORG_ID, ROOM_ID, "chk_py_1", name="exp-1")["branch_room_id"],
            "room_exp_1",
        )
        self.assertEqual(
            len(client.query_knowledge_graph(ORG_ID, ROOM_ID, q="dpop", include_inherited=True)["nodes"]),
            1,
        )
        self.assertIn("EU AI Act", client.generate_compliance_bundle(ORG_ID, framework="eu_ai_act")["markdown_report"])
        self.assertEqual(client.run_watchdog_scan(ORG_ID, ROOM_ID, dry_run=True)["resilience_score"], 100)

    def test_async_kumiro_client_both_thread_default_and_native_async_transports(self) -> None:
        async def _run() -> None:
            recorded: List[Tuple[str, str, Dict[str, str], Optional[Dict[str, Any]]]] = []

            def sync_mock(
                method: str, url: str, headers: Dict[str, str], body: Optional[bytes], _timeout: float
            ) -> TransportResponse:
                return _v10_route_responder(method, url, headers, body, recorded)

            # 1. Default stdlib asyncio.to_thread path (wrapping sync transport)
            async with AsyncKumiroClient(BASE_URL, TOKEN, transport=sync_mock) as thread_client:
                wt = await thread_client.exec_worktree(
                    ORG_ID, ROOM_ID, repo_slug="acme/repo", branch_name="main", command="pytest"
                )
                self.assertIsInstance(wt, KumiroWorktreeReceipt)
                self.assertEqual(wt.worktree_id, "wkt_py_1")
                evl = await thread_client.run_eval(
                    ORG_ID, ROOM_ID, target_ref="pr#99", candidate={"content": "ok"}
                )
                self.assertTrue(evl.passed)
                swarm = await thread_client.create_swarm(
                    ORG_ID,
                    ROOM_ID,
                    goal="Audit SDK",
                    branches=[{"branch_key": "a", "title": "A", "lease_globs": ["sdks/**"]}],
                )
                self.assertEqual(swarm.id, "swm_py_1")

            # 2. Pluggable native async_transport + async_stream_transport + async DPoP hook
            async def async_dpop(htm: str, htu: str, _token: Optional[str]) -> str:
                await asyncio.sleep(0)
                return f"async_dpop_{htm}_{htu}"

            async def async_transport(
                method: str, url: str, headers: Dict[str, str], body: Optional[bytes], _timeout: float
            ) -> TransportResponse:
                await asyncio.sleep(0)
                return _v10_route_responder(method, url, headers, body, recorded)

            async def async_stream_transport(
                _method: str, _url: str, headers: Dict[str, str], _timeout: float
            ) -> AsyncStreamTransportResponse:
                self.assertTrue(headers["DPoP"].startswith("async_dpop_GET_"))
                self.assertEqual(headers["Last-Event-Id"], "20")

                async def _chunks() -> AsyncIterator[bytes]:
                    yield b'id: 21\nevent: message.created\ndata: {"type":"message.created","event_id":"evt_21","seq":21,"data":{"body":"async sse"}}\n\n'

                return AsyncStreamTransportResponse(200, {"content-type": "text/event-stream"}, _chunks())

            async with AsyncKumiroClient(
                BASE_URL,
                TOKEN,
                async_transport=async_transport,
                async_stream_transport=async_stream_transport,
                dpop_proof_provider=async_dpop,
            ) as native_client:
                scan = await native_client.run_watchdog_scan(ORG_ID, ROOM_ID, dry_run=True)
                self.assertEqual(scan["resilience_score"], 100)
                streamed: List[KumiroRoomEvent] = []
                async for ev in native_client.stream_room_events(ROOM_ID, since_seq=20):
                    streamed.append(ev)
                self.assertEqual(len(streamed), 1)
                self.assertEqual(streamed[0].seq, 21)
                self.assertEqual(streamed[0].data["body"], "async sse")

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()

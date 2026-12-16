from __future__ import annotations

import hashlib
import hmac
import json
import math
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Union

RETRYABLE_STATUS_CODES = {429, 503}
MAX_RETRY_CAP = 5
MAX_RETRY_DELAY_SECONDS = 5.0
DEFAULT_REPLAY_TOLERANCE_SECONDS = 300


@dataclass
class TransportResponse:
    status: int
    headers: Dict[str, str]
    body: bytes


TransportCallable = Callable[
    [str, str, Dict[str, str], Optional[bytes], float],
    TransportResponse,
]


class KumiroApiError(Exception):
    """Typed error raised when Kumiro Public API returns a non-2xx response."""

    def __init__(
        self,
        message: str,
        *,
        status: int,
        code: str,
        request_id: Optional[str] = None,
        details: Any = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.request_id = request_id
        self.details = details


def _default_transport(
    method: str,
    url: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    timeout: float,
) -> TransportResponse:
    req = urllib.request.Request(url=url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return TransportResponse(
                status=int(resp.status),
                headers=resp_headers,
                body=resp.read(),
            )
    except urllib.error.HTTPError as exc:
        resp_headers = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        return TransportResponse(
            status=int(exc.code),
            headers=resp_headers,
            body=exc.read() if exc.fp is not None else b"",
        )


def _compute_retry_delay(
    headers: Dict[str, str],
    attempt: int,
    base_delay: float,
) -> float:
    retry_after = headers.get("retry-after")
    if retry_after is not None:
        try:
            parsed = float(retry_after.strip())
            if math.isfinite(parsed) and parsed >= 0:
                return min(MAX_RETRY_DELAY_SECONDS, parsed)
        except ValueError:
            pass
    return min(MAX_RETRY_DELAY_SECONDS, max(0.0, base_delay) * (2**attempt))


def _parse_error(status: int, body: bytes) -> KumiroApiError:
    code = f"HTTP_{status}"
    message = f"Kumiro API request failed with status {status}."
    request_id: Optional[str] = None
    details: Any = None
    if body:
        try:
            decoded = body.decode("utf-8").strip()
            if decoded:
                try:
                    parsed = json.loads(decoded)
                    err = parsed.get("error") if isinstance(parsed, dict) else None
                    if isinstance(err, dict):
                        if isinstance(err.get("code"), str) and err["code"]:
                            code = err["code"]
                        if isinstance(err.get("message"), str) and err["message"]:
                            message = err["message"]
                        if isinstance(err.get("request_id"), str) and err["request_id"]:
                            request_id = err["request_id"]
                        if "details" in err:
                            details = err["details"]
                except json.JSONDecodeError:
                    message = decoded[:300]
        except UnicodeDecodeError:
            pass
    return KumiroApiError(
        message,
        status=status,
        code=code,
        request_id=request_id,
        details=details,
    )


def _is_within_replay_window(
    ts: int,
    now_seconds: Optional[Union[int, float]],
    tolerance_seconds: Union[int, float],
) -> bool:
    if (
        isinstance(tolerance_seconds, bool)
        or not isinstance(tolerance_seconds, (int, float))
        or not math.isfinite(tolerance_seconds)
        or tolerance_seconds < 0
    ):
        return False
    current: Union[int, float] = int(time.time()) if now_seconds is None else now_seconds
    if (
        isinstance(current, bool)
        or not isinstance(current, (int, float))
        or not math.isfinite(current)
    ):
        return False
    return abs(current - ts) <= tolerance_seconds


def verify_connector_signature(
    secret: str,
    signature_header: Optional[str],
    timestamp_header: Optional[str],
    raw_body: Union[str, bytes],
    *,
    tolerance_seconds: Union[int, float] = DEFAULT_REPLAY_TOLERANCE_SECONDS,
    now_seconds: Optional[Union[int, float]] = None,
) -> bool:
    """Verify a Kumiro connector outbound signature (sha256=<hex> + X-Kumiro-Timestamp)."""
    if not secret or not signature_header or not timestamp_header:
        return False

    sig = signature_header.strip()
    if len(sig) != 71 or not sig.lower().startswith("sha256="):
        return False
    digest_hex = sig[7:]
    try:
        bytes.fromhex(digest_hex)
    except ValueError:
        return False

    ts_str = timestamp_header.strip()
    if not ts_str.isascii() or not ts_str.isdigit() or len(ts_str) < 10 or len(ts_str) > 12:
        return False

    ts = int(ts_str)
    if not _is_within_replay_window(ts, now_seconds, tolerance_seconds):
        return False

    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else raw_body
    secret_bytes = secret.encode("utf-8")
    expected_colon = hmac.new(
        secret_bytes, f"{ts}:".encode("utf-8") + body_bytes, hashlib.sha256
    ).hexdigest()
    expected_prefixed = hmac.new(
        secret_bytes, f"outbound:{ts}:".encode("utf-8") + body_bytes, hashlib.sha256
    ).hexdigest()
    lower_digest = digest_hex.lower()
    match_colon = hmac.compare_digest(expected_colon, lower_digest)
    match_prefixed = hmac.compare_digest(expected_prefixed, lower_digest)
    return match_colon or match_prefixed


def verify_webhook_signature(
    secret: str,
    signature_header: Optional[str],
    raw_body: Union[str, bytes],
    *,
    tolerance_seconds: Union[int, float] = DEFAULT_REPLAY_TOLERANCE_SECONDS,
    now_seconds: Optional[Union[int, float]] = None,
    timestamp_header: Optional[str] = None,
) -> bool:
    """Verify an X-Kumiro-Signature header (t=<ts>,v1=<hmac-sha256> or connector sha256=<hmac-sha256>)."""
    if not secret or not signature_header:
        return False

    trimmed_sig = signature_header.strip()
    if timestamp_header is not None and trimmed_sig.lower().startswith("sha256="):
        return verify_connector_signature(
            secret,
            trimmed_sig,
            timestamp_header,
            raw_body,
            tolerance_seconds=tolerance_seconds,
            now_seconds=now_seconds,
        )

    ts_part: Optional[str] = None
    v1_part: Optional[str] = None
    for part in signature_header.split(","):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        key = k.strip()
        val = v.strip()
        if key == "t" and val:
            ts_part = val
        elif key == "v1" and val:
            v1_part = val

    if not ts_part or not v1_part or not ts_part.isascii() or not ts_part.isdigit():
        return False
    if len(ts_part) < 10 or len(ts_part) > 12 or len(v1_part) != 64:
        return False
    try:
        bytes.fromhex(v1_part)
    except ValueError:
        return False

    ts = int(ts_part)
    if not _is_within_replay_window(ts, now_seconds, tolerance_seconds):
        return False

    body_bytes = raw_body.encode("utf-8") if isinstance(raw_body, str) else raw_body
    signed_payload = f"{ts}.".encode("utf-8") + body_bytes
    expected = hmac.new(secret.encode("utf-8"), signed_payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, v1_part.lower())


class KumiroClient:
    """Stdlib-only Python client for Kumiro Public API v1."""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 15.0,
        max_retries: int = 2,
        retry_base_delay: float = 0.1,
        transport: Optional[TransportCallable] = None,
        sleep: Callable[[float], None] = time.sleep,
        default_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        if not base_url:
            raise ValueError("KumiroClient requires base_url.")
        if not token:
            raise ValueError("KumiroClient requires token.")
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.max_retries = max(0, min(MAX_RETRY_CAP, int(max_retries)))
        self.retry_base_delay = retry_base_delay
        self._transport = transport or _default_transport
        self._sleep = sleep
        self._default_headers = dict(default_headers or {})

    def _request(
        self,
        method: str,
        path: str,
        *,
        payload: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        normalized_path = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{normalized_path}"
        headers: Dict[str, str] = {}
        seen_lower: Dict[str, str] = {}
        for k, v in {
            "Accept": "application/json",
            **self._default_headers,
            "Authorization": f"Bearer {self.token}",
        }.items():
            lk = k.lower()
            if lk in seen_lower:
                del headers[seen_lower[lk]]
            seen_lower[lk] = k
            headers[k] = v
        if idempotency_key:
            for existing_k in [key for key in headers if key.lower() == "x-idempotency-key"]:
                del headers[existing_k]
            headers["X-Idempotency-Key"] = idempotency_key

        encoded_body: Optional[bytes] = None
        if payload is not None:
            for existing_k in [key for key in headers if key.lower() == "content-type"]:
                del headers[existing_k]
            headers["Content-Type"] = "application/json"
            encoded_body = json.dumps(payload).encode("utf-8")

        has_idempotency_key = any(
            k.lower() == "x-idempotency-key" and bool(v.strip()) for k, v in headers.items()
        )
        effective_max_retries = (
            self.max_retries if (method.upper() != "POST" or has_idempotency_key) else 0
        )

        for attempt in range(effective_max_retries + 1):
            resp = self._transport(method, url, headers, encoded_body, self.timeout)
            lower_headers = {k.lower(): v for k, v in resp.headers.items()}
            if 200 <= resp.status < 300:
                if resp.status == 204 or not resp.body or not resp.body.strip():
                    return {}
                parsed = json.loads(resp.body.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {"data": parsed}

            if resp.status in RETRYABLE_STATUS_CODES and attempt < effective_max_retries:
                delay = _compute_retry_delay(lower_headers, attempt, self.retry_base_delay)
                if delay > 0:
                    self._sleep(delay)
                continue

            raise _parse_error(resp.status, resp.body)

        raise KumiroApiError("Retry budget exhausted.", status=503, code="RETRY_EXHAUSTED")

    def get_status(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/status")

    def get_me(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/me")

    def list_rooms(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/rooms")

    def list_room_messages(
        self,
        room_id: str,
        *,
        limit: Optional[int] = None,
        after_seq: Optional[int] = None,
    ) -> Dict[str, Any]:
        encoded_room = urllib.parse.quote(room_id, safe="")
        params: Dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if after_seq is not None:
            params["after_seq"] = after_seq
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._request("GET", f"/v1/rooms/{encoded_room}/messages{query}")

    def create_message(
        self,
        room_id: str,
        text: str,
        *,
        reply_to_seq: Optional[int] = None,
        task_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"text": text}
        if reply_to_seq is not None:
            body["reply_to_seq"] = reply_to_seq
        if task_id is not None:
            body["task_id"] = task_id
        encoded_room = urllib.parse.quote(room_id, safe="")
        resolved_key = (idempotency_key or "").strip() or str(uuid.uuid4())
        return self._request(
            "POST",
            f"/v1/rooms/{encoded_room}/messages",
            payload=body,
            idempotency_key=resolved_key,
        )

    def list_tasks(self, room_id: str, *, state: Optional[str] = None) -> Dict[str, Any]:
        encoded_room = urllib.parse.quote(room_id, safe="")
        query = f"?{urllib.parse.urlencode({'state': state})}" if state else ""
        return self._request("GET", f"/v1/rooms/{encoded_room}/tasks{query}")

    def create_task(
        self,
        room_id: str,
        title: str,
        objective: str,
        *,
        depends_on: Optional[List[str]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"title": title, "objective": objective}
        if depends_on is not None:
            body["depends_on"] = depends_on
        encoded_room = urllib.parse.quote(room_id, safe="")
        resolved_key = (idempotency_key or "").strip() or str(uuid.uuid4())
        return self._request(
            "POST",
            f"/v1/rooms/{encoded_room}/tasks",
            payload=body,
            idempotency_key=resolved_key,
        )

    def list_webhooks(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/webhooks")

    def create_webhook(
        self,
        name: str,
        target_url: str,
        *,
        events: Optional[List[str]] = None,
        secret: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"name": name, "target_url": target_url}
        if events is not None:
            body["events"] = events
        if secret is not None:
            body["secret"] = secret
        return self._request("POST", "/v1/webhooks", payload=body)

    def delete_webhook(self, webhook_id: str) -> Dict[str, Any]:
        encoded_id = urllib.parse.quote(webhook_id, safe="")
        return self._request("DELETE", f"/v1/webhooks/{encoded_id}")

    def test_webhook(self, webhook_id: str) -> Dict[str, Any]:
        encoded_id = urllib.parse.quote(webhook_id, safe="")
        return self._request("POST", f"/v1/webhooks/{encoded_id}/test")

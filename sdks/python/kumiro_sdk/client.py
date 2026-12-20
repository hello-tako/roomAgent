from __future__ import annotations

import asyncio
import codecs
import hashlib
import hmac
import inspect
import json
import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import asdict, dataclass, field
from typing import (
    Any,
    AsyncIterator,
    Awaitable,
    Callable,
    Dict,
    Iterable,
    Iterator,
    List,
    Optional,
    Union,
)

RETRYABLE_STATUS_CODES = {429, 503}
MAX_RETRY_CAP = 5
MAX_RETRY_DELAY_SECONDS = 5.0
DEFAULT_REPLAY_TOLERANCE_SECONDS = 300
_PCT_ENCODED_RE = re.compile(r"%([0-9A-Fa-f]{2})")


@dataclass
class TransportResponse:
    status: int
    headers: Dict[str, str]
    body: bytes


@dataclass
class StreamTransportResponse:
    status: int
    headers: Dict[str, str]
    chunks: Iterable[bytes]
    close: Optional[Callable[[], None]] = None


@dataclass
class AsyncStreamTransportResponse:
    status: int
    headers: Dict[str, str]
    chunks: AsyncIterator[bytes]
    close: Optional[Callable[[], Awaitable[None]]] = None


TransportCallable = Callable[
    [str, str, Dict[str, str], Optional[bytes], float],
    TransportResponse,
]

StreamTransportCallable = Callable[
    [str, str, Dict[str, str], float],
    StreamTransportResponse,
]

AsyncTransportCallable = Callable[
    [str, str, Dict[str, str], Optional[bytes], float],
    Awaitable[TransportResponse],
]

AsyncStreamTransportCallable = Callable[
    [str, str, Dict[str, str], float],
    Awaitable[AsyncStreamTransportResponse],
]

DpopProofProvider = Callable[[str, str, Optional[str]], str]
AsyncDpopProofProvider = Callable[[str, str, Optional[str]], Union[str, Awaitable[str]]]


class _DictAccessMixin:
    """Allows dataclass models to support both attribute access and dict-like key lookups."""

    raw: Dict[str, Any]

    def to_dict(self) -> Dict[str, Any]:
        result = dict(self.raw)
        for key, value in asdict(self).items():  # type: ignore[call-overload]
            if key != "raw":
                result.setdefault(key, value)
        return result

    def __getitem__(self, key: str) -> Any:
        if key != "raw" and hasattr(self, key):
            return getattr(self, key)
        return self.raw[key]

    def get(self, key: str, default: Any = None) -> Any:
        if key != "raw" and hasattr(self, key):
            return getattr(self, key)
        return self.raw.get(key, default)


@dataclass
class KumiroRoomEvent(_DictAccessMixin):
    type: str
    event_id: str
    seq: int
    data: Dict[str, Any] = field(default_factory=dict)
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(
        cls,
        payload: Dict[str, Any],
        *,
        fallback_event: str = "",
        fallback_id: str = "",
    ) -> KumiroRoomEvent:
        raw_seq = payload.get("seq")
        if isinstance(raw_seq, int) and not isinstance(raw_seq, bool):
            seq = raw_seq
        elif fallback_id.isdigit():
            seq = int(fallback_id)
        else:
            seq = 0
        ev_type = payload.get("type")
        if not isinstance(ev_type, str) or not ev_type:
            ev_type = fallback_event or "message"
        ev_id = payload.get("event_id")
        if not isinstance(ev_id, str) or not ev_id:
            ev_id = fallback_id or f"sse_{seq}"
        raw_data = payload.get("data")
        data = raw_data if isinstance(raw_data, dict) else dict(payload)
        return cls(
            type=ev_type,
            event_id=ev_id,
            seq=seq,
            data=data,
            raw=dict(payload),
        )


@dataclass
class KumiroWorktreeReceipt(_DictAccessMixin):
    worktree_id: str
    status: str
    exit_code: int
    network_policy: str = "isolated_no_internet"
    adapter: str = "mock"
    stdout_log: str = ""
    verified_receipt_sha256: Optional[str] = None
    sandbox_verified: bool = False
    created_at: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> KumiroWorktreeReceipt:
        nested = payload.get("worktree")
        src = nested if isinstance(nested, dict) else payload
        worktree_id = str(src.get("worktree_id") or src.get("id") or "")
        receipt = src.get("verified_receipt_sha256")
        receipt_str = receipt if isinstance(receipt, str) and receipt else None
        sandbox_verified = (
            bool(src["sandbox_verified"])
            if "sandbox_verified" in src
            else bool(receipt_str)
        )
        return cls(
            worktree_id=worktree_id,
            status=str(src.get("status") or ""),
            exit_code=int(src.get("exit_code", 0)),
            network_policy=str(src.get("network_policy") or "isolated_no_internet"),
            adapter=str(src.get("adapter") or "mock"),
            stdout_log=str(src.get("stdout_log") or ""),
            verified_receipt_sha256=receipt_str,
            sandbox_verified=sandbox_verified,
            created_at=src.get("created_at") if isinstance(src.get("created_at"), str) else None,
            raw=dict(payload),
        )


@dataclass
class KumiroEvalResult(_DictAccessMixin):
    id: str
    room_id: str
    rubric_name: str
    score: float
    threshold: float
    passed: bool
    judge_model: str = ""
    target_ref: str = ""
    rationale: str = ""
    suite_id: Optional[str] = None
    details: Dict[str, Any] = field(default_factory=dict)
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> KumiroEvalResult:
        nested = payload.get("eval")
        src = nested if isinstance(nested, dict) else payload
        details = src.get("details")
        return cls(
            id=str(src.get("id") or ""),
            room_id=str(src.get("room_id") or ""),
            rubric_name=str(src.get("rubric_name") or ""),
            score=float(src.get("score", 0.0)),
            threshold=float(src.get("threshold", 0.0)),
            passed=bool(src.get("passed", payload.get("passed", False))),
            judge_model=str(src.get("judge_model") or ""),
            target_ref=str(src.get("target_ref") or ""),
            rationale=str(src.get("rationale") or ""),
            suite_id=src.get("suite_id") if isinstance(src.get("suite_id"), str) else None,
            details=details if isinstance(details, dict) else {},
            raw=dict(payload),
        )


@dataclass
class KumiroSwarmRun(_DictAccessMixin):
    id: str
    room_id: str
    goal: str
    topology: str = "fan_out_debate_synthesize"
    status: str = "running"
    stage: str = "fan_out"
    round: int = 1
    max_rounds: int = 3
    total_budget_microcents: int = 0
    spent_microcents: int = 0
    branches: List[Dict[str, Any]] = field(default_factory=list)
    eval_result: Optional[Dict[str, Any]] = None
    recovered_branches: List[str] = field(default_factory=list)
    raw: Dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, payload: Dict[str, Any]) -> KumiroSwarmRun:
        nested = payload.get("swarm")
        src = nested if isinstance(nested, dict) else payload
        raw_branches = payload.get("branches", src.get("branches", []))
        branches = [b for b in raw_branches if isinstance(b, dict)] if isinstance(raw_branches, list) else []
        raw_eval = payload.get("eval_result", src.get("eval_result"))
        raw_recovered = payload.get("recovered_branches", [])
        recovered = (
            [str(item) for item in raw_recovered]
            if isinstance(raw_recovered, list)
            else []
        )
        return cls(
            id=str(src.get("id") or ""),
            room_id=str(src.get("room_id") or ""),
            goal=str(src.get("goal") or ""),
            topology=str(src.get("topology") or "fan_out_debate_synthesize"),
            status=str(src.get("status") or "running"),
            stage=str(src.get("stage") or "fan_out"),
            round=int(src.get("round", 1)),
            max_rounds=int(src.get("max_rounds", 3)),
            total_budget_microcents=int(src.get("total_budget_microcents", 0)),
            spent_microcents=int(src.get("spent_microcents", 0)),
            branches=branches,
            eval_result=raw_eval if isinstance(raw_eval, dict) else None,
            recovered_branches=recovered,
            raw=dict(payload),
        )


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


def _is_unreserved_rfc3986_byte(byte_val: int) -> bool:
    return (
        (0x41 <= byte_val <= 0x5A)
        or (0x61 <= byte_val <= 0x7A)
        or (0x30 <= byte_val <= 0x39)
        or byte_val in (0x2D, 0x2E, 0x5F, 0x7E)
    )


def normalize_dpop_htu(raw_url: str) -> str:
    """Normalize a URL to RFC 9449 Section 4.2 htu (strip query/fragment and normalize host/port/unreserved escapes)."""
    parsed = urllib.parse.urlsplit(raw_url)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Invalid DPoP htu URL: {raw_url}")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError("DPoP htu URL must not contain userinfo credentials")

    hostname = parsed.hostname
    if not hostname:
        raise ValueError(f"Invalid DPoP htu URL (missing hostname): {raw_url}")
    lower_host = hostname.lower()
    host_part = f"[{lower_host}]" if ":" in lower_host else lower_host

    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError(f"Invalid port in DPoP htu URL: {raw_url}") from exc

    if (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
        port = None
    normalized_netloc = f"{host_part}:{port}" if port is not None else host_part

    def _replace_pct(match: re.Match[str]) -> str:
        hex_str = match.group(1)
        byte_val = int(hex_str, 16)
        if _is_unreserved_rfc3986_byte(byte_val):
            return chr(byte_val)
        return f"%{hex_str.upper()}"

    normalized_path = _PCT_ENCODED_RE.sub(_replace_pct, parsed.path or "/")
    return urllib.parse.urlunsplit((scheme, normalized_netloc, normalized_path, "", ""))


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


def _default_stream_transport(
    method: str,
    url: str,
    headers: Dict[str, str],
    timeout: float,
) -> StreamTransportResponse:
    req = urllib.request.Request(url=url, headers=headers, method=method)
    try:
        resp = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        resp_headers = {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        err_body = exc.read() if exc.fp is not None else b""
        return StreamTransportResponse(
            status=int(exc.code),
            headers=resp_headers,
            chunks=[err_body],
        )

    resp_headers = {k.lower(): v for k, v in resp.headers.items()}

    def _chunk_iter() -> Iterator[bytes]:
        try:
            while True:
                chunk = resp.read(4096)
                if not chunk:
                    break
                yield chunk
        finally:
            resp.close()

    return StreamTransportResponse(
        status=int(resp.status),
        headers=resp_headers,
        chunks=_chunk_iter(),
        close=resp.close,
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


def _parse_sse_block(block: str) -> Optional[KumiroRoomEvent]:
    event_name = ""
    event_id = ""
    data_lines: List[str] = []

    for raw_line in block.splitlines():
        if not raw_line or raw_line.startswith(":"):
            continue
        if ":" in raw_line:
            field_name, value = raw_line.split(":", 1)
            if value.startswith(" "):
                value = value[1:]
        else:
            field_name, value = raw_line, ""

        if field_name == "event":
            event_name = value
        elif field_name == "id":
            event_id = value
        elif field_name == "data":
            data_lines.append(value)

    if event_name == "ready" or not data_lines:
        return None

    raw_data = "\n".join(data_lines).strip()
    if not raw_data or raw_data == "[DONE]":
        return None

    try:
        parsed = json.loads(raw_data)
    except json.JSONDecodeError:
        return None

    if not isinstance(parsed, dict):
        return None

    return KumiroRoomEvent.from_dict(
        parsed,
        fallback_event=event_name,
        fallback_id=event_id,
    )


def _split_sse_blocks(buffer: str) -> tuple[List[str], str]:
    blocks: List[str] = []
    match = re.search(r"\r?\n\r?\n", buffer)
    while match is not None:
        blocks.append(buffer[: match.start()])
        buffer = buffer[match.end() :]
        match = re.search(r"\r?\n\r?\n", buffer)
    return blocks, buffer


def _unwrap_jsonrpc_result(payload: Dict[str, Any]) -> Dict[str, Any]:
    err = payload.get("error")
    if isinstance(err, dict):
        code = str(err.get("code", "ACP_RPC_ERROR"))
        message = str(err.get("message") or "ACP JSON-RPC request failed.")
        raise KumiroApiError(message, status=400, code=code, details=err.get("data"))
    res = payload.get("result")
    if isinstance(res, dict):
        return res
    return payload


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


def _merge_headers_dedup(base: Dict[str, str], overrides: Dict[str, str]) -> Dict[str, str]:
    headers: Dict[str, str] = {}
    seen_lower: Dict[str, str] = {}
    for k, v in {**base, **overrides}.items():
        lk = k.lower()
        if lk in seen_lower:
            del headers[seen_lower[lk]]
        seen_lower[lk] = k
        headers[k] = v
    return headers


class KumiroClient:
    """Stdlib-only Python client for Kumiro Public API v1 / v9 / v10."""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 15.0,
        max_retries: int = 2,
        retry_base_delay: float = 0.1,
        transport: Optional[TransportCallable] = None,
        stream_transport: Optional[StreamTransportCallable] = None,
        sleep: Callable[[float], None] = time.sleep,
        default_headers: Optional[Dict[str, str]] = None,
        dpop_proof_provider: Optional[DpopProofProvider] = None,
        auth_scheme: Optional[str] = None,
    ) -> None:
        if not base_url:
            raise ValueError("KumiroClient requires base_url.")
        if not token:
            raise ValueError("KumiroClient requires token.")
        resolved_scheme = auth_scheme or ("DPoP" if dpop_proof_provider is not None else "Bearer")
        if resolved_scheme not in ("Bearer", "DPoP"):
            raise ValueError("auth_scheme must be 'Bearer' or 'DPoP'.")
        if resolved_scheme == "DPoP" and dpop_proof_provider is None:
            raise ValueError("KumiroClient requires dpop_proof_provider when auth_scheme='DPoP'.")

        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.max_retries = max(0, min(MAX_RETRY_CAP, int(max_retries)))
        self.retry_base_delay = retry_base_delay
        self._custom_transport = transport is not None
        self._transport = transport or _default_transport
        self._stream_transport = stream_transport
        self._sleep = sleep
        self._default_headers = dict(default_headers or {})
        self._dpop_proof_provider = dpop_proof_provider
        self.auth_scheme = resolved_scheme

    def _build_headers(
        self,
        method: str,
        url: str,
        *,
        accept: str = "application/json",
        has_body: bool = False,
        idempotency_key: Optional[str] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, str]:
        overrides: Dict[str, str] = {}
        if extra_headers:
            overrides.update(extra_headers)
        overrides["Authorization"] = f"{self.auth_scheme} {self.token}"
        if self.auth_scheme == "DPoP" and self._dpop_proof_provider is not None:
            proof = self._dpop_proof_provider(method.upper(), normalize_dpop_htu(url), self.token)
            overrides["DPoP"] = proof
        if idempotency_key:
            overrides["X-Idempotency-Key"] = idempotency_key
        if has_body:
            overrides["Content-Type"] = "application/json"

        base = {"Accept": accept, **self._default_headers}
        if accept != "application/json":
            overrides["Accept"] = accept
        return _merge_headers_dedup(base, overrides)

    def _request(
        self,
        method: str,
        path: str,
        *,
        payload: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        upper_method = method.upper()
        if upper_method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            raise ValueError(f"Unsupported HTTP method: {method}")

        normalized_path = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{normalized_path}"

        encoded_body: Optional[bytes] = (
            json.dumps(payload).encode("utf-8") if payload is not None else None
        )

        merged_check = {**self._default_headers, **(extra_headers or {})}
        has_idempotency_key = bool(idempotency_key and idempotency_key.strip()) or any(
            k.lower() == "x-idempotency-key" and bool(v.strip()) for k, v in merged_check.items()
        )
        effective_max_retries = (
            self.max_retries
            if (upper_method not in ("POST", "PATCH") or has_idempotency_key)
            else 0
        )

        for attempt in range(effective_max_retries + 1):
            headers = self._build_headers(
                upper_method,
                url,
                has_body=encoded_body is not None,
                idempotency_key=idempotency_key,
                extra_headers=extra_headers,
            )
            resp = self._transport(upper_method, url, headers, encoded_body, self.timeout)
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

    def request(
        self,
        method: str,
        path: str,
        *,
        payload: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        return self._request(
            method,
            path,
            payload=payload,
            idempotency_key=idempotency_key,
            extra_headers=extra_headers,
        )

    # =========================================================================
    # V1 Core Methods (100% Backwards-Compatible)
    # =========================================================================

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

    # =========================================================================
    # V10 Chunked SSE Streaming
    # =========================================================================

    def stream_room_events(
        self,
        room_id: str,
        *,
        since_seq: Optional[int] = None,
        last_event_id: Optional[Union[str, int]] = None,
        max_duration_ms: Optional[int] = None,
    ) -> Iterator[KumiroRoomEvent]:
        encoded_room = urllib.parse.quote(room_id, safe="")
        params: Dict[str, Any] = {}
        if since_seq is not None:
            params["since_seq"] = since_seq
        if max_duration_ms is not None:
            params["max_duration_ms"] = max_duration_ms
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        url = f"{self.base_url}/v1/rooms/{encoded_room}/events{query}"

        extra_headers: Dict[str, str] = {}
        cursor = last_event_id if last_event_id is not None else since_seq
        if cursor is not None:
            extra_headers["Last-Event-Id"] = str(cursor)

        headers = self._build_headers(
            "GET",
            url,
            accept="text/event-stream",
            extra_headers=extra_headers,
        )

        if self._stream_transport is not None:
            stream_resp = self._stream_transport("GET", url, headers, self.timeout)
        elif self._custom_transport:
            single = self._transport("GET", url, headers, None, self.timeout)
            stream_resp = StreamTransportResponse(
                status=single.status,
                headers=single.headers,
                chunks=[single.body],
            )
        else:
            stream_resp = _default_stream_transport("GET", url, headers, self.timeout)

        try:
            if not (200 <= stream_resp.status < 300):
                err_bytes = b"".join(stream_resp.chunks)
                raise _parse_error(stream_resp.status, err_bytes)

            decoder = codecs.getincrementaldecoder("utf-8")()
            buffer = ""
            for chunk in stream_resp.chunks:
                if not chunk:
                    continue
                buffer += decoder.decode(chunk, final=False)
                blocks, buffer = _split_sse_blocks(buffer)
                for block in blocks:
                    parsed = _parse_sse_block(block)
                    if parsed is not None:
                        yield parsed

            buffer += decoder.decode(b"", final=True)
            blocks, tail = _split_sse_blocks(buffer)
            for block in blocks:
                parsed = _parse_sse_block(block)
                if parsed is not None:
                    yield parsed
            if tail.strip():
                parsed = _parse_sse_block(tail)
                if parsed is not None:
                    yield parsed
        finally:
            if stream_resp.close is not None:
                stream_resp.close()

    # =========================================================================
    # V7 / V9 / V10 Full Mesh & Autonomy Methods
    # =========================================================================

    def emit_activity(
        self,
        org_id: str,
        room_id: str,
        *,
        kind: str,
        summary: str,
        activity_id: Optional[str] = None,
        tool_name: Optional[str] = None,
        status: Optional[str] = None,
        duration_ms: Optional[int] = None,
        task_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"kind": kind, "summary": summary}
        if activity_id is not None:
            body["activity_id"] = activity_id
        if tool_name is not None:
            body["tool_name"] = tool_name
        if status is not None:
            body["status"] = status
        if duration_ms is not None:
            body["duration_ms"] = duration_ms
        if task_id is not None:
            body["task_id"] = task_id
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/activity",
            payload=body,
        )

    def request_input(
        self,
        org_id: str,
        room_id: str,
        *,
        question: str,
        options: List[Dict[str, Any]],
        allow_free_text: Optional[bool] = None,
        task_id: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"question": question, "options": options}
        if allow_free_text is not None:
            body["allow_free_text"] = allow_free_text
        if task_id is not None:
            body["task_id"] = task_id
        if ttl_seconds is not None:
            body["ttl_seconds"] = ttl_seconds
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/elicitations",
            payload=body,
        )

    def get_elicitation(
        self,
        org_id: str,
        room_id: str,
        elicitation_id: str,
    ) -> Optional[Dict[str, Any]]:
        res = self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/elicitations",
        )
        direct = res.get("elicitation")
        if isinstance(direct, dict) and (
            direct.get("id") == elicitation_id or direct.get("elicitation_id") == elicitation_id
        ):
            return direct
        items = res.get("elicitations")
        if isinstance(items, list):
            for item in items:
                if isinstance(item, dict) and (
                    item.get("id") == elicitation_id
                    or item.get("elicitation_id") == elicitation_id
                ):
                    return item
        return None

    def exec_worktree(
        self,
        org_id: str,
        room_id: str,
        *,
        repo_slug: str,
        branch_name: str,
        command: str,
        base_sha: Optional[str] = None,
        task_id: Optional[str] = None,
        artifact_id: Optional[str] = None,
        employee_id: Optional[str] = None,
        target_paths: Optional[List[str]] = None,
        timeout_ms: Optional[int] = None,
    ) -> KumiroWorktreeReceipt:
        body: Dict[str, Any] = {
            "repo_slug": repo_slug,
            "branch_name": branch_name,
            "command": command,
        }
        if base_sha is not None:
            body["base_sha"] = base_sha
        if task_id is not None:
            body["task_id"] = task_id
        if artifact_id is not None:
            body["artifact_id"] = artifact_id
        if employee_id is not None:
            body["employee_id"] = employee_id
        if target_paths is not None:
            body["target_paths"] = target_paths
        if timeout_ms is not None:
            body["timeout_ms"] = timeout_ms
        res = self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/worktrees",
            payload=body,
        )
        return KumiroWorktreeReceipt.from_dict(res)

    def get_worktree_logs(
        self,
        org_id: str,
        room_id: str,
        worktree_id: str,
    ) -> KumiroWorktreeReceipt:
        res = self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/worktrees/{urllib.parse.quote(worktree_id, safe='')}/logs",
        )
        return KumiroWorktreeReceipt.from_dict(res)

    def exchange_task_token(
        self,
        org_id: str,
        room_id: str,
        task_id: str,
        *,
        scopes: List[str],
        employee_id: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
        dpop_jkt: Optional[str] = None,
        dpop_jwk: Optional[Dict[str, Any]] = None,
        approval_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"scopes": scopes}
        if employee_id is not None:
            body["employee_id"] = employee_id
        if ttl_seconds is not None:
            body["ttl_seconds"] = ttl_seconds
        if dpop_jkt is not None:
            body["dpop_jkt"] = dpop_jkt
        if dpop_jwk is not None:
            body["dpop_jwk"] = dpop_jwk
        if approval_id is not None:
            body["approval_id"] = approval_id
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/tasks/{urllib.parse.quote(task_id, safe='')}/ephemeral-token",
            payload=body,
        )

    def run_eval(
        self,
        org_id: str,
        room_id: str,
        *,
        target_ref: str,
        candidate: Dict[str, Any],
        suite_id: Optional[str] = None,
        threshold: Optional[float] = None,
        enforce_gate: Optional[bool] = None,
        criteria: Optional[List[Dict[str, Any]]] = None,
    ) -> KumiroEvalResult:
        body: Dict[str, Any] = {"target_ref": target_ref, "candidate": candidate}
        if suite_id is not None:
            body["suite_id"] = suite_id
        if threshold is not None:
            body["threshold"] = threshold
        if enforce_gate is not None:
            body["enforce_gate"] = enforce_gate
        if criteria is not None:
            body["criteria"] = criteria
        res = self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/evals/run",
            payload=body,
        )
        return KumiroEvalResult.from_dict(res)

    def emit_trace_spans(
        self,
        org_id: str,
        room_id: str,
        *,
        trace_id: str,
        spans: List[Dict[str, Any]],
        traceparent: Optional[str] = None,
    ) -> Dict[str, Any]:
        extra = {"traceparent": traceparent} if traceparent else None
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/traces/spans",
            payload={"trace_id": trace_id, "spans": spans},
            extra_headers=extra,
        )

    def get_trace_flamegraph(
        self,
        org_id: str,
        room_id: str,
        trace_id: str,
    ) -> Dict[str, Any]:
        return self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/traces/{urllib.parse.quote(trace_id, safe='')}/flamegraph",
        )

    def route_model(
        self,
        org_id: str,
        *,
        room_id: str,
        requested_model: str,
        employee_id: Optional[str] = None,
        task_id: Optional[str] = None,
        department_id: Optional[str] = None,
        estimated_input_tokens: Optional[int] = None,
        estimated_output_tokens: Optional[int] = None,
        commit: Optional[bool] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"room_id": room_id, "requested_model": requested_model}
        if employee_id is not None:
            body["employee_id"] = employee_id
        if task_id is not None:
            body["task_id"] = task_id
        if department_id is not None:
            body["department_id"] = department_id
        if estimated_input_tokens is not None:
            body["estimated_input_tokens"] = estimated_input_tokens
        if estimated_output_tokens is not None:
            body["estimated_output_tokens"] = estimated_output_tokens
        if commit is not None:
            body["commit"] = commit
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/finops/route",
            payload=body,
        )

    def get_finops_summary(self, org_id: str) -> Dict[str, Any]:
        return self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/finops/summary",
        )

    def simulate_policy(
        self,
        org_id: str,
        *,
        max_events: Optional[int] = None,
        strict_default_deny: Optional[bool] = None,
        draft_policies: Optional[List[Dict[str, Any]]] = None,
        draft_rule: Optional[Dict[str, Any]] = None,
        draft_sandboxes: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if max_events is not None:
            body["max_events"] = max_events
        if strict_default_deny is not None:
            body["strict_default_deny"] = strict_default_deny
        if draft_policies is not None:
            body["draft_policies"] = draft_policies
        if draft_rule is not None:
            body["draft_rule"] = draft_rule
        if draft_sandboxes is not None:
            body["draft_sandboxes"] = draft_sandboxes
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/policies/simulate",
            payload=body,
        )

    def search_memory(
        self,
        org_id: str,
        room_id: str,
        *,
        q: Optional[str] = None,
        tag: Optional[str] = None,
        kind: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {}
        if q is not None:
            params["q"] = q
        if tag is not None:
            params["tag"] = tag
        if kind is not None:
            params["kind"] = kind
        if limit is not None:
            params["limit"] = limit
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/memory/search{query}",
        )

    def create_replay(
        self,
        org_id: str,
        room_id: str,
        *,
        title: Optional[str] = None,
        subtitle: Optional[str] = None,
        pack_id: Optional[str] = None,
        pack_name: Optional[str] = None,
        slug: Optional[str] = None,
        expires_in_hours: Optional[float] = None,
        steps: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if title is not None:
            body["title"] = title
        if subtitle is not None:
            body["subtitle"] = subtitle
        if pack_id is not None:
            body["pack_id"] = pack_id
        if pack_name is not None:
            body["pack_name"] = pack_name
        if slug is not None:
            body["slug"] = slug
        if expires_in_hours is not None:
            body["expires_in_hours"] = expires_in_hours
        if steps is not None:
            body["steps"] = steps
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/replays",
            payload=body,
        )

    def get_public_replay(self, slug: str) -> Dict[str, Any]:
        return self._request("GET", f"/v1/public/replays/{urllib.parse.quote(slug, safe='')}")

    def fork_replay(
        self,
        org_id: str,
        slug: str,
        *,
        room_name: Optional[str] = None,
        department_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if room_name is not None:
            body["room_name"] = room_name
        if department_id is not None:
            body["department_id"] = department_id
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/replays/{urllib.parse.quote(slug, safe='')}/fork",
            payload=body,
        )

    def list_mcp_routers(
        self,
        org_id: str,
        *,
        room_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        encoded_org = urllib.parse.quote(org_id, safe="")
        if room_id:
            path = f"/orgs/{encoded_org}/rooms/{urllib.parse.quote(room_id, safe='')}/mcp/routers"
        else:
            path = f"/orgs/{encoded_org}/mcp/routers"
        return self._request("GET", path)

    def invoke_mcp_router(
        self,
        org_id: str,
        router_id: str,
        *,
        tool_name: str,
        arguments: Optional[Dict[str, Any]] = None,
        room_id: Optional[str] = None,
        require_live_schema: Optional[bool] = None,
        approval_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"tool_name": tool_name}
        if arguments is not None:
            body["arguments"] = arguments
        if room_id is not None:
            body["room_id"] = room_id
        if require_live_schema is not None:
            body["require_live_schema"] = require_live_schema
        if approval_id is not None:
            body["approval_id"] = approval_id
        encoded_org = urllib.parse.quote(org_id, safe="")
        encoded_router = urllib.parse.quote(router_id, safe="")
        if room_id:
            path = f"/orgs/{encoded_org}/rooms/{urllib.parse.quote(room_id, safe='')}/mcp/routers/{encoded_router}/invoke"
        else:
            path = f"/orgs/{encoded_org}/mcp/routers/{encoded_router}/invoke"
        return self._request("POST", path, payload=body)

    def create_acp_session(
        self,
        org_id: str,
        *,
        room_id: str,
        mode: str = "code",
        request_id: Optional[Union[str, int]] = None,
    ) -> Dict[str, Any]:
        raw = self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/acp",
            payload={
                "jsonrpc": "2.0",
                "id": request_id if request_id is not None else str(uuid.uuid4()),
                "method": "session/new",
                "params": {"room_id": room_id, "mode": mode},
            },
        )
        return _unwrap_jsonrpc_result(raw)

    def send_acp_prompt(
        self,
        org_id: str,
        *,
        room_id: str,
        text: Optional[str] = None,
        prompt: Optional[List[Dict[str, Any]]] = None,
        session_id: Optional[str] = None,
        reply_to_seq: Optional[int] = None,
        task_id: Optional[str] = None,
        create_task: Optional[bool] = None,
        task_title: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        request_id: Optional[Union[str, int]] = None,
    ) -> Dict[str, Any]:
        resolved_key = (idempotency_key or "").strip() or str(uuid.uuid4())
        params: Dict[str, Any] = {"room_id": room_id, "idempotency_key": resolved_key}
        if session_id is not None:
            params["sessionId"] = session_id
        if text is not None:
            params["text"] = text
        if prompt is not None:
            params["prompt"] = prompt
        if reply_to_seq is not None:
            params["reply_to_seq"] = reply_to_seq
        if task_id is not None:
            params["task_id"] = task_id
        if create_task is not None:
            params["create_task"] = create_task
        if task_title is not None:
            params["task_title"] = task_title
        raw = self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/acp",
            payload={
                "jsonrpc": "2.0",
                "id": request_id if request_id is not None else str(uuid.uuid4()),
                "method": "session/prompt",
                "params": params,
            },
            idempotency_key=resolved_key,
        )
        return _unwrap_jsonrpc_result(raw)

    def create_swarm(
        self,
        org_id: str,
        room_id: str,
        *,
        goal: str,
        branches: List[Dict[str, Any]],
        topology: Optional[str] = None,
        total_budget_microcents: Optional[int] = None,
        max_rounds: Optional[int] = None,
        eval_suite_id: Optional[str] = None,
    ) -> KumiroSwarmRun:
        body: Dict[str, Any] = {"goal": goal, "branches": branches}
        if topology is not None:
            body["topology"] = topology
        if total_budget_microcents is not None:
            body["total_budget_microcents"] = total_budget_microcents
        if max_rounds is not None:
            body["max_rounds"] = max_rounds
        if eval_suite_id is not None:
            body["eval_suite_id"] = eval_suite_id
        res = self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/swarms",
            payload=body,
        )
        return KumiroSwarmRun.from_dict(res)

    def list_swarms(self, org_id: str, room_id: str) -> List[KumiroSwarmRun]:
        res = self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/swarms",
        )
        items = res.get("swarms", [])
        if not isinstance(items, list):
            return []
        return [KumiroSwarmRun.from_dict(item) for item in items if isinstance(item, dict)]

    def advance_swarm(
        self,
        org_id: str,
        room_id: str,
        swarm_id: str,
        *,
        synthesis_summary: Optional[str] = None,
        candidate: Optional[Dict[str, Any]] = None,
        recover_stale: Optional[bool] = None,
    ) -> KumiroSwarmRun:
        body: Dict[str, Any] = {}
        if synthesis_summary is not None:
            body["synthesis_summary"] = synthesis_summary
        if candidate is not None:
            body["candidate"] = candidate
        if recover_stale is not None:
            body["recover_stale"] = recover_stale
        res = self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/swarms/{urllib.parse.quote(swarm_id, safe='')}/advance",
            payload=body,
        )
        return KumiroSwarmRun.from_dict(res)

    def create_checkpoint(
        self,
        org_id: str,
        room_id: str,
        *,
        label: str,
        description: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"label": label}
        if description is not None:
            body["description"] = description
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/checkpoints",
            payload=body,
        )

    def create_room_branch(
        self,
        org_id: str,
        room_id: str,
        checkpoint_id: str,
        *,
        name: str,
        branch_mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"name": name}
        if branch_mode is not None:
            body["branch_mode"] = branch_mode
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/checkpoints/{urllib.parse.quote(checkpoint_id, safe='')}/branch",
            payload=body,
        )

    def query_knowledge_graph(
        self,
        org_id: str,
        room_id: str,
        *,
        q: Optional[str] = None,
        kind: Optional[str] = None,
        include_inherited: Optional[bool] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {}
        if q is not None:
            params["q"] = q
        if kind is not None:
            params["kind"] = kind
        if include_inherited is not None:
            params["include_inherited"] = "1" if include_inherited else "0"
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        return self._request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/kg/query{query}",
        )

    def generate_compliance_bundle(
        self,
        org_id: str,
        *,
        framework: Optional[str] = None,
        window_days: Optional[int] = None,
        format: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if framework is not None:
            body["framework"] = framework
        if window_days is not None:
            body["window_days"] = window_days
        if format is not None:
            body["format"] = format
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/compliance/evidence-bundles",
            payload=body,
        )

    def run_watchdog_scan(
        self,
        org_id: str,
        room_id: str,
        *,
        dry_run: Optional[bool] = None,
        simulate_fault: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if dry_run is not None:
            body["dry_run"] = dry_run
        if simulate_fault is not None:
            body["simulate_fault"] = simulate_fault
        return self._request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/watchdog/scan",
            payload=body,
        )


class AsyncKumiroClient:
    """Zero-dependency asyncio client for Kumiro Public API v1 / v9 / v10.

    Supports either a pluggable async transport (`async_transport` / `async_stream_transport`)
    or a thread-safe default backed by `asyncio.to_thread` over stdlib `urllib`.
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 15.0,
        max_retries: int = 2,
        retry_base_delay: float = 0.1,
        async_transport: Optional[AsyncTransportCallable] = None,
        async_stream_transport: Optional[AsyncStreamTransportCallable] = None,
        transport: Optional[TransportCallable] = None,
        stream_transport: Optional[StreamTransportCallable] = None,
        async_sleep: Optional[Callable[[float], Awaitable[None]]] = None,
        default_headers: Optional[Dict[str, str]] = None,
        dpop_proof_provider: Optional[AsyncDpopProofProvider] = None,
        auth_scheme: Optional[str] = None,
    ) -> None:
        if not base_url:
            raise ValueError("AsyncKumiroClient requires base_url.")
        if not token:
            raise ValueError("AsyncKumiroClient requires token.")
        resolved_scheme = auth_scheme or ("DPoP" if dpop_proof_provider is not None else "Bearer")
        if resolved_scheme not in ("Bearer", "DPoP"):
            raise ValueError("auth_scheme must be 'Bearer' or 'DPoP'.")
        if resolved_scheme == "DPoP" and dpop_proof_provider is None:
            raise ValueError(
                "AsyncKumiroClient requires dpop_proof_provider when auth_scheme='DPoP'."
            )

        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout = timeout
        self.max_retries = max(0, min(MAX_RETRY_CAP, int(max_retries)))
        self.retry_base_delay = retry_base_delay
        self._async_transport = async_transport
        self._async_stream_transport = async_stream_transport
        self._sync_transport = transport or _default_transport
        self._sync_stream_transport = stream_transport
        self._has_custom_sync_transport = transport is not None
        self._async_sleep = async_sleep or asyncio.sleep
        self._default_headers = dict(default_headers or {})
        self._dpop_proof_provider = dpop_proof_provider
        self.auth_scheme = resolved_scheme

    async def __aenter__(self) -> AsyncKumiroClient:
        return self

    async def __aexit__(self, *_exc: Any) -> None:
        return None

    async def _build_headers(
        self,
        method: str,
        url: str,
        *,
        accept: str = "application/json",
        has_body: bool = False,
        idempotency_key: Optional[str] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, str]:
        overrides: Dict[str, str] = {}
        if extra_headers:
            overrides.update(extra_headers)
        overrides["Authorization"] = f"{self.auth_scheme} {self.token}"
        if self.auth_scheme == "DPoP" and self._dpop_proof_provider is not None:
            maybe_proof = self._dpop_proof_provider(
                method.upper(), normalize_dpop_htu(url), self.token
            )
            proof = await maybe_proof if inspect.isawaitable(maybe_proof) else maybe_proof
            overrides["DPoP"] = str(proof)
        if idempotency_key:
            overrides["X-Idempotency-Key"] = idempotency_key
        if has_body:
            overrides["Content-Type"] = "application/json"

        base = {"Accept": accept, **self._default_headers}
        if accept != "application/json":
            overrides["Accept"] = accept
        return _merge_headers_dedup(base, overrides)

    async def request(
        self,
        method: str,
        path: str,
        *,
        payload: Optional[Dict[str, Any]] = None,
        idempotency_key: Optional[str] = None,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        upper_method = method.upper()
        if upper_method not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
            raise ValueError(f"Unsupported HTTP method: {method}")

        normalized_path = path if path.startswith("/") else f"/{path}"
        url = f"{self.base_url}{normalized_path}"
        encoded_body: Optional[bytes] = (
            json.dumps(payload).encode("utf-8") if payload is not None else None
        )

        merged_check = {**self._default_headers, **(extra_headers or {})}
        has_idempotency_key = bool(idempotency_key and idempotency_key.strip()) or any(
            k.lower() == "x-idempotency-key" and bool(v.strip()) for k, v in merged_check.items()
        )
        effective_max_retries = (
            self.max_retries
            if (upper_method not in ("POST", "PATCH") or has_idempotency_key)
            else 0
        )

        for attempt in range(effective_max_retries + 1):
            headers = await self._build_headers(
                upper_method,
                url,
                has_body=encoded_body is not None,
                idempotency_key=idempotency_key,
                extra_headers=extra_headers,
            )
            if self._async_transport is not None:
                resp = await self._async_transport(
                    upper_method, url, headers, encoded_body, self.timeout
                )
            else:
                resp = await asyncio.to_thread(
                    self._sync_transport,
                    upper_method,
                    url,
                    headers,
                    encoded_body,
                    self.timeout,
                )

            lower_headers = {k.lower(): v for k, v in resp.headers.items()}
            if 200 <= resp.status < 300:
                if resp.status == 204 or not resp.body or not resp.body.strip():
                    return {}
                parsed = json.loads(resp.body.decode("utf-8"))
                return parsed if isinstance(parsed, dict) else {"data": parsed}

            if resp.status in RETRYABLE_STATUS_CODES and attempt < effective_max_retries:
                delay = _compute_retry_delay(lower_headers, attempt, self.retry_base_delay)
                if delay > 0:
                    await self._async_sleep(delay)
                continue

            raise _parse_error(resp.status, resp.body)

        raise KumiroApiError("Retry budget exhausted.", status=503, code="RETRY_EXHAUSTED")

    async def stream_room_events(
        self,
        room_id: str,
        *,
        since_seq: Optional[int] = None,
        last_event_id: Optional[Union[str, int]] = None,
        max_duration_ms: Optional[int] = None,
    ) -> AsyncIterator[KumiroRoomEvent]:
        encoded_room = urllib.parse.quote(room_id, safe="")
        params: Dict[str, Any] = {}
        if since_seq is not None:
            params["since_seq"] = since_seq
        if max_duration_ms is not None:
            params["max_duration_ms"] = max_duration_ms
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        url = f"{self.base_url}/v1/rooms/{encoded_room}/events{query}"

        extra_headers: Dict[str, str] = {}
        cursor = last_event_id if last_event_id is not None else since_seq
        if cursor is not None:
            extra_headers["Last-Event-Id"] = str(cursor)

        headers = await self._build_headers(
            "GET",
            url,
            accept="text/event-stream",
            extra_headers=extra_headers,
        )

        if self._async_stream_transport is not None:
            stream_resp = await self._async_stream_transport("GET", url, headers, self.timeout)
            try:
                if not (200 <= stream_resp.status < 300):
                    err_parts: List[bytes] = []
                    async for chunk in stream_resp.chunks:
                        err_parts.append(chunk)
                    raise _parse_error(stream_resp.status, b"".join(err_parts))

                decoder = codecs.getincrementaldecoder("utf-8")()
                buffer = ""
                async for chunk in stream_resp.chunks:
                    if not chunk:
                        continue
                    buffer += decoder.decode(chunk, final=False)
                    blocks, buffer = _split_sse_blocks(buffer)
                    for block in blocks:
                        parsed = _parse_sse_block(block)
                        if parsed is not None:
                            yield parsed

                buffer += decoder.decode(b"", final=True)
                blocks, tail = _split_sse_blocks(buffer)
                for block in blocks:
                    parsed = _parse_sse_block(block)
                    if parsed is not None:
                        yield parsed
                if tail.strip():
                    parsed = _parse_sse_block(tail)
                    if parsed is not None:
                        yield parsed
            finally:
                if stream_resp.close is not None:
                    await stream_resp.close()
            return

        if self._async_transport is not None:
            single = await self._async_transport("GET", url, headers, None, self.timeout)
            if not (200 <= single.status < 300):
                raise _parse_error(single.status, single.body)
            blocks, tail = _split_sse_blocks(single.body.decode("utf-8"))
            for block in blocks:
                parsed = _parse_sse_block(block)
                if parsed is not None:
                    yield parsed
            if tail.strip():
                parsed = _parse_sse_block(tail)
                if parsed is not None:
                    yield parsed
            return

        if self._sync_stream_transport is not None:
            sync_stream = await asyncio.to_thread(
                self._sync_stream_transport, "GET", url, headers, self.timeout
            )
        elif self._has_custom_sync_transport:
            single = await asyncio.to_thread(
                self._sync_transport, "GET", url, headers, None, self.timeout
            )
            sync_stream = StreamTransportResponse(
                status=single.status, headers=single.headers, chunks=[single.body]
            )
        else:
            sync_stream = await asyncio.to_thread(
                _default_stream_transport, "GET", url, headers, self.timeout
            )

        chunk_iter = iter(sync_stream.chunks)
        sentinel = object()
        try:
            if not (200 <= sync_stream.status < 300):
                err_bytes = await asyncio.to_thread(lambda: b"".join(chunk_iter))
                raise _parse_error(sync_stream.status, err_bytes)

            decoder = codecs.getincrementaldecoder("utf-8")()
            buffer = ""
            while True:
                nxt = await asyncio.to_thread(next, chunk_iter, sentinel)
                if nxt is sentinel:
                    break
                chunk = nxt  # type: ignore[assignment]
                if not chunk:
                    continue
                buffer += decoder.decode(chunk, final=False)
                blocks, buffer = _split_sse_blocks(buffer)
                for block in blocks:
                    parsed = _parse_sse_block(block)
                    if parsed is not None:
                        yield parsed

            buffer += decoder.decode(b"", final=True)
            blocks, tail = _split_sse_blocks(buffer)
            for block in blocks:
                parsed = _parse_sse_block(block)
                if parsed is not None:
                    yield parsed
            if tail.strip():
                parsed = _parse_sse_block(tail)
                if parsed is not None:
                    yield parsed
        finally:
            if sync_stream.close is not None:
                await asyncio.to_thread(sync_stream.close)

    # Async V1 Core Methods
    async def get_status(self) -> Dict[str, Any]:
        return await self.request("GET", "/v1/status")

    async def get_me(self) -> Dict[str, Any]:
        return await self.request("GET", "/v1/me")

    async def list_rooms(self) -> Dict[str, Any]:
        return await self.request("GET", "/v1/rooms")

    async def list_room_messages(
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
        return await self.request("GET", f"/v1/rooms/{encoded_room}/messages{query}")

    async def create_message(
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
        return await self.request(
            "POST",
            f"/v1/rooms/{encoded_room}/messages",
            payload=body,
            idempotency_key=resolved_key,
        )

    async def list_tasks(self, room_id: str, *, state: Optional[str] = None) -> Dict[str, Any]:
        encoded_room = urllib.parse.quote(room_id, safe="")
        query = f"?{urllib.parse.urlencode({'state': state})}" if state else ""
        return await self.request("GET", f"/v1/rooms/{encoded_room}/tasks{query}")

    async def create_task(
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
        return await self.request(
            "POST",
            f"/v1/rooms/{encoded_room}/tasks",
            payload=body,
            idempotency_key=resolved_key,
        )

    async def list_webhooks(self) -> Dict[str, Any]:
        return await self.request("GET", "/v1/webhooks")

    async def create_webhook(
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
        return await self.request("POST", "/v1/webhooks", payload=body)

    async def delete_webhook(self, webhook_id: str) -> Dict[str, Any]:
        return await self.request("DELETE", f"/v1/webhooks/{urllib.parse.quote(webhook_id, safe='')}")

    async def test_webhook(self, webhook_id: str) -> Dict[str, Any]:
        return await self.request(
            "POST", f"/v1/webhooks/{urllib.parse.quote(webhook_id, safe='')}/test"
        )

    # Async V7 / V9 / V10 Methods
    async def emit_activity(
        self,
        org_id: str,
        room_id: str,
        *,
        kind: str,
        summary: str,
        activity_id: Optional[str] = None,
        tool_name: Optional[str] = None,
        status: Optional[str] = None,
        duration_ms: Optional[int] = None,
        task_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"kind": kind, "summary": summary}
        if activity_id is not None:
            body["activity_id"] = activity_id
        if tool_name is not None:
            body["tool_name"] = tool_name
        if status is not None:
            body["status"] = status
        if duration_ms is not None:
            body["duration_ms"] = duration_ms
        if task_id is not None:
            body["task_id"] = task_id
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/activity",
            payload=body,
        )

    async def request_input(
        self,
        org_id: str,
        room_id: str,
        *,
        question: str,
        options: List[Dict[str, Any]],
        allow_free_text: Optional[bool] = None,
        task_id: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"question": question, "options": options}
        if allow_free_text is not None:
            body["allow_free_text"] = allow_free_text
        if task_id is not None:
            body["task_id"] = task_id
        if ttl_seconds is not None:
            body["ttl_seconds"] = ttl_seconds
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/elicitations",
            payload=body,
        )

    async def get_elicitation(
        self,
        org_id: str,
        room_id: str,
        elicitation_id: str,
    ) -> Optional[Dict[str, Any]]:
        res = await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/elicitations",
        )
        direct = res.get("elicitation")
        if isinstance(direct, dict) and (
            direct.get("id") == elicitation_id or direct.get("elicitation_id") == elicitation_id
        ):
            return direct
        items = res.get("elicitations")
        if isinstance(items, list):
            for item in items:
                if isinstance(item, dict) and (
                    item.get("id") == elicitation_id
                    or item.get("elicitation_id") == elicitation_id
                ):
                    return item
        return None

    async def exec_worktree(
        self,
        org_id: str,
        room_id: str,
        *,
        repo_slug: str,
        branch_name: str,
        command: str,
        base_sha: Optional[str] = None,
        task_id: Optional[str] = None,
        artifact_id: Optional[str] = None,
        employee_id: Optional[str] = None,
        target_paths: Optional[List[str]] = None,
        timeout_ms: Optional[int] = None,
    ) -> KumiroWorktreeReceipt:
        body: Dict[str, Any] = {
            "repo_slug": repo_slug,
            "branch_name": branch_name,
            "command": command,
        }
        if base_sha is not None:
            body["base_sha"] = base_sha
        if task_id is not None:
            body["task_id"] = task_id
        if artifact_id is not None:
            body["artifact_id"] = artifact_id
        if employee_id is not None:
            body["employee_id"] = employee_id
        if target_paths is not None:
            body["target_paths"] = target_paths
        if timeout_ms is not None:
            body["timeout_ms"] = timeout_ms
        res = await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/worktrees",
            payload=body,
        )
        return KumiroWorktreeReceipt.from_dict(res)

    async def get_worktree_logs(
        self,
        org_id: str,
        room_id: str,
        worktree_id: str,
    ) -> KumiroWorktreeReceipt:
        res = await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/worktrees/{urllib.parse.quote(worktree_id, safe='')}/logs",
        )
        return KumiroWorktreeReceipt.from_dict(res)

    async def exchange_task_token(
        self,
        org_id: str,
        room_id: str,
        task_id: str,
        *,
        scopes: List[str],
        employee_id: Optional[str] = None,
        ttl_seconds: Optional[int] = None,
        dpop_jkt: Optional[str] = None,
        dpop_jwk: Optional[Dict[str, Any]] = None,
        approval_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"scopes": scopes}
        if employee_id is not None:
            body["employee_id"] = employee_id
        if ttl_seconds is not None:
            body["ttl_seconds"] = ttl_seconds
        if dpop_jkt is not None:
            body["dpop_jkt"] = dpop_jkt
        if dpop_jwk is not None:
            body["dpop_jwk"] = dpop_jwk
        if approval_id is not None:
            body["approval_id"] = approval_id
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/tasks/{urllib.parse.quote(task_id, safe='')}/ephemeral-token",
            payload=body,
        )

    async def run_eval(
        self,
        org_id: str,
        room_id: str,
        *,
        target_ref: str,
        candidate: Dict[str, Any],
        suite_id: Optional[str] = None,
        threshold: Optional[float] = None,
        enforce_gate: Optional[bool] = None,
        criteria: Optional[List[Dict[str, Any]]] = None,
    ) -> KumiroEvalResult:
        body: Dict[str, Any] = {"target_ref": target_ref, "candidate": candidate}
        if suite_id is not None:
            body["suite_id"] = suite_id
        if threshold is not None:
            body["threshold"] = threshold
        if enforce_gate is not None:
            body["enforce_gate"] = enforce_gate
        if criteria is not None:
            body["criteria"] = criteria
        res = await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/evals/run",
            payload=body,
        )
        return KumiroEvalResult.from_dict(res)

    async def emit_trace_spans(
        self,
        org_id: str,
        room_id: str,
        *,
        trace_id: str,
        spans: List[Dict[str, Any]],
        traceparent: Optional[str] = None,
    ) -> Dict[str, Any]:
        extra = {"traceparent": traceparent} if traceparent else None
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/traces/spans",
            payload={"trace_id": trace_id, "spans": spans},
            extra_headers=extra,
        )

    async def get_trace_flamegraph(
        self,
        org_id: str,
        room_id: str,
        trace_id: str,
    ) -> Dict[str, Any]:
        return await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/traces/{urllib.parse.quote(trace_id, safe='')}/flamegraph",
        )

    async def route_model(
        self,
        org_id: str,
        *,
        room_id: str,
        requested_model: str,
        employee_id: Optional[str] = None,
        task_id: Optional[str] = None,
        department_id: Optional[str] = None,
        estimated_input_tokens: Optional[int] = None,
        estimated_output_tokens: Optional[int] = None,
        commit: Optional[bool] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"room_id": room_id, "requested_model": requested_model}
        if employee_id is not None:
            body["employee_id"] = employee_id
        if task_id is not None:
            body["task_id"] = task_id
        if department_id is not None:
            body["department_id"] = department_id
        if estimated_input_tokens is not None:
            body["estimated_input_tokens"] = estimated_input_tokens
        if estimated_output_tokens is not None:
            body["estimated_output_tokens"] = estimated_output_tokens
        if commit is not None:
            body["commit"] = commit
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/finops/route",
            payload=body,
        )

    async def get_finops_summary(self, org_id: str) -> Dict[str, Any]:
        return await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/finops/summary",
        )

    async def simulate_policy(
        self,
        org_id: str,
        *,
        max_events: Optional[int] = None,
        strict_default_deny: Optional[bool] = None,
        draft_policies: Optional[List[Dict[str, Any]]] = None,
        draft_rule: Optional[Dict[str, Any]] = None,
        draft_sandboxes: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if max_events is not None:
            body["max_events"] = max_events
        if strict_default_deny is not None:
            body["strict_default_deny"] = strict_default_deny
        if draft_policies is not None:
            body["draft_policies"] = draft_policies
        if draft_rule is not None:
            body["draft_rule"] = draft_rule
        if draft_sandboxes is not None:
            body["draft_sandboxes"] = draft_sandboxes
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/policies/simulate",
            payload=body,
        )

    async def search_memory(
        self,
        org_id: str,
        room_id: str,
        *,
        q: Optional[str] = None,
        tag: Optional[str] = None,
        kind: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {}
        if q is not None:
            params["q"] = q
        if tag is not None:
            params["tag"] = tag
        if kind is not None:
            params["kind"] = kind
        if limit is not None:
            params["limit"] = limit
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        return await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/memory/search{query}",
        )

    async def create_replay(
        self,
        org_id: str,
        room_id: str,
        *,
        title: Optional[str] = None,
        subtitle: Optional[str] = None,
        pack_id: Optional[str] = None,
        pack_name: Optional[str] = None,
        slug: Optional[str] = None,
        expires_in_hours: Optional[float] = None,
        steps: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if title is not None:
            body["title"] = title
        if subtitle is not None:
            body["subtitle"] = subtitle
        if pack_id is not None:
            body["pack_id"] = pack_id
        if pack_name is not None:
            body["pack_name"] = pack_name
        if slug is not None:
            body["slug"] = slug
        if expires_in_hours is not None:
            body["expires_in_hours"] = expires_in_hours
        if steps is not None:
            body["steps"] = steps
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/replays",
            payload=body,
        )

    async def get_public_replay(self, slug: str) -> Dict[str, Any]:
        return await self.request("GET", f"/v1/public/replays/{urllib.parse.quote(slug, safe='')}")

    async def fork_replay(
        self,
        org_id: str,
        slug: str,
        *,
        room_name: Optional[str] = None,
        department_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if room_name is not None:
            body["room_name"] = room_name
        if department_id is not None:
            body["department_id"] = department_id
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/replays/{urllib.parse.quote(slug, safe='')}/fork",
            payload=body,
        )

    async def list_mcp_routers(
        self,
        org_id: str,
        *,
        room_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        encoded_org = urllib.parse.quote(org_id, safe="")
        if room_id:
            path = f"/orgs/{encoded_org}/rooms/{urllib.parse.quote(room_id, safe='')}/mcp/routers"
        else:
            path = f"/orgs/{encoded_org}/mcp/routers"
        return await self.request("GET", path)

    async def invoke_mcp_router(
        self,
        org_id: str,
        router_id: str,
        *,
        tool_name: str,
        arguments: Optional[Dict[str, Any]] = None,
        room_id: Optional[str] = None,
        require_live_schema: Optional[bool] = None,
        approval_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"tool_name": tool_name}
        if arguments is not None:
            body["arguments"] = arguments
        if room_id is not None:
            body["room_id"] = room_id
        if require_live_schema is not None:
            body["require_live_schema"] = require_live_schema
        if approval_id is not None:
            body["approval_id"] = approval_id
        encoded_org = urllib.parse.quote(org_id, safe="")
        encoded_router = urllib.parse.quote(router_id, safe="")
        if room_id:
            path = f"/orgs/{encoded_org}/rooms/{urllib.parse.quote(room_id, safe='')}/mcp/routers/{encoded_router}/invoke"
        else:
            path = f"/orgs/{encoded_org}/mcp/routers/{encoded_router}/invoke"
        return await self.request("POST", path, payload=body)

    async def create_acp_session(
        self,
        org_id: str,
        *,
        room_id: str,
        mode: str = "code",
        request_id: Optional[Union[str, int]] = None,
    ) -> Dict[str, Any]:
        raw = await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/acp",
            payload={
                "jsonrpc": "2.0",
                "id": request_id if request_id is not None else str(uuid.uuid4()),
                "method": "session/new",
                "params": {"room_id": room_id, "mode": mode},
            },
        )
        return _unwrap_jsonrpc_result(raw)

    async def send_acp_prompt(
        self,
        org_id: str,
        *,
        room_id: str,
        text: Optional[str] = None,
        prompt: Optional[List[Dict[str, Any]]] = None,
        session_id: Optional[str] = None,
        reply_to_seq: Optional[int] = None,
        task_id: Optional[str] = None,
        create_task: Optional[bool] = None,
        task_title: Optional[str] = None,
        idempotency_key: Optional[str] = None,
        request_id: Optional[Union[str, int]] = None,
    ) -> Dict[str, Any]:
        resolved_key = (idempotency_key or "").strip() or str(uuid.uuid4())
        params: Dict[str, Any] = {"room_id": room_id, "idempotency_key": resolved_key}
        if session_id is not None:
            params["sessionId"] = session_id
        if text is not None:
            params["text"] = text
        if prompt is not None:
            params["prompt"] = prompt
        if reply_to_seq is not None:
            params["reply_to_seq"] = reply_to_seq
        if task_id is not None:
            params["task_id"] = task_id
        if create_task is not None:
            params["create_task"] = create_task
        if task_title is not None:
            params["task_title"] = task_title
        raw = await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/acp",
            payload={
                "jsonrpc": "2.0",
                "id": request_id if request_id is not None else str(uuid.uuid4()),
                "method": "session/prompt",
                "params": params,
            },
            idempotency_key=resolved_key,
        )
        return _unwrap_jsonrpc_result(raw)

    async def create_swarm(
        self,
        org_id: str,
        room_id: str,
        *,
        goal: str,
        branches: List[Dict[str, Any]],
        topology: Optional[str] = None,
        total_budget_microcents: Optional[int] = None,
        max_rounds: Optional[int] = None,
        eval_suite_id: Optional[str] = None,
    ) -> KumiroSwarmRun:
        body: Dict[str, Any] = {"goal": goal, "branches": branches}
        if topology is not None:
            body["topology"] = topology
        if total_budget_microcents is not None:
            body["total_budget_microcents"] = total_budget_microcents
        if max_rounds is not None:
            body["max_rounds"] = max_rounds
        if eval_suite_id is not None:
            body["eval_suite_id"] = eval_suite_id
        res = await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/swarms",
            payload=body,
        )
        return KumiroSwarmRun.from_dict(res)

    async def list_swarms(self, org_id: str, room_id: str) -> List[KumiroSwarmRun]:
        res = await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/swarms",
        )
        items = res.get("swarms", [])
        if not isinstance(items, list):
            return []
        return [KumiroSwarmRun.from_dict(item) for item in items if isinstance(item, dict)]

    async def advance_swarm(
        self,
        org_id: str,
        room_id: str,
        swarm_id: str,
        *,
        synthesis_summary: Optional[str] = None,
        candidate: Optional[Dict[str, Any]] = None,
        recover_stale: Optional[bool] = None,
    ) -> KumiroSwarmRun:
        body: Dict[str, Any] = {}
        if synthesis_summary is not None:
            body["synthesis_summary"] = synthesis_summary
        if candidate is not None:
            body["candidate"] = candidate
        if recover_stale is not None:
            body["recover_stale"] = recover_stale
        res = await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/swarms/{urllib.parse.quote(swarm_id, safe='')}/advance",
            payload=body,
        )
        return KumiroSwarmRun.from_dict(res)

    async def create_checkpoint(
        self,
        org_id: str,
        room_id: str,
        *,
        label: str,
        description: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"label": label}
        if description is not None:
            body["description"] = description
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/checkpoints",
            payload=body,
        )

    async def create_room_branch(
        self,
        org_id: str,
        room_id: str,
        checkpoint_id: str,
        *,
        name: str,
        branch_mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {"name": name}
        if branch_mode is not None:
            body["branch_mode"] = branch_mode
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/checkpoints/{urllib.parse.quote(checkpoint_id, safe='')}/branch",
            payload=body,
        )

    async def query_knowledge_graph(
        self,
        org_id: str,
        room_id: str,
        *,
        q: Optional[str] = None,
        kind: Optional[str] = None,
        include_inherited: Optional[bool] = None,
    ) -> Dict[str, Any]:
        params: Dict[str, Any] = {}
        if q is not None:
            params["q"] = q
        if kind is not None:
            params["kind"] = kind
        if include_inherited is not None:
            params["include_inherited"] = "1" if include_inherited else "0"
        query = f"?{urllib.parse.urlencode(params)}" if params else ""
        return await self.request(
            "GET",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/kg/query{query}",
        )

    async def generate_compliance_bundle(
        self,
        org_id: str,
        *,
        framework: Optional[str] = None,
        window_days: Optional[int] = None,
        format: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if framework is not None:
            body["framework"] = framework
        if window_days is not None:
            body["window_days"] = window_days
        if format is not None:
            body["format"] = format
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/compliance/evidence-bundles",
            payload=body,
        )

    async def run_watchdog_scan(
        self,
        org_id: str,
        room_id: str,
        *,
        dry_run: Optional[bool] = None,
        simulate_fault: Optional[str] = None,
    ) -> Dict[str, Any]:
        body: Dict[str, Any] = {}
        if dry_run is not None:
            body["dry_run"] = dry_run
        if simulate_fault is not None:
            body["simulate_fault"] = simulate_fault
        return await self.request(
            "POST",
            f"/orgs/{urllib.parse.quote(org_id, safe='')}/rooms/{urllib.parse.quote(room_id, safe='')}/watchdog/scan",
            payload=body,
        )

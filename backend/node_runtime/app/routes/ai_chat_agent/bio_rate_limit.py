# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Request pacing, retry, and caching for calls to biological APIs.

``RateLimiter`` serializes calls per host and enforces a minimum gap
between them. ``smart_request`` builds the full pipeline used by every
fetcher: disk-cache lookup, host pacing, the actual HTTP call (stdlib
``urllib`` - no ``requests`` dependency in the node workdir),
status-to-exception translation, and bounded exponential retries.
"""
from __future__ import annotations

import functools
import json
import ssl
import uuid
import urllib.error
import urllib.parse
import urllib.request
from logging import getLogger
from threading import Lock
from time import monotonic, sleep
from typing import Any, Callable, Dict, Mapping, Optional, TypeVar

from .bio_exceptions import (
    APIError, APINotFoundError, APIRateLimitError, APIServerError,
    APITimeoutError, APIValidationError, raise_for_status,
)

logger = getLogger(__name__)
_Out = TypeVar("_Out")


class HttpResponse:
    """Minimal response shape matching what ``raise_for_status`` / fetchers
    expect from the old ``requests`` Response (status_code, text, json,
    headers, url)."""

    __slots__ = ("status_code", "headers", "url", "text", "_body")

    def __init__(
        self,
        status_code: int,
        body: bytes,
        headers: Mapping[str, str],
        url: str,
    ) -> None:
        self.status_code = status_code
        self.headers = headers
        self.url = url
        self._body = body
        self.text = body.decode("utf-8", "replace")

    def json(self) -> Any:
        return json.loads(self.text)

    def raise_for_status(self) -> None:
        if not (200 <= self.status_code < 300):
            raise urllib.error.HTTPError(
                self.url, self.status_code, self.text, None, None,
            )


def _ssl_context() -> ssl.SSLContext:
    """Prefer certifi's CA bundle when present — Windows hosts with a
    corporate/MITM cert in the system store often fail
    ``create_default_context()`` with CERTIFICATE_VERIFY_FAILED while
    certifi (and httpx) still verify public APIs cleanly."""
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


def _http_via_httpx(
    method: str,
    url: str,
    *,
    headers: Optional[Dict[str, str]],
    params: Optional[Dict[str, Any]],
    json_data: Optional[Dict[str, Any]],
    data: Any,
    files: Optional[Dict[str, Any]],
    timeout: float,
) -> HttpResponse:
    import httpx

    kw: Dict[str, Any] = {
        "method": method.upper(),
        "url": url,
        "headers": headers or {},
        "params": params,
        "timeout": timeout,
    }
    if files is not None:
        # httpx wants {name: (filename, content)} — same shape we use
        kw["files"] = files
    elif json_data is not None:
        kw["json"] = json_data
    elif data is not None:
        kw["content"] = (
            data if isinstance(data, (bytes, str))
            else urllib.parse.urlencode(data).encode("utf-8")
        )
    with httpx.Client(verify=True, follow_redirects=True) as client:
        resp = client.request(**kw)
        return HttpResponse(
            resp.status_code, resp.content, dict(resp.headers), str(resp.url),
        )


def _http_via_urllib(
    method: str,
    url: str,
    *,
    headers: Optional[Dict[str, str]],
    params: Optional[Dict[str, Any]],
    json_data: Optional[Dict[str, Any]],
    data: Any,
    files: Optional[Dict[str, Any]],
    timeout: float,
) -> HttpResponse:
    if params:
        query = urllib.parse.urlencode(
            {k: v for k, v in params.items() if v is not None}, doseq=True)
        url = f"{url}{'&' if '?' in url else '?'}{query}" if query else url

    hdrs: Dict[str, str] = dict(headers or {})
    body: Optional[bytes] = None

    if files is not None:
        boundary = f"----sorcery{uuid.uuid4().hex}"
        parts: list[bytes] = []
        for name, spec in files.items():
            if isinstance(spec, tuple):
                filename, content = spec[0], spec[1]
            else:
                filename, content = None, spec
            if isinstance(content, str):
                content_b = content.encode("utf-8")
            elif isinstance(content, bytes):
                content_b = content
            else:
                content_b = str(content).encode("utf-8")
            disp = f'form-data; name="{name}"'
            if filename:
                disp += f'; filename="{filename}"'
            parts.append(
                f"--{boundary}\r\nContent-Disposition: {disp}\r\n\r\n"
                .encode("utf-8") + content_b + b"\r\n"
            )
        parts.append(f"--{boundary}--\r\n".encode("utf-8"))
        body = b"".join(parts)
        hdrs.setdefault(
            "Content-Type", f"multipart/form-data; boundary={boundary}")
    elif json_data is not None:
        body = json.dumps(json_data).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    elif data is not None:
        if isinstance(data, bytes):
            body = data
        elif isinstance(data, str):
            body = data.encode("utf-8")
        else:
            body = urllib.parse.urlencode(data).encode("utf-8")
            hdrs.setdefault(
                "Content-Type", "application/x-www-form-urlencoded")

    req = urllib.request.Request(
        url, data=body, headers=hdrs, method=method.upper())
    ctx = _ssl_context()
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
            raw = resp.read()
            resp_headers = {k: v for k, v in resp.headers.items()}
            return HttpResponse(resp.getcode() or 200, raw, resp_headers,
                                resp.geturl() or url)
    except urllib.error.HTTPError as exc:
        raw = exc.read() if exc.fp is not None else b""
        resp_headers = (
            {k: v for k, v in exc.headers.items()} if exc.headers else {})
        return HttpResponse(int(exc.code), raw, resp_headers, url)


def http_request(
    method: str,
    url: str,
    *,
    headers: Optional[Dict[str, str]] = None,
    params: Optional[Dict[str, Any]] = None,
    json_data: Optional[Dict[str, Any]] = None,
    data: Any = None,
    files: Optional[Dict[str, Any]] = None,
    timeout: float = 30,
) -> HttpResponse:
    """Blocking HTTP without a hard ``requests`` dependency.

    Prefers ``httpx`` when installed (backend / pack envs already ship
    it), else stdlib ``urllib`` with a certifi CA bundle when available.
    Supports query params, JSON body, raw body, and simple multipart
    ``files`` (requests-style ``{name: (filename|None, content)}``).
    """
    try:
        import httpx  # noqa: F401
        return _http_via_httpx(
            method, url, headers=headers, params=params,
            json_data=json_data, data=data, files=files, timeout=timeout,
        )
    except ImportError:
        pass
    return _http_via_urllib(
        method, url, headers=headers, params=params,
        json_data=json_data, data=data, files=files, timeout=timeout,
    )


class RateLimiter:  # process-wide call budget
    """Spaces out outbound calls so each host stays under its cap.

    The limiter is a singleton - ``RateLimiter()`` always hands back the
    same object, so every fetcher draws from one shared budget.
    """

    DEFAULT_RATE = 5  # calls/second when the host has no explicit cap

    _shared: Optional["RateLimiter"] = None
    _spawn_guard = Lock()

    def __new__(cls) -> "RateLimiter":  # single shared instance
        with cls._spawn_guard:
            if cls._shared is None:
                instance = super().__new__(cls)
                instance._primed = False
                cls._shared = instance
        return cls._shared

    def __init__(self) -> None:
        if self._primed:
            return
        self._primed = True
        self._caps: Dict[str, float] = {}
        self._last_hit: Dict[str, float] = {}
        self._lanes: Dict[str, Lock] = {}
        self._lanes_guard = Lock()

    def set_rate(
        self, host: str, requests_per_second: float
    ) -> None:
        """Cap ``host`` at the given number of calls per second."""
        with self._lanes_guard:
            self._caps[host] = requests_per_second
            self._lanes.setdefault(host, Lock())

    def acquire(self, host: str) -> None:
        """Block the caller until the next hit on ``host`` is in budget."""
        lane = self._lanes.get(host)
        if lane is None:
            with self._lanes_guard:
                lane = self._lanes.setdefault(host, Lock())
        spacing = 1.0 / self._caps.get(host, self.DEFAULT_RATE)
        with lane:
            gap = monotonic() - self._last_hit.get(host, 0.0)
            if gap < spacing:
                sleep(spacing - gap)
            self._last_hit[host] = monotonic()


_limiter = RateLimiter()

# Conservative per-host call budgets (requests/second).
_HOST_BUDGETS = [
    ("api.gdc.cancer.gov", 3), ("api.genopedia.org", 3),
    ("api.ncbi.nlm.nih.gov", 3), ("api.openfda.gov", 4),
    ("clinicaltables.nlm.nih.gov", 3), ("eutils.ncbi.nlm.nih.gov", 3),
    ("gnomad.broadinstitute.org", 3), ("maayanlab.cloud", 3),
    ("pubchem.ncbi.nlm.nih.gov", 5), ("rest.ensembl.org", 10),
    ("rest.uniprot.org", 5), ("string-db.org", 2),
    ("www.cbioportal.org", 3), ("www.chembl.org", 5),
    ("www.ebi.ac.uk", 5), ("www.genenames.org", 3),
]
for _host, _cap in _HOST_BUDGETS:
    _limiter.set_rate(_host, _cap)

_AGENT_TAG = "SorceryStudio/1.0 (bioinformatics research platform)"


def retry_with_backoff(max_retries: int = 3, base_delay: float = 1.0, max_delay: float = 30.0, retry_on: tuple = (APIRateLimitError, APIServerError, APITimeoutError)) -> Callable:
    """Decorator: rerun a callable while transient API errors persist.

    The wait doubles each attempt from ``base_delay``, capped at
    ``max_delay``; a 429 carrying a server hint waits ``retry_after``
    instead. Failures outside ``retry_on`` propagate immediately.
    """

    def wrap(func: Callable[..., _Out]) -> Callable[..., _Out]:
        @functools.wraps(func)  # keep the wrapped name and docstring
        def invoke(*args, **kwargs) -> _Out:
            failure: Optional[Exception] = None
            for attempt in range(1 + max_retries):
                try:
                    outcome = func(*args, **kwargs)
                    return outcome
                except retry_on as exc:
                    failure = exc
                    if attempt >= max_retries:
                        break
                    if isinstance(exc, APIRateLimitError) and exc.retry_after:
                        pause = exc.retry_after
                    else:
                        pause = min(base_delay * 2 ** attempt, max_delay)
                    logger.warning(f"{func.__name__} retryable failure on try {attempt + 1}/{max_retries} ({exc}); next attempt in {pause:.1f}s")
                    sleep(pause)
            raise failure
        return invoke
    return wrap


def _backoff_seconds(exc: APIError, attempt: int) -> float:
    """How long to wait before the next try of a failed request."""
    if isinstance(exc, APIRateLimitError) and exc.retry_after:
        return exc.retry_after
    return min(2.0 ** attempt, 30.0)


def smart_request(  # the shared request pipeline
    url: str, method: str = "GET", params: Optional[Dict] = None,
    headers: Optional[Dict] = None, json_data: Optional[Dict] = None,
    service: str = "", timeout: int = 30, use_cache: bool = True,
    cache_ttl: Optional[int] = None, max_retries: int = 3) -> Dict[str, Any]:
    """Perform one HTTP call with pacing, caching, and retries.

    GET replies are served from (and stored into) the local cache.
    Responses come back as ``{"success": True, "result": ...,
    "query_info": {...}}``; failures become the exception's ``to_dict``
    envelope instead of raising.
    """
    from . import bio_cache as _store

    verb = method.upper()

    if use_cache and verb == "GET":
        hit = _store.get_cached(url, params, service=service)
        if hit is not None:
            hit["from_cache"] = True
            return hit

    host = urllib.parse.urlparse(url).hostname or ""

    headers = (
        headers if headers is not None else {"Accept": "application/json"}
    )
    headers.setdefault("User-Agent", _AGENT_TAG)

    last_failure: Optional[dict] = None
    for attempt in range(1 + max_retries):
        try:
            _limiter.acquire(host)
            if verb not in ("GET", "POST"):
                return dict(
                    success=False, error=f"Unsupported method: {method}"
                )
            reply = http_request(
                verb, url, headers=headers, params=params,
                json_data=json_data if verb == "POST" else None,
                timeout=timeout,
            )

            raise_for_status(reply, service, url)

            try:
                payload = reply.json()
            except ValueError:  # not JSON - keep the raw body
                payload = {"raw_text": reply.text}

            envelope = dict(
                success=True,
                query_info=dict(
                    endpoint=url, method=method, service=service,
                    status_code=reply.status_code,
                ),
                result=payload,
            )
            if use_cache and verb == "GET":
                _store.set_cached(
                    url, envelope, params, service=service, ttl=cache_ttl
                )
            return envelope

        except (APINotFoundError, APIValidationError) as exc:
            return exc.to_dict()

        except (APIRateLimitError, APIServerError, APITimeoutError) as exc:
            last_failure = exc.to_dict()
            if attempt >= max_retries:
                return last_failure
            pause = _backoff_seconds(exc, attempt)
            logger.warning(f"{service}: transient failure ({exc}); retry {attempt + 1}/{max_retries} in {pause:.1f}s")
            sleep(pause)

        except APIError as exc:
            return exc.to_dict()

        except TimeoutError:  # socket deadline hit (urllib)
            return APITimeoutError(
                service, url=url, timeout=timeout
            ).to_dict()

        except Exception as exc:  # connection error and friends
            # urllib raises URLError / OSError / TimeoutError subclasses
            name = type(exc).__name__
            if "Timeout" in name or "timed out" in str(exc).lower():
                return APITimeoutError(
                    service, url=url, timeout=timeout
                ).to_dict()
            excerpt = ""
            upstream = getattr(exc, "response", None)
            if upstream:
                try:
                    excerpt = upstream.text[:1000]
                except Exception:  # body not readable
                    excerpt = ""
            return dict(
                success=False,
                error=f"{service} request failed: {exc}",
                query_info=dict(
                    endpoint=url, method=method, service=service
                ),
                response_text=excerpt,
            )

    if last_failure is not None:
        return last_failure
    return dict(success=False, error="Unknown error")

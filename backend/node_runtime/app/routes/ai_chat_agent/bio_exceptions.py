# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Failure taxonomy for the biological database access layer.

Each exception carries a stable ``code`` string an agent can switch on,
an arbitrary ``details`` mapping with upstream context (status codes,
retry hints, rejected identifiers), and a ``to_dict`` serializer that
produces the JSON envelope returned to tool callers.
"""
from typing import Any, Dict, Optional


class BioError(Exception):  # root of the bio error tree
    """Common ancestor for every error raised by this package."""

    code = "bio_error"

    def __init__(
        self,
        message: str,
        *,
        code: Optional[str] = None,
        details: Optional[Dict[str, Any]] = None,
    ) -> None:
        Exception.__init__(self, message)
        self.message: str = message
        self.details = dict(details) if details else {}
        if code:
            self.code = code  # caller override beats the class default

    def to_dict(self) -> dict:  # wire envelope
        """Serialize this error into the standard wire envelope."""
        envelope = {"error": True}
        envelope["code"] = self.code
        envelope["message"] = self.message
        envelope["details"] = self.details
        return envelope


class APIError(BioError):  # transport-level failure against a remote API
    """An HTTP exchange with an upstream service went wrong."""

    code: str = "api_error"

    def __init__(
        self,
        message: str,
        *,
        service: str = "",
        status_code: Optional[int] = None,
        url: str = "",
        code: Optional[str] = None,
        details: Optional[Dict[str, Any]] = None,
    ) -> None:
        BioError.__init__(self, message, code=code, details=details)
        self.service: str = service
        self.status_code: Optional[int] = status_code
        self.url: str = url

    def to_dict(self) -> dict:  # envelope + upstream context
        """Envelope plus the service, HTTP status, and request URL."""
        envelope = super().to_dict()
        envelope["service"] = self.service
        envelope["status_code"] = self.status_code
        envelope["url"] = self.url
        return envelope


class APIServerError(APIError):  # upstream 5xx
    """The remote service returned a server-side failure."""

    code: str = "api_server_error"

    def __init__(
        self,
        service: str,
        status_code: int,
        url: str = "",
        response_text: str = "",
    ) -> None:
        message = (
            f"{service} reported an internal failure (HTTP {status_code})"
            " — worth retrying shortly."
        )
        if url:
            message = f"{message} URL: {url}"
        super().__init__(
            message,
            service=service,
            status_code=status_code,
            url=url,
            details=dict(response_text=response_text[:500]),
        )


class APIRateLimitError(APIError):  # upstream 429
    """The service asked us to slow down; honor ``retry_after`` if given."""

    code: str = "api_rate_limit"

    def __init__(
        self,
        service: str,
        retry_after: Optional[float] = None,
        url: str = "",
    ) -> None:
        self.retry_after: Optional[float] = retry_after
        message = f"{service} throttled this request (rate limit hit)."
        if retry_after:
            message += f" Wait {retry_after}s before retrying."
        super().__init__(
            message,
            service=service,
            status_code=429,
            url=url,
            details=dict(retry_after=retry_after),
        )


class APINotFoundError(APIError):  # upstream 404
    """The requested record does not exist on the remote service."""

    code: str = "api_not_found"

    def __init__(
        self,
        service: str,
        url: str = "",
        detail: str = "",
    ) -> None:
        message = f"{service} has no record matching this request."
        if detail:
            message += f" {detail}"
        super().__init__(
            message,
            service=service,
            status_code=404,
            url=url,
            details=dict(detail=detail),
        )


class APIValidationError(APIError):  # upstream 400
    """The service rejected the request payload as malformed."""

    code: str = "api_validation_error"

    def __init__(
        self,
        service: str,
        detail: str = "",
        url: str = "",
    ) -> None:
        message = f"{service} refused the request as invalid."
        if detail:
            message += f" {detail}"
        super().__init__(
            message,
            service=service,
            status_code=400,
            url=url,
            details=dict(detail=detail),
        )


class APITimeoutError(APIError):  # connection or read deadline exceeded
    """The remote service did not answer inside the allowed window."""

    code: str = "api_timeout"

    def __init__(
        self,
        service: str,
        url: str = "",
        timeout: Optional[float] = None,
    ) -> None:
        self.timeout: Optional[float] = timeout
        message = f"Call to {service} did not finish in time"
        if bool(timeout):
            message += f" (limit {timeout}s)"
        super().__init__(
            message + ".",
            service=service,
            url=url,
            details=dict(timeout=timeout),
        )


class IDTranslationError(BioError):  # cross-database identifier mapping failed
    """Could not translate gene or compound IDs between databases."""

    code: str = "id_translation_error"

    def __init__(
        self,
        message: str,
        *,
        source_db: str = "",
        target_db: str = "",
        failed_ids: Optional[list] = None,
    ) -> None:
        self.source_db: str = source_db
        self.target_db: str = target_db
        self.failed_ids = list(failed_ids) if failed_ids else []
        super().__init__(
            message,
            details={
                "source_db": source_db,
                "target_db": target_db,
                "failed_ids": failed_ids,
            },
        )


class CacheError(BioError):  # local cache layer failure
    """The on-disk response cache misbehaved."""

    code: str = "cache_error"


class EnrichmentError(BioError):  # enrichment computation failure
    """A gene-set enrichment computation could not complete."""

    code: str = "enrichment_error"


def raise_for_status(
    response,
    service: str,
    url: str = "",
) -> None:
    """Convert a non-2xx HTTP response into the matching ``APIError``.

    ``service`` names the upstream for message text; ``url`` overrides
    the URL pulled off the response object when provided.
    """
    status = response.status_code
    if 200 <= status < 300:
        return

    target_url = url or getattr(response, "url", "")
    body = getattr(response, "text", "")
    excerpt = body[:500] + "..." if len(body) > 500 else body

    if status == 400:
        raise APIValidationError(service, detail=excerpt, url=target_url)
    if status == 404:
        raise APINotFoundError(service, url=target_url, detail=excerpt)
    if status == 429:
        wait: Optional[float] = None
        raw_hint = response.headers.get("Retry-After")
        if raw_hint:
            try:
                wait = float(raw_hint)
            except ValueError:  # non-numeric Retry-After hint
                wait = None
        raise APIRateLimitError(service, retry_after=wait, url=target_url)
    if status >= 500:
        raise APIServerError(
            service, status, url=target_url, response_text=excerpt
        )

    raise APIError(f"{service} answered with HTTP {status}. {excerpt}",
                   service=service, status_code=status, url=target_url)

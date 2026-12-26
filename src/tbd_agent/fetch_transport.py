"""Polite, credential-free website fetching for the observation plane.

The real transport is deliberately disabled by default.  Requests carry only a
fixed user agent, accept headers, and cache validators; there is no surface for
cookies, authorization headers, or broker handles.  Browser rendering remains a
separate Node/extension responsibility.
"""

from __future__ import annotations

import json
import logging
import os
import re
import urllib.error
import urllib.request
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from enum import StrEnum
from html.parser import HTMLParser
from typing import Callable, Iterable, Mapping, Protocol
from urllib.parse import urlparse

from .canonical import canonical_json, digest, utc_now


LOGGER = logging.getLogger(__name__)
DEFAULT_USER_AGENT = "TheWindow-ObservationGateway/1.0 (+polite-public-observation)"
DEFAULT_MAX_BODY_BYTES = 1_000_000


class FetchTier(StrEnum):
    CONDITIONAL = "conditional"
    FEED = "feed"
    RENDER = "render"


class ChangeSignal(StrEnum):
    UNCHANGED = "unchanged"
    CHANGED = "changed"
    INDETERMINATE = "indeterminate"


@dataclass(frozen=True)
class FetchRequest:
    """A deliberately narrow public-observation request.

    Callers cannot add arbitrary headers.  In particular, cookies,
    authorization, credentials, and user profile values have no representation.
    """

    url: str
    tier: FetchTier = FetchTier.CONDITIONAL
    prior_etag: str | None = None
    prior_last_modified: str | None = None
    timeout_seconds: float = 15.0
    user_agent: str = DEFAULT_USER_AGENT

    def __post_init__(self) -> None:
        parsed = urlparse(self.url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("fetch URL must be an absolute HTTP(S) URL")
        if parsed.username is not None or parsed.password is not None:
            raise ValueError("fetch URL must not contain credentials")
        if self.timeout_seconds <= 0:
            raise ValueError("fetch timeout must be positive")
        if not self.user_agent.strip():
            raise ValueError("fetch user agent must not be empty")

    @property
    def headers(self) -> Mapping[str, str]:
        accept = (
            "application/atom+xml, application/rss+xml, application/xml, "
            "application/json, text/xml;q=0.9, text/plain;q=0.8"
            if self.tier is FetchTier.FEED
            else "text/html, application/xhtml+xml, application/json;q=0.9, */*;q=0.1"
        )
        headers = {
            "Accept": accept,
            "User-Agent": self.user_agent,
            "Cache-Control": "no-cache",
        }
        if self.prior_etag:
            headers["If-None-Match"] = self.prior_etag
        if self.prior_last_modified:
            headers["If-Modified-Since"] = self.prior_last_modified
        return headers


@dataclass(frozen=True)
class FetchResponse:
    status: int | None
    not_modified: bool = False
    etag: str | None = None
    last_modified: str | None = None
    retry_after_seconds: float | None = None
    cache_control: str | None = None
    normalized_fragment: str = ""
    content_digest: str | None = None
    fetched_at: datetime = field(default_factory=utc_now)
    error: str | None = None
    final_url: str | None = None

    @classmethod
    def from_body(
        cls,
        body: str | bytes,
        *,
        status: int = 200,
        content_type: str | None = None,
        etag: str | None = None,
        last_modified: str | None = None,
        cache_control: str | None = None,
        fetched_at: datetime | None = None,
        final_url: str | None = None,
    ) -> "FetchResponse":
        text = body.decode("utf-8", errors="replace") if isinstance(body, bytes) else body
        fragment = normalize_fragment(text, content_type=content_type)
        return cls(
            status=status,
            etag=etag,
            last_modified=last_modified,
            cache_control=cache_control,
            normalized_fragment=fragment,
            content_digest=digest(fragment),
            fetched_at=fetched_at or utc_now(),
            final_url=final_url,
        )

    @classmethod
    def unchanged(
        cls,
        *,
        etag: str | None = None,
        last_modified: str | None = None,
        cache_control: str | None = None,
        fetched_at: datetime | None = None,
        final_url: str | None = None,
    ) -> "FetchResponse":
        return cls(
            status=304,
            not_modified=True,
            etag=etag,
            last_modified=last_modified,
            cache_control=cache_control,
            fetched_at=fetched_at or utc_now(),
            final_url=final_url,
        )

    @classmethod
    def rate_limited(
        cls,
        *,
        status: int = 429,
        retry_after_seconds: float | None = None,
        fetched_at: datetime | None = None,
        final_url: str | None = None,
    ) -> "FetchResponse":
        if status not in {429, 503}:
            raise ValueError("rate-limited response status must be 429 or 503")
        return cls(
            status=status,
            retry_after_seconds=retry_after_seconds,
            fetched_at=fetched_at or utc_now(),
            error=f"provider returned HTTP {status}",
            final_url=final_url,
        )

    @classmethod
    def failed(
        cls,
        error: str,
        *,
        status: int | None = None,
        fetched_at: datetime | None = None,
        final_url: str | None = None,
    ) -> "FetchResponse":
        return cls(
            status=status,
            fetched_at=fetched_at or utc_now(),
            error=error,
            final_url=final_url,
        )


class FetchTransport(Protocol):
    def fetch(self, request: FetchRequest) -> FetchResponse: ...


ScriptedFetch = FetchResponse | Exception | Callable[[FetchRequest], FetchResponse]


class FakeFetchTransport:
    """Deterministic scripted transport used by ordinary tests."""

    def __init__(
        self,
        scripted: Mapping[str, Iterable[ScriptedFetch]] | None = None,
        *,
        clock: Callable[[], datetime] = utc_now,
    ) -> None:
        self.clock = clock
        self.requests: list[FetchRequest] = []
        self._scripted: dict[str, deque[ScriptedFetch]] = defaultdict(deque)
        for url, responses in (scripted or {}).items():
            if isinstance(responses, (FetchResponse, Exception)) or callable(responses):
                self._scripted[url].append(responses)
            else:
                self._scripted[url].extend(responses)

    @property
    def calls(self) -> tuple[FetchRequest, ...]:
        return tuple(self.requests)

    def queue(self, url: str, *responses: ScriptedFetch) -> None:
        self._scripted[url].extend(responses)

    add_response = queue
    script = queue

    def fetch(self, request: FetchRequest) -> FetchResponse:
        self.requests.append(request)
        queue = self._scripted.get(request.url)
        if not queue:
            return FetchResponse.failed(
                "no scripted fake response",
                fetched_at=self.clock(),
                final_url=request.url,
            )
        scripted = queue.popleft()
        if isinstance(scripted, Exception):
            raise scripted
        response = scripted(request) if callable(scripted) else scripted
        if response.final_url is None:
            return FetchResponse(
                status=response.status,
                not_modified=response.not_modified,
                etag=response.etag,
                last_modified=response.last_modified,
                retry_after_seconds=response.retry_after_seconds,
                cache_control=response.cache_control,
                normalized_fragment=response.normalized_fragment,
                content_digest=response.content_digest,
                fetched_at=response.fetched_at,
                error=response.error,
                final_url=request.url,
            )
        return response


class UrllibFetchTransport:
    """Dependency-free public HTTP transport, gated by an explicit enable flag."""

    def __init__(
        self,
        *,
        enabled: bool = False,
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
        clock: Callable[[], datetime] = utc_now,
        opener: Callable[..., object] | None = None,
    ) -> None:
        if max_body_bytes <= 0:
            raise ValueError("max_body_bytes must be positive")
        self.enabled = enabled
        self.max_body_bytes = max_body_bytes
        self.clock = clock
        self.opener = opener

    def fetch(self, request: FetchRequest) -> FetchResponse:
        fetched_at = self.clock()
        if not self.enabled:
            return FetchResponse.failed(
                "real website fetching is disabled",
                fetched_at=fetched_at,
                final_url=request.url,
            )
        if request.tier is FetchTier.RENDER:
            return FetchResponse.failed(
                "render tier is delegated to the browser runtime",
                fetched_at=fetched_at,
                final_url=request.url,
            )

        document = urllib.request.Request(
            request.url,
            method="GET",
            headers=dict(request.headers),
        )
        try:
            opener = self.opener or urllib.request.urlopen
            with opener(document, timeout=request.timeout_seconds) as response:
                raw_status = getattr(response, "status", None)
                status = int(raw_status if raw_status is not None else response.getcode())
                headers = response.headers
                final_url = str(response.geturl())
                if status == 304:
                    return self._not_modified(headers, fetched_at, final_url)
                body = response.read(self.max_body_bytes + 1)
                if len(body) > self.max_body_bytes:
                    return FetchResponse.failed(
                        "website response exceeded the configured body limit",
                        status=status,
                        fetched_at=fetched_at,
                        final_url=final_url,
                    )
                if not 200 <= status < 300:
                    return self._http_failure(status, headers, fetched_at, final_url)
                return FetchResponse.from_body(
                    body,
                    status=status,
                    content_type=headers.get("Content-Type"),
                    etag=headers.get("ETag"),
                    last_modified=headers.get("Last-Modified"),
                    cache_control=headers.get("Cache-Control"),
                    fetched_at=fetched_at,
                    final_url=final_url,
                )
        except urllib.error.HTTPError as exc:
            final_url = str(exc.geturl() or request.url)
            if exc.code == 304:
                return self._not_modified(exc.headers, fetched_at, final_url)
            return self._http_failure(exc.code, exc.headers, fetched_at, final_url)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            return FetchResponse.failed(
                f"website fetch failed closed: {type(exc).__name__}",
                fetched_at=fetched_at,
                final_url=request.url,
            )

    def _not_modified(self, headers, fetched_at: datetime, final_url: str) -> FetchResponse:
        return FetchResponse.unchanged(
            etag=headers.get("ETag"),
            last_modified=headers.get("Last-Modified"),
            cache_control=headers.get("Cache-Control"),
            fetched_at=fetched_at,
            final_url=final_url,
        )

    def _http_failure(
        self,
        status: int,
        headers,
        fetched_at: datetime,
        final_url: str,
    ) -> FetchResponse:
        retry_after = _retry_after_seconds(headers.get("Retry-After"), fetched_at)
        if status in {429, 503}:
            return FetchResponse.rate_limited(
                status=status,
                retry_after_seconds=retry_after,
                fetched_at=fetched_at,
                final_url=final_url,
            )
        return FetchResponse.failed(
            f"provider returned HTTP {status}",
            status=status,
            fetched_at=fetched_at,
            final_url=final_url,
        )


def fetch_transport_from_env(env: Mapping[str, str] | None = None) -> FetchTransport:
    """Build a real transport only after an explicit operator opt-in."""

    values = os.environ if env is None else env
    if values.get("WINDOW_ENABLE_SITE_FETCH", "").strip() == "1":
        return UrllibFetchTransport(enabled=True)
    LOGGER.warning(
        "WINDOW_ENABLE_SITE_FETCH is absent; using FakeFetchTransport. "
        "No real website will be fetched."
    )
    return FakeFetchTransport()


def content_change(
    prior: str | FetchResponse | None,
    response: FetchResponse,
) -> ChangeSignal:
    """Interpret fetch evidence without turning an error into a state claim."""

    if response.status in {429, 503} or response.error:
        return ChangeSignal.INDETERMINATE
    if response.not_modified or response.status == 304:
        return ChangeSignal.UNCHANGED
    if response.status is None or not 200 <= response.status < 300 or not response.content_digest:
        return ChangeSignal.INDETERMINATE
    prior_digest = prior.content_digest if isinstance(prior, FetchResponse) else prior
    if prior_digest is None:
        return ChangeSignal.CHANGED
    return (
        ChangeSignal.UNCHANGED
        if prior_digest == response.content_digest
        else ChangeSignal.CHANGED
    )


class _VisibleTextParser(HTMLParser):
    _IGNORED = {"script", "style", "noscript", "template", "svg"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._ignored_depth = 0
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag.lower() in self._IGNORED:
            self._ignored_depth += 1

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in self._IGNORED and self._ignored_depth:
            self._ignored_depth -= 1

    def handle_data(self, data: str) -> None:
        if not self._ignored_depth:
            self.parts.append(data)


def normalize_fragment(body: str, *, content_type: str | None = None) -> str:
    """Remove presentation volatility while preserving semantic source text."""

    media_type = (content_type or "").partition(";")[0].strip().lower()
    stripped = body.lstrip()
    if media_type == "application/json" or stripped.startswith(("{", "[")):
        try:
            return canonical_json(json.loads(body))
        except (json.JSONDecodeError, TypeError):
            pass
    if "html" in media_type or re.search(r"<\s*(?:!doctype\s+html|html|body)\b", stripped, re.I):
        parser = _VisibleTextParser()
        try:
            parser.feed(body)
            body = " ".join(parser.parts)
        except Exception:
            # Malformed public markup is still normalized as inert text.
            body = re.sub(r"<[^>]+>", " ", body)
    elif "xml" in media_type or stripped.startswith("<"):
        body = re.sub(r"<[^>]+>", " ", body)
    return " ".join(body.split())


def _retry_after_seconds(value: str | None, now: datetime) -> float | None:
    if not value:
        return None
    value = value.strip()
    if value.isdigit():
        return float(value)
    try:
        retry_at = parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if retry_at.tzinfo is None:
        retry_at = retry_at.replace(tzinfo=UTC)
    return max(0.0, (retry_at.astimezone(UTC) - now.astimezone(UTC)).total_seconds())

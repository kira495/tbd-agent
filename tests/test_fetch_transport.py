from __future__ import annotations

import logging
import unittest
from datetime import UTC, datetime

from tbd_agent.fetch_transport import (
    ChangeSignal,
    FakeFetchTransport,
    FetchRequest,
    FetchResponse,
    FetchTier,
    UrllibFetchTransport,
    content_change,
    fetch_transport_from_env,
    normalize_fragment,
)


NOW = datetime(2026, 8, 22, 8, 0, tzinfo=UTC)


class _FakeHttpResponse:
    def __init__(
        self,
        body: bytes,
        *,
        status: int = 200,
        headers: dict[str, str] | None = None,
        url: str = "https://example.test/items",
    ) -> None:
        self.body = body
        self.status = status
        self.headers = headers or {}
        self.url = url

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def read(self, size: int = -1) -> bytes:
        return self.body if size < 0 else self.body[:size]

    def geturl(self) -> str:
        return self.url


class FetchTransportTests(unittest.TestCase):
    def test_normalization_removes_markup_volatility_and_canonicalizes_json(self) -> None:
        first = normalize_fragment(
            "<html><script>nonce = 1</script><body> Item   available </body></html>",
            content_type="text/html",
        )
        second = normalize_fragment(
            "<html><body>Item available</body><script>nonce = 2</script></html>",
            content_type="text/html",
        )
        self.assertEqual("Item available", first)
        self.assertEqual(first, second)
        self.assertEqual(
            '{"a":1,"b":2}',
            normalize_fragment('{"b": 2, "a": 1}', content_type="application/json"),
        )

    def test_change_detection_never_turns_errors_into_truth(self) -> None:
        first = FetchResponse.from_body("available", fetched_at=NOW)
        same = FetchResponse.from_body(" available ", fetched_at=NOW)
        changed = FetchResponse.from_body("sold out", fetched_at=NOW)
        self.assertEqual(ChangeSignal.CHANGED, content_change(None, first))
        self.assertEqual(ChangeSignal.UNCHANGED, content_change(first.content_digest, same))
        self.assertEqual(ChangeSignal.CHANGED, content_change(first.content_digest, changed))
        self.assertEqual(
            ChangeSignal.UNCHANGED,
            content_change(first.content_digest, FetchResponse.unchanged(fetched_at=NOW)),
        )
        self.assertEqual(
            ChangeSignal.INDETERMINATE,
            content_change(first.content_digest, FetchResponse.failed("timeout", fetched_at=NOW)),
        )
        self.assertEqual(
            ChangeSignal.INDETERMINATE,
            content_change(
                first.content_digest,
                FetchResponse.rate_limited(retry_after_seconds=30, fetched_at=NOW),
            ),
        )

    def test_fake_transport_is_scripted_and_requests_have_no_authority_headers(self) -> None:
        url = "https://example.test/items"
        transport = FakeFetchTransport(
            {
                url: [
                    FetchResponse.from_body("first", etag='"v1"', fetched_at=NOW),
                    FetchResponse.unchanged(etag='"v1"', fetched_at=NOW),
                ]
            }
        )
        first = transport.fetch(FetchRequest(url))
        second_request = FetchRequest(url, prior_etag=first.etag)
        second = transport.fetch(second_request)
        self.assertEqual(304, second.status)
        self.assertEqual('"v1"', second_request.headers["If-None-Match"])
        self.assertFalse(
            {name.lower() for name in second_request.headers}
            & {"authorization", "cookie", "proxy-authorization"}
        )

    def test_urllib_transport_sends_validators_caps_bodies_and_defers_render(self) -> None:
        captured = []

        def opener(request, *, timeout):
            captured.append((request, timeout))
            return _FakeHttpResponse(
                b"<html><body>Changed</body></html>",
                headers={"Content-Type": "text/html", "ETag": '"v2"'},
            )

        transport = UrllibFetchTransport(
            enabled=True,
            clock=lambda: NOW,
            opener=opener,
            max_body_bytes=100,
        )
        response = transport.fetch(
            FetchRequest(
                "https://example.test/items",
                prior_etag='"v1"',
                prior_last_modified="Wed, 21 Oct 2015 07:28:00 GMT",
                timeout_seconds=4,
            )
        )
        self.assertEqual("Changed", response.normalized_fragment)
        self.assertEqual('"v2"', response.etag)
        self.assertEqual('"v1"', captured[0][0].get_header("If-none-match"))
        self.assertEqual(4, captured[0][1])

        oversized = UrllibFetchTransport(
            enabled=True,
            clock=lambda: NOW,
            opener=lambda *_args, **_kwargs: _FakeHttpResponse(b"too large"),
            max_body_bytes=3,
        ).fetch(FetchRequest("https://example.test/items"))
        self.assertIn("body limit", oversized.error or "")
        self.assertEqual(
            ChangeSignal.INDETERMINATE,
            content_change(None, oversized),
        )
        render = transport.fetch(
            FetchRequest("https://example.test/items", tier=FetchTier.RENDER)
        )
        self.assertIn("browser runtime", render.error or "")
        self.assertEqual(1, len(captured))

    def test_real_transport_is_off_by_default(self) -> None:
        with self.assertLogs("tbd_agent.fetch_transport", logging.WARNING):
            transport = fetch_transport_from_env({})
        self.assertIsInstance(transport, FakeFetchTransport)
        disabled = UrllibFetchTransport(clock=lambda: NOW).fetch(
            FetchRequest("https://example.test/items")
        )
        self.assertIn("disabled", disabled.error or "")
        with self.assertRaisesRegex(ValueError, "credentials"):
            FetchRequest("https://user:secret@example.test/items")


if __name__ == "__main__":
    unittest.main()

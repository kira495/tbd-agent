from __future__ import annotations

import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from tbd_agent.fetch_transport import FakeFetchTransport, FetchResponse
from tbd_agent.models import SiteObservation
from tbd_agent.observation_gateway import ObservationGateway, ObservationKey


class _Clock:
    def __init__(self) -> None:
        self.now = datetime(2026, 8, 22, 8, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)


class ObservationGatewayTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        self.clock = _Clock()
        self.url = "https://example.test/inventory"
        self.key = ObservationKey(
            provider="example",
            capability="inventory.watch",
            resource=self.url,
            query_shape="item=fixture",
            region="IN",
        )
        self.transport = FakeFetchTransport(clock=self.clock)
        self.gateway = self._gateway()

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def _gateway(self, **overrides) -> ObservationGateway:
        values = {
            "transport": self.transport,
            "clock": self.clock,
            "jitter": lambda: 0.5,
            "base_interval": 10.0,
            "min_interval": 5.0,
            "max_interval": 40.0,
            "rate_capacity": 10.0,
            "rate_refill_per_second": 1.0,
        }
        values.update(overrides)
        return ObservationGateway(self.directory / "gateway.db", **values)

    def _subscribe(self, subject: str = "subject-1", version: str = "intent-v1") -> str:
        return self.gateway.subscribe(
            self.key,
            subject,
            version,
            purpose="watch public inventory",
        )

    def test_subscriptions_coalesce_to_one_fetch_and_fan_out_typed_observations(self) -> None:
        self._subscribe("subject-1", "intent-v1")
        self._subscribe("subject-2", "intent-v2")
        self.transport.queue(
            self.url,
            FetchResponse.from_body(
                "<html><body>Fixture available</body></html>",
                content_type="text/html",
                etag='"inventory-v1"',
                fetched_at=self.clock(),
            ),
        )

        self.assertTrue(self.gateway.run_watch_once())
        self.assertEqual(1, len(self.transport.requests))
        self.assertEqual(2, self.gateway.store.pending_delivery_count())
        delivered = []
        self.assertEqual(2, self.gateway.drain_observations(delivered.append))
        self.assertEqual({"subject-1", "subject-2"}, {item.subject_id for item in delivered})
        self.assertEqual(2, len({item.idempotency_key for item in delivered}))
        for event in delivered:
            self.assertIsInstance(event.observation, SiteObservation)
            self.assertTrue(event.needs_render)
            self.assertEqual("Fixture available", event.observation.visible_text[0])
            self.assertEqual(
                event.observation.evidence[0].content_digest,
                self.gateway.store.get_watch(self.key.watch_id).content_digest,
            )
            self.assertEqual(("needs_render",), event.observation.unknowns)

    def test_same_digest_and_304_emit_nothing_and_widen_interval(self) -> None:
        self._subscribe()
        self.transport.queue(
            self.url,
            FetchResponse.from_body("available", etag='"v1"', fetched_at=self.clock()),
            FetchResponse.from_body(" available ", etag='"v1"', fetched_at=self.clock()),
            FetchResponse.unchanged(etag='"v1"', fetched_at=self.clock()),
        )
        self.assertTrue(self.gateway.run_watch_once())
        self.assertEqual(1, self.gateway.drain_observations(lambda _event: None))

        self.clock.advance(10)
        self.assertTrue(self.gateway.run_watch_once())
        same = self.gateway.store.get_watch(self.key.watch_id)
        self.assertEqual(20, same.schedule.current_interval)
        self.assertEqual(0, self.gateway.store.pending_delivery_count())
        self.assertEqual('"v1"', self.transport.requests[-1].prior_etag)

        self.clock.advance(20)
        self.assertTrue(self.gateway.run_watch_once())
        unchanged = self.gateway.store.get_watch(self.key.watch_id)
        self.assertEqual(40, unchanged.schedule.current_interval)
        self.assertEqual(2, unchanged.schedule.consecutive_no_change)
        self.assertEqual(0, self.gateway.store.pending_delivery_count())

    def test_new_subscriber_receives_freshly_revalidated_shared_state_once(self) -> None:
        self._subscribe("subject-1", "intent-v1")
        self.transport.queue(
            self.url,
            FetchResponse.from_body("available", etag='"v1"', fetched_at=self.clock()),
        )
        self.gateway.run_watch_once()
        self.assertEqual(1, self.gateway.drain_observations(lambda _event: None))

        self.gateway.subscribe(
            self.key,
            "subject-2",
            "intent-v2",
            purpose="watch the same public inventory",
        )
        self.transport.queue(
            self.url,
            FetchResponse.unchanged(etag='"v1"', fetched_at=self.clock()),
        )
        self.assertTrue(self.gateway.run_watch_once())
        events = []
        self.assertEqual(1, self.gateway.drain_observations(events.append))
        self.assertEqual("subject-2", events[0].subject_id)
        self.assertFalse(events[0].needs_render)

    def test_errors_back_off_without_changing_stored_truth(self) -> None:
        self._subscribe()
        self.transport.queue(
            self.url,
            FetchResponse.failed("timeout", fetched_at=self.clock()),
        )
        self.assertTrue(self.gateway.run_watch_once())
        watch = self.gateway.store.get_watch(self.key.watch_id)
        self.assertIsNone(watch.content_digest)
        self.assertEqual(1, watch.failure_count)
        self.assertEqual(20, watch.schedule.current_interval)
        self.assertEqual(0, self.gateway.store.pending_delivery_count())

    def test_retry_after_is_provider_wide_and_repeated_429_pauses(self) -> None:
        self._subscribe()
        second_key = ObservationKey(
            "example",
            "price.watch",
            "https://example.test/prices",
            "sku=fixture",
            "IN",
        )
        self.gateway.subscribe(
            second_key,
            "subject-2",
            "intent-v2",
            purpose="watch public price",
        )
        self.transport.queue(
            self.url,
            *[
                FetchResponse.rate_limited(
                    retry_after_seconds=7,
                    fetched_at=self.clock(),
                )
                for _ in range(3)
            ],
        )
        self.transport.queue(
            second_key.resource,
            FetchResponse.from_body("price", fetched_at=self.clock()),
        )

        # Force deterministic ordering by making the second watch slightly later.
        self.assertTrue(self.gateway.run_watch_once())
        state = self.gateway.rate_governor.state("example", self.key.source)
        self.assertEqual(self.clock() + timedelta(seconds=7), state.cooldown_until)
        self.assertEqual(1, len(self.transport.requests))

        # Another due watch for the provider is deferred without a request.
        self.assertTrue(self.gateway.run_watch_once())
        self.assertEqual(1, len(self.transport.requests))
        self.assertTrue(
            self.gateway.unsubscribe(second_key, "subject-2", "intent-v2")
        )

        for expected_count in (2, 3):
            self.clock.advance(7)
            self.assertTrue(self.gateway.run_watch_once())
            state = self.gateway.rate_governor.state("example", self.key.source)
            self.assertEqual(expected_count, state.hard_limit_count)
        self.assertTrue(state.paused)
        self.assertEqual(0, self.gateway.store.pending_delivery_count())

        self.gateway.clear_provider_pause("example")
        self.assertFalse(
            self.gateway.rate_governor.state("example", self.key.source).paused
        )

    def test_token_bucket_exhaustion_defers_a_second_resource(self) -> None:
        self.gateway = self._gateway(rate_capacity=1.0, rate_refill_per_second=0.01)
        self._subscribe()
        second_url = "https://example.test/other"
        second_key = ObservationKey("example", "other.watch", second_url, "all", "IN")
        self.gateway.subscribe(
            second_key,
            "subject-2",
            "intent-v2",
            purpose="watch other public state",
        )
        self.transport.queue(
            self.url,
            FetchResponse.from_body("one", fetched_at=self.clock()),
        )
        self.transport.queue(
            second_url,
            FetchResponse.from_body("two", fetched_at=self.clock()),
        )
        self.assertTrue(self.gateway.run_watch_once())
        self.assertTrue(self.gateway.run_watch_once())
        self.assertEqual(1, len(self.transport.requests))

    def test_event_window_tightens_schedule_and_unsubscribe_stops_last_watch(self) -> None:
        window = (self.clock() - timedelta(seconds=1), self.clock() + timedelta(minutes=1))
        self.gateway.subscribe(
            self.key,
            "subject-1",
            "intent-v1",
            purpose="watch event inventory",
            event_window=window,
        )
        self.transport.queue(
            self.url,
            FetchResponse.from_body("changed", fetched_at=self.clock()),
        )
        self.assertTrue(self.gateway.run_watch_once())
        watch = self.gateway.store.get_watch(self.key.watch_id)
        self.assertEqual(5, watch.schedule.current_interval)
        self.assertTrue(self.gateway.unsubscribe(self.key, "subject-1", "intent-v1"))
        self.clock.advance(5)
        self.assertFalse(self.gateway.run_watch_once())
        self.assertEqual("inactive", self.gateway.store.get_watch(self.key.watch_id).status)

    def test_sink_failure_keeps_at_least_once_delivery_pending(self) -> None:
        self._subscribe()
        self.transport.queue(
            self.url,
            FetchResponse.from_body("changed", fetched_at=self.clock()),
        )
        self.gateway.run_watch_once()

        def fail(_event):
            raise RuntimeError("sink unavailable")

        with self.assertRaisesRegex(RuntimeError, "sink unavailable"):
            self.gateway.drain_observations(fail)
        self.assertEqual(1, self.gateway.store.pending_delivery_count())
        self.clock.advance(5)
        received = []
        self.assertEqual(1, self.gateway.drain_observations(received.append))
        self.assertEqual(1, len(received))

    def test_manual_provider_pause_is_immediate_and_independent(self) -> None:
        self._subscribe()
        self.transport.queue(
            self.url,
            FetchResponse.from_body("changed", fetched_at=self.clock()),
        )
        self.gateway.pause_provider("example")
        self.assertTrue(self.gateway.run_watch_once())
        self.assertEqual([], self.transport.requests)
        self.assertTrue(
            self.gateway.rate_governor.state("example", self.key.source).paused
        )


if __name__ == "__main__":
    unittest.main()

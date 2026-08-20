from __future__ import annotations

import tempfile
import unittest
from dataclasses import replace
from datetime import timedelta
from pathlib import Path

from tbd_agent.brokers import (
    AccountCreationBroker,
    AccountCreationMandate,
    AccountCreationRequest,
    AccountTerms,
    BrokerStatus,
    ClaimRequirement,
    CredentialVault,
    IntentReadinessPlanner,
    MemorySecretBackend,
    Money,
    PaymentBroker,
    PaymentMandate,
    PaymentQuote,
    ProfileVault,
)
from tbd_agent.canonical import digest, isoformat, utc_now
from tbd_agent.models import PrincipalGate


class BrokerBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.directory = Path(self.temp.name)
        self.backend = MemorySecretBackend()
        self.credentials = CredentialVault(self.directory / "credentials.db", backend=self.backend)
        self.profiles = ProfileVault(self.directory / "profiles.db", backend=self.backend)
        self.accounts = AccountCreationBroker(
            self.directory / "accounts.db",
            profiles=self.profiles,
            credentials=self.credentials,
        )
        self.payments = PaymentBroker(
            self.directory / "payments.db",
            profiles=self.profiles,
            credentials=self.credentials,
        )
        verified = isoformat()
        self.profiles.put_claim(
            subject_id="user-1",
            key="identity.legal_name",
            value="Asha Rao",
            sensitivity="personal",
            source="user",
            verified_at=verified,
        )
        self.profiles.put_claim(
            subject_id="user-1",
            key="contact.email",
            value="asha@example.com",
            sensitivity="personal",
            source="user",
            verified_at=verified,
        )
        self.profiles.put_claim(
            subject_id="user-1",
            key="address.billing",
            value={"line1": "1 MG Road", "city": "Bengaluru", "postal_code": "560001"},
            sensitivity="personal",
            source="user",
            verified_at=verified,
        )

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_profile_and_credential_values_stay_behind_exact_opaque_bindings(self) -> None:
        release = self.profiles.release(
            subject_id="user-1",
            provider="shop",
            origin="https://shop.example",
            effect_id="eff-1",
            requirements=(ClaimRequirement("contact.email", "account_creation", "email"),),
        )
        self.assertFalse(release.missing)
        self.assertNotIn("asha@example.com", str(release))
        binding = release.bindings[0]
        with self.assertRaises(PermissionError):
            self.profiles.resolve(binding.binding_id, origin="https://evil.example", purpose="account_creation")
        self.assertEqual(
            "asha@example.com",
            self.profiles.resolve(binding.binding_id, origin="https://shop.example", purpose="account_creation"),
        )
        self.assertNotIn(digest("asha@example.com").encode(), (self.directory / "profiles.db").read_bytes())

        credential_id = self.credentials.store(
            subject_id="user-1",
            provider="shop",
            origin="https://shop.example",
            kind="api_token",
            logical_key="primary",
            secret="super-secret-token",
        )
        secret_binding = self.credentials.bind(
            credential_id,
            subject_id="user-1",
            provider="shop",
            origin="https://shop.example",
            purpose="checkout",
            effect_id="eff-1",
        )
        self.assertNotIn("super-secret-token", str(secret_binding))
        self.assertNotIn(b"super-secret-token", (self.directory / "credentials.db").read_bytes())
        self.assertEqual(
            "super-secret-token",
            self.credentials.resolve(secret_binding.binding_id, origin="https://shop.example", purpose="checkout"),
        )
        with self.assertRaises(PermissionError):
            self.credentials.resolve(secret_binding.binding_id, origin="https://shop.example", purpose="checkout")

    def _account_request(self, *, terms: str = "sha256:terms-v1") -> AccountCreationRequest:
        return AccountCreationRequest(
            effect_id="eff-account",
            subject_id="user-1",
            provider="playo",
            origin="https://playo.example",
            terms=AccountTerms(terms),
            required_claims=(
                ClaimRequirement("identity.legal_name", "account_creation", "name"),
            ),
            possible_gates=(PrincipalGate.EMAIL_OTP, PrincipalGate.CAPTCHA),
        )

    def _account_mandate(self) -> AccountCreationMandate:
        return AccountCreationMandate(
            subject_id="user-1",
            provider="playo",
            origin="https://playo.example",
            approved_terms_digests=("sha256:terms-v1",),
            allowed_claims=("identity.legal_name", "contact.email"),
            valid_until=isoformat(utc_now() + timedelta(days=30)),
        )

    def test_account_broker_prevents_duplicates_and_frontloads_terms(self) -> None:
        drifted = self.accounts.prepare(self._account_request(terms="sha256:new-terms"), self._account_mandate())
        self.assertEqual(BrokerStatus.NEEDS_SETUP, drifted.status)
        self.assertIn("account.terms_approval", {issue.code for issue in drifted.issues})

        first = self.accounts.prepare(self._account_request(), self._account_mandate())
        second = self.accounts.prepare(self._account_request(), self._account_mandate())
        self.assertEqual(BrokerStatus.READY, first.status)
        self.assertEqual(first.account_handle, second.account_handle)
        self.assertEqual(first.credential_binding, second.credential_binding)
        self.assertNotIn("Asha Rao", str(first))
        self.assertNotIn("asha@example.com", str(first))
        self.assertEqual((PrincipalGate.EMAIL_OTP, PrincipalGate.CAPTCHA), first.predicted_gates)

        self.accounts.record_created(
            first.account_handle or "",
            provider_account_id="playo-user-7",
            recovery_verified=True,
        )
        existing = self.accounts.prepare(self._account_request(), self._account_mandate())
        self.assertEqual(BrokerStatus.EXISTING, existing.status)

    def _payment_mandate(self, instrument_id: str) -> PaymentMandate:
        return PaymentMandate(
            mandate_id="mandate-1",
            subject_id="user-1",
            instrument_id=instrument_id,
            provider="shop",
            origin="https://shop.example",
            per_effect_limit=Money("INR", 7_000),
            aggregate_limit=Money("INR", 10_000),
            allowed_effect_types=("capture_payment",),
            approved_terms_digests=("sha256:checkout-v1",),
            valid_until=isoformat(utc_now() + timedelta(days=30)),
        )

    def _quote(self, effect_amount: int) -> PaymentQuote:
        return PaymentQuote(
            quote_id=f"quote-{effect_amount}",
            provider="shop",
            origin="https://shop.example",
            resource="court-7",
            total=Money("INR", effect_amount),
            terms_digest="sha256:checkout-v1",
        )

    def test_payment_broker_enforces_caps_idempotency_and_one_compact_stepup(self) -> None:
        instrument_id = self.payments.add_instrument(
            subject_id="user-1",
            provider="shop",
            origin="https://shop.example",
            token="network-token-must-stay-secret",
            label="Visa ending 4242",
            network="visa",
            last4="4242",
        )
        self.payments.register_mandate(self._payment_mandate(instrument_id))
        prepared = self.payments.prepare(
            effect_id="eff-pay-1",
            effect_type="capture_payment",
            subject_id="user-1",
            quote=self._quote(6_000),
            mandate_id="mandate-1",
            billing_requirements=(ClaimRequirement("address.billing", "payment", "billing_address"),),
            possible_gates=(PrincipalGate.THREE_DS, PrincipalGate.BANK_APP),
        )
        repeated = self.payments.prepare(
            effect_id="eff-pay-1",
            effect_type="capture_payment",
            subject_id="user-1",
            quote=self._quote(6_000),
            mandate_id="mandate-1",
            possible_gates=(PrincipalGate.THREE_DS, PrincipalGate.BANK_APP),
        )
        self.assertEqual(BrokerStatus.READY, prepared.status)
        self.assertEqual(prepared.authorization_id, repeated.authorization_id)
        self.assertNotIn("network-token-must-stay-secret", str(prepared))
        self.assertNotIn(b"network-token-must-stay-secret", (self.directory / "payments.db").read_bytes())

        aggregate_block = self.payments.prepare(
            effect_id="eff-pay-2",
            effect_type="capture_payment",
            subject_id="user-1",
            quote=self._quote(5_000),
            mandate_id="mandate-1",
        )
        self.assertEqual(BrokerStatus.NEEDS_SETUP, aggregate_block.status)
        self.assertIn("payment.aggregate_limit", {issue.code for issue in aggregate_block.issues})

        intervention = self.payments.encounter_challenge(
            prepared.authorization_id or "",
            gates=(PrincipalGate.THREE_DS, PrincipalGate.BANK_APP),
            continuation_ref="issuer-continuation-secret",
        )
        self.assertEqual("Finish payment verification", intervention.title)
        self.assertNotIn("issuer-continuation-secret", str(intervention))
        self.assertNotIn(b"issuer-continuation-secret", (self.directory / "payments.db").read_bytes())
        self.payments.complete_intervention(
            intervention.intervention_id,
            {"3ds": "proof-payload", "bank_app": True},
        )
        self.assertNotIn(b"proof-payload", (self.directory / "payments.db").read_bytes())
        self.assertNotIn(
            digest({"3ds": "proof-payload", "bank_app": True}).encode(),
            (self.directory / "payments.db").read_bytes(),
        )

    def test_readiness_planner_asks_once_during_intent_setup(self) -> None:
        missing_account = replace(
            self.accounts.prepare(self._account_request(terms="sha256:new-terms"), self._account_mandate()),
            issues=(
                self.accounts.prepare(self._account_request(terms="sha256:new-terms"), self._account_mandate()).issues[0],
            ),
        )
        readiness = IntentReadinessPlanner.combine(missing_account, None)
        self.assertEqual(BrokerStatus.NEEDS_SETUP, readiness.status)
        self.assertEqual(1, len(readiness.questions))
        self.assertEqual(
            (PrincipalGate.EMAIL_OTP, PrincipalGate.CAPTCHA),
            readiness.predicted_live_gates,
        )


if __name__ == "__main__":
    unittest.main()

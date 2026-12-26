# Real Google mailbox and attended Booking completion

The live capability can now complete one real, no-prepayment/pay-at-property reservation after separate checkout-navigation, real-profile-disclosure, and final-liability confirmations. Payment resolution remains structurally disabled. An uncertain final outcome is never retried.

The deployed project currently has a Ready `window-email-broker`, enabled Gmail OAuth secret versions, and an enabled watch-renewal scheduler. Recheck those facts if the cloud project changes.

## 1. Choose the Google Cloud project and identities

Set these in a new shell:

```bash
export GOOGLE_CLOUD_PROJECT="YOUR_PROJECT_ID"
export GOOGLE_CLOUD_REGION="asia-south1"
export WINDOW_FIRESTORE_LOCATION="asia-south1"
export WINDOW_AGENT_MAILBOX="agent-mailbox@gmail.com"
export WINDOW_PRINCIPAL_EMAIL="your-real-delivery-address@example.com"
gcloud auth login
gcloud config set project "$GOOGLE_CLOUD_PROJECT"
```

The project must have billing enabled. `WINDOW_AGENT_MAILBOX` is the dedicated Gmail inbox that receives Booking messages and mints `+run...` aliases. `WINDOW_PRINCIPAL_EMAIL` is where accepted confirmations are relayed. Without either address, the runtime deliberately falls back to a non-deliverable placeholder and no real mail is fetched, sent, or relayed.

## 2. Create the Gmail OAuth client and refresh token

In Google Cloud Console, open **Google Auth Platform** for the chosen project:

1. Configure Branding and Audience. If the app is in testing, add the agent Gmail account as a test user.
2. Add the scopes `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send`.
3. Create an OAuth client of type **Desktop app** and retain its client ID and client secret.
4. In Google OAuth 2.0 Playground, enable **Use your own OAuth credentials**, enter that client, authorize the two scopes while signed into the agent mailbox, exchange the code, and retain the refresh token.

The read scope is needed for watch/history/message retrieval; the send scope is needed for the relay. If consent or the refresh token is missing, Cloud Run starts with the fake transport or fails closed and the Gmail watch is not operational.

## 3. Put only the OAuth values in Secret Manager

Create each secret once:

```bash
for secret_name in window-gmail-client-id window-gmail-client-secret window-gmail-refresh-token; do
  gcloud secrets describe "$secret_name" >/dev/null 2>&1 || \
    gcloud secrets create "$secret_name" --replication-policy=automatic
done
```

Add the corresponding value without putting it in shell history. Repeat this block for each secret name:

```bash
read -r -s WINDOW_SECRET_VALUE
printf %s "$WINDOW_SECRET_VALUE" | \
  gcloud secrets versions add SECRET_NAME --data-file=-
unset WINDOW_SECRET_VALUE
```

Replace `SECRET_NAME` with the exact Secret Manager name. If any secret has no enabled version, deployment stops before Cloud Run is changed.

## 4. Deploy the Google Cloud email path

From the repository root:

```bash
./scripts/deploy_email_broker.sh
```

The script enables the Google APIs, creates the Artifact Registry repository, Firestore Native database, least-purpose runtime/push service accounts, Gmail Pub/Sub topic, private Cloud Run service, authenticated push subscription, and daily Gmail-watch renewal job. It then registers the Gmail watch at service startup. Cloud Run is capped at one instance because the Gmail history cursor is local to the active instance; alias bindings and accepted evidence are durable in Firestore.

If this step fails, inspect the first failing command rather than rerunning blindly. Typical blockers are absent billing, an unsupported Firestore location, missing permission to create service accounts/IAM bindings, missing secret versions, or OAuth consent that does not include both Gmail scopes.

## 5. Verify the deployed path before using Booking

Run the scheduled watch renewal once and inspect both jobs:

```bash
gcloud scheduler jobs run window-gmail-watch-renewal \
  --location "$GOOGLE_CLOUD_REGION"
gcloud scheduler jobs describe window-gmail-watch-renewal \
  --location "$GOOGLE_CLOUD_REGION"
gcloud run services logs read window-email-broker \
  --region "$GOOGLE_CLOUD_REGION" --limit 50
```

The logs should show a healthy service and no OAuth/watch error. Do not send a synthetic Pub/Sub message to production unless it contains an alias binding that was intentionally created for a test run; unmatched mail correctly produces no run evidence or relay.

## 6. Re-run the local emulator proof if cloud behavior is in doubt

Start official Google Pub/Sub and Firestore emulators, then run:

```bash
PUBSUB_EMULATOR_HOST=127.0.0.1:8085 \
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 \
WINDOW_EMULATOR_PUSH_BIND=0.0.0.0 \
WINDOW_EMULATOR_PUSH_HOST=host.docker.internal \
PYTHONPATH=src python3 -m unittest tests.test_google_emulator_e2e -v
```

Without both emulator variables, the test is intentionally skipped. This proof uses a fake mailbox, so it cannot validate the real OAuth token.

## 7. Start the real-profile local disclosure broker

Keep the shell open while booking:

```bash
export GOOGLE_CLOUD_PROJECT="YOUR_GCP_PROJECT_ID"
./scripts/start_live_booking_broker.sh
```

Load `extension/` as an unpacked extension. In the extension service-worker console, set the same ephemeral token in session storage:

```javascript
await chrome.storage.session.set({
  windowBrokerUrl: "http://127.0.0.1:8765",
  windowBrokerToken: "PASTE_THE_EPHEMERAL_TOKEN"
});
```

The launcher reads the configured agent mailbox from the deployed Cloud Run service, obtains a short-lived local Google access token, stores alias bindings in the same Firestore project used by the email service, and enables attended real-profile release. Raw guest values remain in memory plus extension session storage; receipts and Firestore contain only scoped metadata and digests.

## 8. Complete the attended intent flow

Enter the exact hotel intent in Window and select the live path. The flow pauses at three separately reviewed boundaries:

1. entering guest checkout, which may create a temporary inventory hold;
2. releasing the exact real guest claims and run-bound agent email alias;
3. submitting the final reservation once, after revalidating the exact property, room, dates, all-in INR amount, cancellation exposure, and pay-at-property timing.

The final button is pressed only after step 3. Booking success requires a recognized provider confirmation reference. If proof is missing after dispatch, the receipt says `Do not retry`; inspect the provider page or relayed agent-mailbox confirmation.

## 9. Payment remains a separate disabled gate

`hotel.reservation.submit.v1` is enabled only for the attended, one-use final confirmation described above. `payment.resolve` remains disabled, payment data is never entered, and the capability rejects any rate that does not prove no prepayment/pay at property.

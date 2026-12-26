#!/usr/bin/env bash
set -euo pipefail

: "${GOOGLE_CLOUD_PROJECT:?Set GOOGLE_CLOUD_PROJECT (for example, YOUR_GCP_PROJECT_ID)}"

GOOGLE_CLOUD_REGION="${GOOGLE_CLOUD_REGION:-asia-south1}"
WINDOW_EMAIL_SERVICE_NAME="${WINDOW_EMAIL_SERVICE_NAME:-window-email-broker}"
WINDOW_LOCAL_BROKER_PORT="${WINDOW_LOCAL_BROKER_PORT:-8765}"
WINDOW_LOCAL_BROKER_STATE_DIR="${WINDOW_LOCAL_BROKER_STATE_DIR:-/tmp/window-live-guest-broker}"

if [[ -z "${WINDOW_AGENT_MAILBOX:-}" ]]; then
  WINDOW_AGENT_MAILBOX="$(
    gcloud run services describe "${WINDOW_EMAIL_SERVICE_NAME}" \
      --project "${GOOGLE_CLOUD_PROJECT}" \
      --region "${GOOGLE_CLOUD_REGION}" \
      --format=json | node -e '
        let input = "";
        process.stdin.on("data", (chunk) => input += chunk).on("end", () => {
          const env = JSON.parse(input).spec?.template?.spec?.containers?.[0]?.env || [];
          process.stdout.write(env.find((item) => item.name === "WINDOW_AGENT_MAILBOX")?.value || "");
        });
      '
  )"
fi

if [[ -z "${WINDOW_AGENT_MAILBOX}" ]]; then
  printf 'The deployed email broker has no WINDOW_AGENT_MAILBOX value.\n' >&2
  exit 1
fi

WINDOW_GOOGLE_ACCESS_TOKEN="$(gcloud auth print-access-token)"
WINDOW_LOCAL_BROKER_TOKEN="${WINDOW_LOCAL_BROKER_TOKEN:-$(openssl rand -hex 32)}"

export GOOGLE_CLOUD_REGION
export WINDOW_AGENT_MAILBOX
export WINDOW_ENABLE_FIRESTORE=1
export WINDOW_GOOGLE_ACCESS_TOKEN
export WINDOW_ALLOW_REAL_PROFILE=1
export WINDOW_LOCAL_BROKER_PORT
export WINDOW_LOCAL_BROKER_STATE_DIR
export WINDOW_LOCAL_BROKER_TOKEN
export PYTHONPATH="src${PYTHONPATH:+:${PYTHONPATH}}"

printf 'Real Booking guest broker is starting on http://127.0.0.1:%s\n' "${WINDOW_LOCAL_BROKER_PORT}"
printf 'In the extension service-worker console, bind this process with:\n'
printf 'await chrome.storage.session.set({windowBrokerUrl:"http://127.0.0.1:%s",windowBrokerToken:"%s"});\n' \
  "${WINDOW_LOCAL_BROKER_PORT}" "${WINDOW_LOCAL_BROKER_TOKEN}"
printf 'The token is ephemeral. Keep this terminal open for the attended booking.\n'

exec python3 -m tbd_agent.guest_broker_service

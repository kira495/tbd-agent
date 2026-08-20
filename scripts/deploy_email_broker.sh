#!/usr/bin/env bash
set -euo pipefail

: "${GOOGLE_CLOUD_PROJECT:?Set GOOGLE_CLOUD_PROJECT}"
: "${GOOGLE_CLOUD_REGION:?Set GOOGLE_CLOUD_REGION}"
: "${WINDOW_AGENT_MAILBOX:?Set WINDOW_AGENT_MAILBOX}"
: "${WINDOW_PRINCIPAL_EMAIL:?Set WINDOW_PRINCIPAL_EMAIL}"

SERVICE_NAME="${WINDOW_EMAIL_SERVICE_NAME:-window-email-broker}"
TOPIC_NAME="${WINDOW_GMAIL_TOPIC:-window-gmail}"
SUBSCRIPTION_NAME="${WINDOW_GMAIL_SUBSCRIPTION:-window-gmail-push}"
WATCH_JOB_NAME="${WINDOW_GMAIL_WATCH_JOB:-window-gmail-watch-renewal}"
RUNTIME_ACCOUNT_NAME="${WINDOW_EMAIL_RUNTIME_ACCOUNT:-window-email-broker}"
PUSH_ACCOUNT_NAME="${WINDOW_EMAIL_PUSH_ACCOUNT:-window-email-push}"
RUNTIME_SERVICE_ACCOUNT="${RUNTIME_ACCOUNT_NAME}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com"
PUSH_SERVICE_ACCOUNT="${PUSH_ACCOUNT_NAME}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com"
FIRESTORE_LOCATION="${WINDOW_FIRESTORE_LOCATION:-${GOOGLE_CLOUD_REGION}}"
IMAGE="${GOOGLE_CLOUD_REGION}-docker.pkg.dev/${GOOGLE_CLOUD_PROJECT}/window/${SERVICE_NAME}:latest"

gcloud services enable \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  firestore.googleapis.com \
  gmail.googleapis.com \
  iamcredentials.googleapis.com \
  pubsub.googleapis.com \
  run.googleapis.com \
  cloudscheduler.googleapis.com \
  secretmanager.googleapis.com \
  --project "${GOOGLE_CLOUD_PROJECT}"

if ! gcloud artifacts repositories describe window \
  --project "${GOOGLE_CLOUD_PROJECT}" \
  --location "${GOOGLE_CLOUD_REGION}" >/dev/null 2>&1; then
  gcloud artifacts repositories create window \
    --project "${GOOGLE_CLOUD_PROJECT}" \
    --location "${GOOGLE_CLOUD_REGION}" \
    --repository-format docker \
    --description "Window service images"
fi

if ! gcloud firestore databases describe --database '(default)' \
  --project "${GOOGLE_CLOUD_PROJECT}" >/dev/null 2>&1; then
  gcloud firestore databases create \
    --project "${GOOGLE_CLOUD_PROJECT}" \
    --database '(default)' \
    --location "${FIRESTORE_LOCATION}" \
    --type firestore-native
fi

for account_name in "${RUNTIME_ACCOUNT_NAME}" "${PUSH_ACCOUNT_NAME}"; do
  if ! gcloud iam service-accounts describe \
    "${account_name}@${GOOGLE_CLOUD_PROJECT}.iam.gserviceaccount.com" \
    --project "${GOOGLE_CLOUD_PROJECT}" >/dev/null 2>&1; then
    gcloud iam service-accounts create "${account_name}" \
      --project "${GOOGLE_CLOUD_PROJECT}" \
      --display-name "Window ${account_name}"
  fi
done

gcloud projects add-iam-policy-binding "${GOOGLE_CLOUD_PROJECT}" \
  --member "serviceAccount:${RUNTIME_SERVICE_ACCOUNT}" \
  --role roles/datastore.user >/dev/null
gcloud projects add-iam-policy-binding "${GOOGLE_CLOUD_PROJECT}" \
  --member "serviceAccount:${RUNTIME_SERVICE_ACCOUNT}" \
  --role roles/secretmanager.secretAccessor >/dev/null

for secret_name in window-gmail-client-id window-gmail-client-secret window-gmail-refresh-token; do
  if ! gcloud secrets describe "${secret_name}" \
    --project "${GOOGLE_CLOUD_PROJECT}" >/dev/null 2>&1; then
    printf 'Missing Secret Manager secret: %s\n' "${secret_name}" >&2
    printf 'Create it and add a version before rerunning this script.\n' >&2
    exit 1
  fi
done

if ! gcloud pubsub topics describe "${TOPIC_NAME}" \
  --project "${GOOGLE_CLOUD_PROJECT}" >/dev/null 2>&1; then
  gcloud pubsub topics create "${TOPIC_NAME}" --project "${GOOGLE_CLOUD_PROJECT}"
fi
gcloud pubsub topics add-iam-policy-binding "${TOPIC_NAME}" \
  --project "${GOOGLE_CLOUD_PROJECT}" \
  --member "serviceAccount:gmail-api-push@system.gserviceaccount.com" \
  --role roles/pubsub.publisher >/dev/null

gcloud builds submit . \
  --project "${GOOGLE_CLOUD_PROJECT}" \
  --config deploy/email-broker/cloudbuild.yaml \
  --substitutions "_IMAGE=${IMAGE}"
gcloud run deploy "${SERVICE_NAME}" \
  --project "${GOOGLE_CLOUD_PROJECT}" \
  --region "${GOOGLE_CLOUD_REGION}" \
  --image "${IMAGE}" \
  --service-account "${RUNTIME_SERVICE_ACCOUNT}" \
  --no-allow-unauthenticated \
  --min-instances 0 \
  --max-instances 1 \
  --set-env-vars "GOOGLE_CLOUD_PROJECT=${GOOGLE_CLOUD_PROJECT},WINDOW_AGENT_MAILBOX=${WINDOW_AGENT_MAILBOX},WINDOW_PRINCIPAL_EMAIL=${WINDOW_PRINCIPAL_EMAIL},WINDOW_ENABLE_FIRESTORE=1,WINDOW_GMAIL_TOPIC_RESOURCE=projects/${GOOGLE_CLOUD_PROJECT}/topics/${TOPIC_NAME}" \
  --set-secrets "WINDOW_GMAIL_CLIENT_ID=window-gmail-client-id:latest,WINDOW_GMAIL_CLIENT_SECRET=window-gmail-client-secret:latest,WINDOW_GMAIL_REFRESH_TOKEN=window-gmail-refresh-token:latest"

SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --project "${GOOGLE_CLOUD_PROJECT}" --region "${GOOGLE_CLOUD_REGION}" --format 'value(status.url)')"
gcloud run services add-iam-policy-binding "${SERVICE_NAME}" \
  --project "${GOOGLE_CLOUD_PROJECT}" \
  --region "${GOOGLE_CLOUD_REGION}" \
  --member "serviceAccount:${PUSH_SERVICE_ACCOUNT}" \
  --role roles/run.invoker >/dev/null

PROJECT_NUMBER="$(gcloud projects describe "${GOOGLE_CLOUD_PROJECT}" --format 'value(projectNumber)')"
gcloud projects add-iam-policy-binding "${GOOGLE_CLOUD_PROJECT}" \
  --member "serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com" \
  --role roles/iam.serviceAccountTokenCreator >/dev/null

if gcloud pubsub subscriptions describe "${SUBSCRIPTION_NAME}" \
  --project "${GOOGLE_CLOUD_PROJECT}" >/dev/null 2>&1; then
  gcloud pubsub subscriptions update "${SUBSCRIPTION_NAME}" \
    --project "${GOOGLE_CLOUD_PROJECT}" \
    --push-endpoint "${SERVICE_URL}/pubsub/push" \
    --push-auth-service-account "${PUSH_SERVICE_ACCOUNT}"
else
  gcloud pubsub subscriptions create "${SUBSCRIPTION_NAME}" \
    --project "${GOOGLE_CLOUD_PROJECT}" \
    --topic "${TOPIC_NAME}" \
    --push-endpoint "${SERVICE_URL}/pubsub/push" \
    --push-auth-service-account "${PUSH_SERVICE_ACCOUNT}"
fi

if gcloud scheduler jobs describe "${WATCH_JOB_NAME}" \
  --project "${GOOGLE_CLOUD_PROJECT}" \
  --location "${GOOGLE_CLOUD_REGION}" >/dev/null 2>&1; then
  gcloud scheduler jobs update http "${WATCH_JOB_NAME}" \
    --project "${GOOGLE_CLOUD_PROJECT}" \
    --location "${GOOGLE_CLOUD_REGION}" \
    --schedule "15 3 * * *" \
    --uri "${SERVICE_URL}/watch/renew" \
    --http-method POST \
    --oidc-service-account-email "${PUSH_SERVICE_ACCOUNT}" \
    --oidc-token-audience "${SERVICE_URL}"
else
  gcloud scheduler jobs create http "${WATCH_JOB_NAME}" \
    --project "${GOOGLE_CLOUD_PROJECT}" \
    --location "${GOOGLE_CLOUD_REGION}" \
    --schedule "15 3 * * *" \
    --uri "${SERVICE_URL}/watch/renew" \
    --http-method POST \
    --oidc-service-account-email "${PUSH_SERVICE_ACCOUNT}" \
    --oidc-token-audience "${SERVICE_URL}"
fi

printf 'Deployed %s at %s\n' "${SERVICE_NAME}" "${SERVICE_URL}"

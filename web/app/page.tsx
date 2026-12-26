"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  candidateDisplay,
  capabilityFor,
  compileInterpretedIntent,
  compileStandingIntent,
  listCapabilityOptions,
  promotionAllowsLive,
  runAutonomously,
  type AutonomousRun,
  type CapabilityChoice,
  type Candidate,
  type FaultScenario,
  type MindIntentInterpretation,
  type RunEvent,
  type RunReceipt,
  type SupportedCurrency,
} from "../lib/window-engine";

const EXAMPLE =
  "Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹18,000 per night. Free cancellation, no prepayment, pay at the property, breakfast included, guest rating above 8.5. Choose the best match and complete it.";

const LIVE_EXAMPLE =
  "Book me a 4-star hotel in Tokyo near Shinjuku for 2 adults and 1 room, October 12 to 15, 2026, under ₹60,000 per night. Free cancellation, no prepayment, pay at the property, breakfast included, guest rating above 8.5. Choose the best match and complete it.";

const APPOINTMENT_EXAMPLE =
  "Schedule me a product consultation on calendly.com for 30 minutes on October 20, 2026 at 3 PM India time. It must be free. Choose the exact match and complete it.";

const CAPABILITIES = listCapabilityOptions();

const FAULTS: Array<{ value: FaultScenario; label: string }> = [
  { value: "none", label: "Normal provider" },
  { value: "price_drift", label: "Price changes at commit" },
  { value: "duplicate_event", label: "Duplicate observation" },
  { value: "commit_timeout", label: "Commit response times out" },
  { value: "schema_drift", label: "Provider schema changes" },
  { value: "revoked", label: "Intent revoked before action" },
];

type RunState = "draft" | "running" | "complete" | "stopped";
type ExecutionMode = "rehearsal" | "live_extension" | "live_hosted";

interface SpeechRecognitionResultEvent {
  results: ArrayLike<{ 0: { transcript: string } }>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionResultEvent) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

interface ExtensionPayload {
  runId?: string;
  version?: string;
  event?: RunEvent;
  candidates?: Candidate[];
  selected?: Candidate;
  receipt?: RunReceipt;
  message?: string;
  profileReady?: boolean;
  profileReason?: string | null;
  profileHandle?: string | null;
  profileExpiresAt?: string | null;
  confirmation?: CheckoutConfirmation | ReservationConfirmation;
  cancellationPolicy?: string;
  activeRun?: AutonomousRun;
  activeRunState?: RunState;
}

interface ExtensionWindowMessage {
  source?: string;
  type?: string;
  payload?: ExtensionPayload;
}

type HostedState = "queued" | "searching" | "prepared" | "checkout_authorized" | "checkout_navigating" | "checkout_ready" | "disclosure_authorized" | "arming" | "disclosing" | "armed" | "reservation_authorized" | "reservation_submitting" | "succeeded" | "blocked" | "unknown" | "stopped" | "expired";

interface GuestProfile {
  givenName: string;
  familyName: string;
  phone: string;
  countryCode: string;
}

interface CheckoutConfirmation {
  action: "booking.com/guest_checkout.enter.v1";
  boundary: "checkout_navigation_only";
  digest: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  usedAt: string | null;
  profileHandle: string;
  summary: {
    propertyName: string;
    roomName: string;
    currency: SupportedCurrency;
    totalPrice: number;
    checkIn: string;
    checkOut: string;
    adults: number;
    rooms: number;
    cancellationPolicy: string;
  };
}

interface ReservationConfirmation {
  action: "hotel.reservation.submit.v1";
  boundary: "single_final_submit";
  digest: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  usedAt: string | null;
  profileHandle: string;
  summary: {
    logicalEffectId: string;
    propertyName: string;
    roomName: string;
    checkIn: string;
    checkOut: string;
    currency: SupportedCurrency;
    totalPrice: number;
    cancellationCutoff: string;
    cancellationLiability: number;
    paymentTiming: string;
  };
}

interface DisclosureConfirmation {
  action: "guest_profile.disclose.v1";
  boundary: "guest_fields_only";
  digest: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  usedAt: string | null;
  profileHandle: string;
}

interface HostedBookingDocument {
  id: string;
  state: HostedState;
  run: AutonomousRun;
  checkoutChallenge: CheckoutConfirmation | null;
  disclosureChallenge: DisclosureConfirmation | null;
  reservationChallenge: ReservationConfirmation | null;
  cancellationPolicy: string;
  expiresAt: string | null;
  providerMode: "hosted_browser_beta";
}

interface CompiledMind {
  input: string;
  capabilityChoice: CapabilityChoice;
  interpretation: MindIntentInterpretation;
}

type CompilerStatus = "thinking" | "ready" | "fallback";

function formatMoney(value: number, currency: SupportedCurrency = "INR") {
  return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatDate(value: string) {
  if (!value) return "Date required";
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" }).format(
    new Date(`${value}T00:00:00`),
  );
}

function iconForTone(tone: string) {
  if (tone === "blocked") return "×";
  if (tone === "unknown") return "?";
  if (tone === "working") return "·";
  return "✓";
}

function hostedStateLabel(state: HostedState) {
  return ({
    queued: "Waiting for worker", searching: "Checking provider access", prepared: "Needs checkout approval",
    checkout_authorized: "Checkout approved", checkout_navigating: "Opening checkout",
    checkout_ready: "Needs guest approval", disclosure_authorized: "Guest disclosure approved",
    arming: "Preparing guest disclosure", disclosing: "Disclosing approved guest fields", armed: "Needs final approval",
    reservation_authorized: "Reservation approved", reservation_submitting: "Submitting once",
    succeeded: "Booked", blocked: "Stopped safely", unknown: "Needs reconciliation",
    stopped: "Stopped", expired: "Expired",
  } satisfies Record<HostedState, string>)[state];
}

function hostedProgramStateLabel(program: HostedBookingDocument) {
  if (program.state === "blocked" && /provider-access|property-results page|redirected the hosted browser/i.test(program.run.receipt.explanation)) {
    return "Provider access unavailable";
  }
  return hostedStateLabel(program.state);
}

function emptyLiveRun(id: string, contract: AutonomousRun["contract"]): AutonomousRun {
  return {
    id,
    contract,
    mode: "live",
    fault: "none",
    candidates: [],
    events: [],
    receipt: {
      runId: id,
      intentId: contract.id,
      status: "blocked",
      provider: contract.provider,
      mode: "live",
      selected: null,
      chargedAmount: 0,
      providerReference: null,
      grantDigest: null,
      proof: [],
      explanation: "The extension live run is in progress.",
    },
  };
}

export default function Home() {
  const [intent, setIntent] = useState(EXAMPLE);
  const [capabilityChoice, setCapabilityChoice] = useState<CapabilityChoice>("auto");
  const [listening, setListening] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState<boolean | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [fault, setFault] = useState<FaultScenario>("none");
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("rehearsal");
  const [extensionVersion, setExtensionVersion] = useState<string | null>(null);
  const [extensionProfileReady, setExtensionProfileReady] = useState(false);
  const [extensionProfileExpiresAt, setExtensionProfileExpiresAt] = useState<string | null>(null);
  const [hostedReady, setHostedReady] = useState<boolean | null>(null);
  const [hostedError, setHostedError] = useState<string | null>(null);
  const [profile, setProfile] = useState<GuestProfile>({ givenName: "", familyName: "", phone: "", countryCode: "IN" });
  const [checkoutChallenge, setCheckoutChallenge] = useState<CheckoutConfirmation | null>(null);
  const [checkoutConsent, setCheckoutConsent] = useState(false);
  const [disclosureChallenge, setDisclosureChallenge] = useState<DisclosureConfirmation | null>(null);
  const [disclosureConsent, setDisclosureConsent] = useState(false);
  const [reservationChallenge, setReservationChallenge] = useState<ReservationConfirmation | null>(null);
  const [reservationPolicy, setReservationPolicy] = useState("");
  const [reservationConsent, setReservationConsent] = useState(false);
  const [runState, setRunState] = useState<RunState>("draft");
  const [run, setRun] = useState<AutonomousRun | null>(null);
  const [hostedState, setHostedState] = useState<HostedState | null>(null);
  const [programs, setPrograms] = useState<HostedBookingDocument[]>([]);
  const [compiledMind, setCompiledMind] = useState<CompiledMind | null>(null);
  const [compilerStatus, setCompilerStatus] = useState<CompilerStatus>("thinking");
  const [visibleEvents, setVisibleEvents] = useState(0);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hostedPollGenerationRef = useRef(0);
  const extensionRunIdsRef = useRef(new Set<string>());
  const persistedRunVersionsRef = useRef(new Set<string>());
  const persistingRunVersionsRef = useRef(new Set<string>());
  const selectedRunIdRef = useRef<string | null>(null);
  const fallbackContract = useMemo(() => compileStandingIntent(intent, capabilityChoice), [intent, capabilityChoice]);
  const contract = useMemo(() => (
    compiledMind?.input === intent && compiledMind.capabilityChoice === capabilityChoice
      ? compileInterpretedIntent(intent, compiledMind.interpretation, capabilityChoice)
      : fallbackContract
  ), [capabilityChoice, compiledMind, fallbackContract, intent]);
  const capability = capabilityFor(contract);
  const livePromoted = promotionAllowsLive(capability?.promotionLevel ?? "unsupported");

  useEffect(() => {
    if (!intent.trim()) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch("/api/live", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "compile", intent }),
        signal: controller.signal,
      }).then(async (response) => {
        const body = await response.json() as { interpretation?: MindIntentInterpretation; error?: string };
        if (!response.ok || !body.interpretation) throw new Error(body.error ?? "Intent interpretation failed.");
        setCompiledMind({ input: intent, capabilityChoice, interpretation: body.interpretation });
        setCompilerStatus("ready");
      }).catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setCompilerStatus("fallback");
      });
    }, 450);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [capabilityChoice, intent]);

  useEffect(() => {
    const speechWindow = window as unknown as {
      SpeechRecognition?: SpeechRecognitionConstructor;
      webkitSpeechRecognition?: SpeechRecognitionConstructor;
    };
    const SpeechRecognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      const unavailableTimer = window.setTimeout(() => setVoiceAvailable(false), 0);
      return () => window.clearTimeout(unavailableTimer);
    }

    const availableTimer = window.setTimeout(() => setVoiceAvailable(true), 0);
    const recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = "en-IN";
    recognition.onresult = (event: SpeechRecognitionResultEvent) => {
      const transcript = Array.from(event.results)
        .map((result) => result[0].transcript)
        .join(" ");
      setVoiceError(null);
      editIntent(transcript);
    };
    recognition.onend = () => setListening(false);
    recognition.onerror = () => {
      setListening(false);
      setVoiceError("Microphone access or speech recognition was unavailable. Check browser permission, or type the intent below.");
    };
    recognitionRef.current = recognition;
    return () => {
      window.clearTimeout(availableTimer);
      recognition.stop();
    };
  }, []);

  useEffect(() => {
    function receiveExtensionMessage(event: MessageEvent<ExtensionWindowMessage>) {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const message = event.data;
      if (message?.source !== "window-extension" || !message.type) return;
      const payload = message.payload ?? {};

      if (message.type === "WINDOW_EXTENSION_READY") {
        setExtensionVersion(payload.version ?? "connected");
        setExtensionProfileReady(Boolean(payload.profileReady));
        setExtensionProfileExpiresAt(payload.profileExpiresAt ?? null);
        if (payload.activeRun && payload.activeRunState) {
          extensionRunIdsRef.current.add(payload.activeRun.id);
          setRun((current) => current ?? payload.activeRun!);
          setRunState((current) => current === "draft" ? payload.activeRunState! : current);
          setVisibleEvents(Number.MAX_SAFE_INTEGER);
        }
        return;
      }

      if (message.type === "WINDOW_PROFILE_STATUS") {
        setExtensionProfileReady(Boolean(payload.profileReady));
        setExtensionProfileExpiresAt(payload.profileExpiresAt ?? null);
        return;
      }

      if (message.type === "WINDOW_CHECKOUT_CHALLENGE" && payload.confirmation) {
        setCheckoutChallenge(payload.confirmation as CheckoutConfirmation);
        setCheckoutConsent(false);
        return;
      }

      if (message.type === "WINDOW_RESERVATION_CHALLENGE" && payload.confirmation) {
        setReservationChallenge(payload.confirmation as ReservationConfirmation);
        setReservationPolicy(payload.cancellationPolicy ?? "");
        setReservationConsent(false);
        return;
      }

      if (message.type === "WINDOW_LIVE_EVENT" && payload.event && payload.runId) {
        extensionRunIdsRef.current.add(payload.runId);
        setRun((current) => {
          if (!current || current.id !== payload.runId) return current;
          const events = current.events.some((item) => item.id === payload.event?.id)
            ? current.events
            : [...current.events, payload.event];
          return { ...current, events, candidates: payload.candidates ?? current.candidates };
        });
        setVisibleEvents(Number.MAX_SAFE_INTEGER);
        return;
      }

      if (message.type === "WINDOW_LIVE_COMPLETE" && payload.receipt && payload.runId) {
        extensionRunIdsRef.current.add(payload.runId);
        setRun((current) => current && current.id === payload.runId ? {
          ...current,
          candidates: payload.candidates ?? current.candidates,
          receipt: payload.receipt!,
        } : current);
        setVisibleEvents(Number.MAX_SAFE_INTEGER);
        setRunState("complete");
        if (payload.receipt.liveBoundary === "guest_checkout_ready") {
          setCheckoutChallenge(null);
          setDisclosureConsent(false);
        }
        if (payload.receipt.liveBoundary === "armed") {
          setReservationChallenge(null);
          setReservationConsent(false);
        }
        return;
      }

      if ((message.type === "WINDOW_LIVE_ERROR" || message.type === "WINDOW_EXTENSION_ERROR") && payload.runId) {
        setRun((current) => {
          if (!current || current.id !== payload.runId) return current;
          const errorEvent: RunEvent = {
            id: `live-error-${Date.now()}`,
            stage: "stop",
            title: "Live bridge stopped",
            detail: payload.message ?? "The browser bridge could not continue.",
            tone: "blocked",
          };
          return {
            ...current,
            events: [...current.events, errorEvent],
            receipt: {
              ...current.receipt,
              status: "blocked",
              explanation: "The extension live bridge failed closed before any unverified effect.",
              proof: ["zero unverified provider effects"],
            },
          };
        });
        setVisibleEvents(Number.MAX_SAFE_INTEGER);
        setRunState("complete");
      }
    }

    window.addEventListener("message", receiveExtensionMessage);
    const ping = () => window.postMessage({ source: "window-product", type: "WINDOW_EXTENSION_PING" }, window.location.origin);
    ping();
    window.addEventListener("focus", ping);
    const retry = window.setTimeout(ping, 800);
    return () => {
      window.removeEventListener("message", receiveExtensionMessage);
      window.removeEventListener("focus", ping);
      window.clearTimeout(retry);
    };
  }, []);

  useEffect(() => {
    if (!hostedReady) return;
    let active = true;
    async function refreshPrograms() {
      try {
        const body = await hostedCommand<{ runs: HostedBookingDocument[] }>({ action: "list" });
        if (!active) return;
        setPrograms(body.runs);
        const selected = body.runs.find((program) => program.id === selectedRunIdRef.current);
        if (selected) applyHostedDocument(selected);
      } catch {
        // The selected run poll reports actionable connectivity errors.
      }
    }
    void refreshPrograms();
    const timer = window.setInterval(() => void refreshPrograms(), 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [hostedReady]);

  useEffect(() => {
    let active = true;
    void fetch("/api/live", { headers: { accept: "application/json" } })
      .then(async (response) => ({ response, body: await response.json() as { ready?: boolean; error?: string } }))
      .then(({ response, body }) => {
        if (!active) return;
        setHostedReady(response.ok && body.ready === true);
        setHostedError(response.ok ? null : body.error ?? "The hosted operator is unavailable.");
      })
      .catch(() => {
        if (!active) return;
        setHostedReady(false);
        setHostedError("The hosted operator is unavailable.");
      });
    return () => {
      active = false;
      hostedPollGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    if (!run || !["complete", "stopped"].includes(runState)) return;
    const projectionVersion = [
      run.id,
      run.receipt.status,
      run.receipt.effectStatus ?? "none",
      run.receipt.dispatchAttempts ?? 0,
      run.receipt.liveBoundary ?? "none",
      run.events.length,
      run.receipt.proof.join("|"),
    ].join(":");
    if (persistedRunVersionsRef.current.has(projectionVersion) || persistingRunVersionsRef.current.has(projectionVersion)) return;
    persistingRunVersionsRef.current.add(projectionVersion);
    void (async () => {
      for (const delayMs of [0, 400, 1200]) {
        if (delayMs) await new Promise((resolve) => window.setTimeout(resolve, delayMs));
        try {
          const response = await fetch("/api/runs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(run),
          });
          if (!response.ok) throw new Error("Run projection was not accepted.");
          persistedRunVersionsRef.current.add(projectionVersion);
          if (extensionRunIdsRef.current.has(run.id)) {
            window.postMessage({ source: "window-product", type: "WINDOW_LIVE_ACK", payload: { runId: run.id } }, window.location.origin);
          }
          return;
        } catch {
          // Retry this idempotent sanitized projection a bounded number of times.
        }
      }
    })().finally(() => persistingRunVersionsRef.current.delete(projectionVersion));
  }, [run, runState]);

  function toggleVoice() {
    const recognition = recognitionRef.current;
    if (!recognition) {
      setVoiceError("Voice input is not supported by this browser. Type the same intent below.");
      return;
    }
    if (listening) {
      recognition.stop();
      setListening(false);
    } else {
      try {
        setVoiceError(null);
        setListening(true);
        recognition.start();
      } catch {
        setListening(false);
        setVoiceError("The microphone could not start. Check browser permission, then try once more.");
      }
    }
  }

  function applyHostedDocument(document: HostedBookingDocument) {
    selectedRunIdRef.current = document.id;
    setRun(document.run);
    setHostedState(document.state);
    setPrograms((current) => [document, ...current.filter((program) => program.id !== document.id)].slice(0, 20));
    setVisibleEvents(Number.MAX_SAFE_INTEGER);
    setCheckoutChallenge((current) => {
      const next = document.state === "prepared" ? document.checkoutChallenge : null;
      if (current?.nonce !== next?.nonce) setCheckoutConsent(false);
      return next;
    });
    setDisclosureChallenge((current) => {
      const next = document.state === "checkout_ready" ? document.disclosureChallenge : null;
      if (current?.nonce !== next?.nonce) setDisclosureConsent(false);
      return next;
    });
    setReservationChallenge((current) => {
      const next = document.state === "armed" ? document.reservationChallenge : null;
      if (current?.nonce !== next?.nonce) setReservationConsent(false);
      return next;
    });
    setReservationPolicy(document.cancellationPolicy ?? "");
    if (document.state === "stopped") setRunState("stopped");
    else if (["prepared", "checkout_ready", "armed", "succeeded", "blocked", "unknown", "expired"].includes(document.state)) setRunState("complete");
    else setRunState("running");
  }

  async function hostedCommand<T = HostedBookingDocument>(payload: Record<string, unknown>) {
    const response = await fetch("/api/live", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(body.error ?? "The hosted operator rejected the command.");
    return body;
  }

  async function pollHosted(runId: string) {
    const generation = ++hostedPollGenerationRef.current;
    const waitingStates = new Set<HostedState>(["prepared", "checkout_ready", "armed", "succeeded", "blocked", "unknown", "stopped", "expired"]);
    for (let attempt = 0; attempt < 900 && hostedPollGenerationRef.current === generation; attempt += 1) {
      try {
        const document = await hostedCommand({ action: "get", runId });
        if (hostedPollGenerationRef.current !== generation) return;
        applyHostedDocument(document);
        if (waitingStates.has(document.state)) return;
        setHostedError(null);
      } catch (error) {
        if (attempt >= 2) setHostedError(error instanceof Error ? error.message : "The hosted session could not be refreshed.");
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1500));
    }
  }

  async function refreshChallenge() {
    if (!run) return;
    try {
      applyHostedDocument(await hostedCommand({ action: "get", runId: run.id }));
    } catch (error) {
      setHostedError(error instanceof Error ? error.message : "The hosted session could not be refreshed.");
    }
  }

  async function confirmHosted(kind: "checkout" | "disclosure" | "reservation", challenge: { digest: string; nonce: string }) {
    if (!run) return;
    setRunState("running");
    setHostedError(null);
    try {
      const document = await hostedCommand({
        action: kind,
        runId: run.id,
        confirmation: { accepted: true, digest: challenge.digest, nonce: challenge.nonce },
      });
      applyHostedDocument(document);
      await pollHosted(run.id);
    } catch (error) {
      setRunState("complete");
      setHostedError(error instanceof Error ? error.message : "The hosted confirmation was rejected.");
    }
  }

  function requestCheckoutChallenge() {
    if (run && extensionRunIdsRef.current.has(run.id)) {
      window.postMessage({ source: "window-product", type: "WINDOW_CHECKOUT_CHALLENGE_REQUEST", payload: { runId: run.id } }, window.location.origin);
      return;
    }
    void refreshChallenge();
  }

  function authorizeCheckoutNavigation() {
    if (!checkoutChallenge || !checkoutConsent) return;
    if (run && extensionRunIdsRef.current.has(run.id)) {
      setRunState("running");
      window.postMessage({
        source: "window-product",
        type: "WINDOW_CHECKOUT_AUTHORIZE",
        payload: {
          runId: run.id,
          confirmation: { accepted: true, digest: checkoutChallenge.digest, nonce: checkoutChallenge.nonce },
        },
      }, window.location.origin);
      return;
    }
    void confirmHosted("checkout", checkoutChallenge);
  }

  function authorizeRealDisclosure() {
    if (!disclosureConsent || !run) return;
    if (extensionRunIdsRef.current.has(run.id)) {
      setRunState("running");
      window.postMessage({
        source: "window-product",
        type: "WINDOW_REAL_DISCLOSURE_AUTHORIZE",
        payload: {
          runId: run.id,
          profileMode: "real",
          confirmation: "release_exact_real_claims_to_booking_guest_details",
        },
      }, window.location.origin);
      return;
    }
    if (!disclosureChallenge) return;
    void confirmHosted("disclosure", disclosureChallenge);
  }

  function requestReservationChallenge() {
    if (run && extensionRunIdsRef.current.has(run.id)) {
      window.postMessage({ source: "window-product", type: "WINDOW_RESERVATION_CHALLENGE_REQUEST", payload: { runId: run.id } }, window.location.origin);
      return;
    }
    void refreshChallenge();
  }

  function authorizeFinalReservation() {
    if (!reservationChallenge || !reservationConsent) return;
    if (run && extensionRunIdsRef.current.has(run.id)) {
      setRunState("running");
      window.postMessage({
        source: "window-product",
        type: "WINDOW_RESERVATION_AUTHORIZE",
        payload: {
          runId: run.id,
          confirmation: { accepted: true, digest: reservationChallenge.digest, nonce: reservationChallenge.nonce },
        },
      }, window.location.origin);
      return;
    }
    void confirmHosted("reservation", reservationChallenge);
  }

  function openSessionProfile() {
    window.postMessage({ source: "window-product", type: "WINDOW_PROFILE_OPEN" }, window.location.origin);
  }

  function progress(nextRun: AutonomousRun, index: number) {
    setVisibleEvents(index);
    if (index >= nextRun.events.length) {
      setRunState("complete");
      return;
    }
    timerRef.current = setTimeout(() => progress(nextRun, index + 1), 520);
  }

  async function activate() {
    if (!intent.trim() || !contract.ready) return;
    setCheckoutChallenge(null);
    setCheckoutConsent(false);
    setDisclosureChallenge(null);
    setDisclosureConsent(false);
    setReservationChallenge(null);
    setReservationConsent(false);
    if (executionMode === "live_extension") {
      if (!extensionVersion || !livePromoted || (contract.kind === "appointment" && !contract.eventUrl)) return;
      const runId = `live_${crypto.randomUUID()}`;
      const nextRun = emptyLiveRun(runId, contract);
      extensionRunIdsRef.current.add(runId);
      selectedRunIdRef.current = null;
      setHostedState(null);
      setRun(nextRun);
      setRunState("running");
      setVisibleEvents(Number.MAX_SAFE_INTEGER);
      window.postMessage({
        source: "window-product",
        type: "WINDOW_LIVE_START",
        payload: { runId, contract },
      }, window.location.origin);
      return;
    }
    if (executionMode === "live_hosted") {
      if (!hostedReady || !hostedProfileReady || contract.kind !== "hotel" || !livePromoted) return;
      setRunState("running");
      setVisibleEvents(Number.MAX_SAFE_INTEGER);
      setHostedError(null);
      try {
        const document = await hostedCommand({ action: "create", contract, profile });
        applyHostedDocument(document);
        await pollHosted(document.id);
      } catch (error) {
        setRunState("draft");
        setHostedError(error instanceof Error ? error.message : "The hosted booking session could not start.");
      }
      return;
    }

    const nextRun = runAutonomously(contract, "rehearsal", fault);
    selectedRunIdRef.current = nextRun.id;
    setHostedState(null);
    setRun(nextRun);
    setRunState("running");
    setVisibleEvents(0);
    timerRef.current = setTimeout(() => progress(nextRun, 1), 280);
  }

  function emergencyStop() {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (run?.mode === "live") {
      if (extensionRunIdsRef.current.has(run.id)) {
        window.postMessage({ source: "window-product", type: "WINDOW_LIVE_STOP", payload: { runId: run.id } }, window.location.origin);
        setRunState("stopped");
        return;
      }
      hostedPollGenerationRef.current += 1;
      void hostedCommand({ action: "stop", runId: run.id })
        .then(applyHostedDocument)
        .catch((error) => {
          setHostedError(error instanceof Error ? error.message : "The hosted session could not be stopped safely.");
          void pollHosted(run.id);
        });
      return;
    }
    setRunState("stopped");
  }

  function openProgram(program: HostedBookingDocument) {
    hostedPollGenerationRef.current += 1;
    applyHostedDocument(program);
    if (!["prepared", "checkout_ready", "armed", "succeeded", "blocked", "unknown", "stopped", "expired"].includes(program.state)) {
      void pollHosted(program.id);
    }
  }

  function editIntent(value: string) {
    setIntent(value);
    setCompilerStatus(value.trim() ? "thinking" : "fallback");
    if (!value.trim()) setCompiledMind(null);
  }

  function changeMode(mode: ExecutionMode) {
    if (mode !== "rehearsal" && !livePromoted) return;
    setExecutionMode(mode);
  }

  function changeCapability(value: CapabilityChoice) {
    setCapabilityChoice(value);
    setCompilerStatus(intent.trim() ? "thinking" : "fallback");
  }

  function chooseExample(value: string, choice: CapabilityChoice) {
    setCapabilityChoice(choice);
    if (choice !== "booking.com/hotel.search_and_book.v1") setExecutionMode("rehearsal");
    editIntent(value);
  }

  const shownEvents = run?.events.slice(0, visibleEvents) ?? [];
  const prepared = run?.receipt.status === "prepared_live";
  const guestCheckoutReady = run?.receipt.liveBoundary === "guest_checkout_ready";
  const armed = run?.receipt.liveBoundary === "armed";
  const reservationConfirmed = run?.receipt.liveBoundary === "reservation_confirmed";
  const unknownOutcome = run?.receipt.status === "unknown_live";
  const outcomeEvidence = run?.receipt.outcomeEvidence;
  const outcomeFacts = outcomeEvidence?.facts ?? {};
  const evidenceFields = Array.isArray(outcomeFacts.fieldsPresent) ? outcomeFacts.fieldsPresent : null;
  const success = runState === "complete" && Boolean(run && ["simulated_success", "unknown_reconciled", "prepared_live", "succeeded_live"].includes(run.receipt.status));
  const hostedProfileReady = Boolean(profile.givenName.trim() && profile.familyName.trim() && /^\+[1-9]\d{7,14}$/.test(profile.phone) && /^[A-Za-z]{2}$/.test(profile.countryCode));
  const selectedRunUsesExtension = Boolean(run && extensionRunIdsRef.current.has(run.id));
  const liveProfileReady = selectedRunUsesExtension ? extensionProfileReady : hostedProfileReady;
  const isLive = executionMode !== "rehearsal";
  const activationDisabled = !contract.ready
    || (executionMode === "live_extension" && (!extensionVersion || !livePromoted || (contract.kind === "appointment" && !contract.eventUrl)))
    || (executionMode === "live_hosted" && (compilerStatus !== "ready" || !hostedReady || !hostedProfileReady || !livePromoted || contract.kind !== "hotel"));
  const selectedDisplay = run?.receipt.selected ? candidateDisplay(run.receipt.selected) : null;
  const draftMatchesRun = run?.contract.digest === contract.digest;
  const selectedRunIsWorking = runState === "running" && Boolean(run);

  return (
    <main className="shell">
      <nav className="topbar">
        <div className="brand"><span className="brand-mark" />window</div>
        <div className="nav-center"><span className={`live-dot ${isLive ? "live" : ""}`} /> {capability?.label ?? `${contract.provider} · quarantined`} · {executionMode === "live_extension" ? "live extension" : executionMode === "live_hosted" ? "live hosted" : "rehearsal"}</div>
        <div className="mode-badge">{executionMode === "live_extension" ? "Visible provider tab" : executionMode === "live_hosted" ? "Hosted operator" : "No real charge"}</div>
      </nav>

      <section className="workspace">
        <div className="intent-pane">
          <div className="eyebrow">Autonomous website operator <span>01</span></div>
          <h1>Say the outcome.<br /><em>We handle the window.</em></h1>
          <p className="lede">
            Give the agent a result, hard limits, and authority. It observes the provider,
            chooses, acts once, verifies the effect, and leaves an auditable receipt.
          </p>

          <div className="voice-row">
            <button
              className={`voice-orb ${listening ? "is-listening" : ""}`}
              onClick={toggleVoice}
              disabled={voiceAvailable !== true}
              aria-label={listening ? "Stop listening" : "Speak your intent"}
              aria-describedby="voice-status"
              title={voiceAvailable === false ? "Voice input is unavailable in this browser" : "Speak your intent"}
            >
              <span className="mic-stem" />
              <span className="voice-ring one" />
              <span className="voice-ring two" />
            </button>
            <div id="voice-status" role="status">
              <strong>{listening ? "Listening…" : voiceError ? "Microphone needs attention" : voiceAvailable === false ? "Voice unavailable here" : voiceAvailable === null ? "Checking voice support…" : "Give Window the job"}</strong>
              <span>{listening ? "Speak naturally" : voiceError ?? (voiceAvailable === false ? "Use Chrome with speech recognition, or type the same intent below." : "Tap the mic or edit the intent below")}</span>
            </div>
          </div>

          <label className="intent-label" htmlFor="intent">Your standing intent</label>
          <div className="intent-editor">
            <textarea id="intent" value={intent} onChange={(event) => editIntent(event.target.value)} />
            <div className="editor-footer">
              <span>Voice or text</span>
              <span>{intent.length} characters</span>
            </div>
          </div>
          <div className={`mind-status ${compilerStatus}`} role="status">
            <span>{compilerStatus === "thinking" ? "·" : compilerStatus === "ready" ? "✓" : "!"}</span>
            <div>
              <strong>{compilerStatus === "thinking" ? "Mind layer is interpreting" : compilerStatus === "ready" ? "Gemini interpretation ready" : "Deterministic fallback active"}</strong>
              <p>{compilerStatus === "thinking" ? "Resolving dates, people, money, constraints, preferences, and authority…" : compilerStatus === "ready" ? "The model extracts meaning; deterministic code still validates every field and controls authority." : "The hosted interpreter is unavailable, so the local parser is being shown and live activation is fail-closed."}</p>
            </div>
          </div>
          <div className="example-row">
            <button onClick={() => chooseExample(EXAMPLE, "booking.com/hotel.search_and_book.v1")}>Hotel fail-closed sample</button>
            <button onClick={() => chooseExample(LIVE_EXAMPLE, "booking.com/hotel.search_and_book.v1")}>Hotel live-market sample</button>
            <button onClick={() => chooseExample(APPOINTMENT_EXAMPLE, "calendly.com/appointment.schedule.v1")}>Scheduling sample</button>
          </div>

          <div className="test-controls">
            <label htmlFor="capability">Provider capability</label>
            <select id="capability" value={capabilityChoice} onChange={(event) => changeCapability(event.target.value as CapabilityChoice)}>
              <option value="auto">Auto-detect from intent</option>
              {CAPABILITIES.map((item) => <option value={item.key} key={item.key}>{item.label} · {item.promotionLevel}</option>)}
            </select>
            <label htmlFor="execution-mode">Execution path</label>
            <select id="execution-mode" value={executionMode} onChange={(event) => changeMode(event.target.value as ExecutionMode)}>
              <option value="rehearsal">Deterministic rehearsal</option>
              <option value="live_extension" disabled={!livePromoted}>Live · browser extension</option>
              <option value="live_hosted" disabled={!livePromoted || contract.kind !== "hotel"}>Live · hosted browser</option>
            </select>
            {executionMode === "rehearsal" ? (
              <>
                <label htmlFor="fault">Provider test condition</label>
                <select id="fault" value={fault} onChange={(event) => {
                  setFault(event.target.value as FaultScenario);
                }}>
                  {FAULTS.map((item) => <option value={item.value} key={item.value}>{item.label}</option>)}
                </select>
                <p>{livePromoted ? "This capability is live-promoted; rehearsal still creates no real effect." : "This capability is rehearsal-only until a separately verified live adapter is promoted."} Inject a failure to test fail-closed, deduplication, and reconciliation behavior.</p>
              </>
            ) : executionMode === "live_extension" ? (
              <p>{contract.kind === "appointment" ? "Runs the exact supplied Calendly event URL in a visible provider tab and stops at the reviewed details-ready boundary; final submit remains disabled pending attended promotion." : "Runs in a visible provider tab through the installed extension, with separate exact gates for checkout navigation, guest disclosure, and final submission."}</p>
            ) : (
              <p>Runs a private server-side Booking.com session, selects an exact safe room, and can complete one real reservation after separate guest-disclosure and final-liability confirmations.</p>
            )}
          </div>

          {executionMode === "live_extension" && (
            <div className="live-readiness">
              <div className={`bridge-card ${extensionVersion ? "connected" : ""}`}>
                <span>{extensionVersion ? "✓" : "!"}</span>
                <div>
                  <strong>{extensionVersion ? `Live bridge ${extensionVersion} connected` : "Live bridge required"}</strong>
                  {extensionVersion ? (
                    <p>The capability is origin-scoped to Window and its reviewed pack hosts. Every consequential boundary remains separately confirmed and fails closed on drift.</p>
                  ) : (
                    <p><a href="/window-extension.zip" download>Download the bridge</a>, unzip it, load the folder from <code>chrome://extensions</code>, then refresh this page.</p>
                  )}
                </div>
              </div>
              {extensionVersion && (
                <div className={`profile-card ${extensionProfileReady ? "ready" : ""}`}>
                  <span>{extensionProfileReady ? "✓" : "2"}</span>
                  <div>
                    <strong>{extensionProfileReady ? "Session guest profile ready" : "Guest profile not stored"}</strong>
                    <p>{extensionProfileReady && extensionProfileExpiresAt
                      ? `Held only by the extension until ${new Date(extensionProfileExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Saving it does not authorize disclosure or a reservation.`
                      : "Optional for live search and room preparation; required before the separately confirmed checkout boundary."}</p>
                    <button type="button" onClick={openSessionProfile}>{extensionProfileReady ? "Review or clear profile" : "Set session guest profile"}</button>
                  </div>
                </div>
              )}
            </div>
          )}

          {executionMode === "live_hosted" && (
            <div className="live-readiness">
              <div className={`bridge-card ${hostedReady ? "connected" : ""}`}>
                <span>{hostedReady ? "✓" : hostedReady === null ? "·" : "!"}</span>
                <div>
                  <strong>{hostedReady ? "Hosted booking backend connected" : hostedReady === null ? "Checking hosted backend…" : "Hosted backend unavailable"}</strong>
                  {hostedReady ? (
                    <p>Each run separately verifies Booking.com access and fails closed if the provider restricts the hosted browser. Guest disclosure and the single final submit each require their own exact confirmation.</p>
                  ) : (
                    <p>{hostedError ?? "The production service is still being configured. No browser extension is required."}</p>
                  )}
                </div>
              </div>
              {hostedReady && (
                <div className={`profile-card ${hostedProfileReady ? "ready" : ""}`}>
                  <span>{hostedProfileReady ? "✓" : "2"}</span>
                  <div>
                    <strong>{hostedProfileReady ? "Guest profile ready for this run" : "Complete the guest profile"}</strong>
                    <p>These details stay on this page until you start a run, then the hosted vault encrypts them for 30 minutes. They are not sent to Booking.com without the later disclosure confirmation.</p>
                    <div className="profile-form" role="group" aria-label="Guest profile for the hosted booking run">
                      <label>Given name<input autoComplete="given-name" value={profile.givenName} onChange={(event) => setProfile((current) => ({ ...current, givenName: event.target.value }))} /></label>
                      <label>Family name<input autoComplete="family-name" value={profile.familyName} onChange={(event) => setProfile((current) => ({ ...current, familyName: event.target.value }))} /></label>
                      <label>Phone with country code<input autoComplete="tel" inputMode="tel" placeholder="+919876543210" value={profile.phone} onChange={(event) => setProfile((current) => ({ ...current, phone: event.target.value }))} /></label>
                      <label>Residence country<input autoComplete="country" maxLength={2} value={profile.countryCode} onChange={(event) => setProfile((current) => ({ ...current, countryCode: event.target.value.toUpperCase() }))} /></label>
                    </div>
                  </div>
                </div>
              )}
              {hostedReady && hostedError && <div className="validation-box" role="alert"><strong>Hosted operator</strong><p>{hostedError}</p></div>}
            </div>
          )}
        </div>

        <aside className="contract-pane">
          <div className="contract-head">
            <div>
              <span className="section-number">01 / Compiled contract</span>
              <h2>{compilerStatus === "thinking" ? "Understanding your intent" : contract.ready ? "Ready to activate" : "Needs clarification"}</h2>
            </div>
            <span className="safety-pill">Bounded</span>
          </div>

          <div className="route-card">
            <div className="route-top"><span>{contract.provider}</span><i /><span>{contract.display.meta}</span></div>
            <h3>{contract.display.title}</h3>
            <p>{contract.display.subtitle}</p>
          </div>

          <dl className="constraints">
            {contract.display.constraints.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
            <div><dt>Authority</dt><dd>{isLive ? "Complete once with attended final gate" : contract.display.authority}</dd></div>
          </dl>

          {!!contract.preferences.length && (
            <dl className="constraints soft-preferences" aria-label="Soft preferences">
              {contract.preferences.map((preference) => (
                <div key={preference.id}><dt>Soft preference</dt><dd>{preference.text}{preference.taxonomyId === null ? " · unverifiable" : ""}</dd></div>
              ))}
            </dl>
          )}

          {!!contract.unhandled.length && (
            <div className="unhandled-box" role="status">
              <strong>Not evaluated</strong>
              <p>These parts of your intent map to no field or preference and will be ignored:</p>
              <ul>{contract.unhandled.map((clause) => <li key={clause}>{clause}</li>)}</ul>
            </div>
          )}

          {!!contract.interpretationAssumptions?.length && (
            <div className="assumption-box" role="status">
              <strong>Resolved by the mind layer</strong>
              <ul>{contract.interpretationAssumptions.map((assumption) => <li key={assumption}>{assumption}</li>)}</ul>
            </div>
          )}

          <div className="guardrail">
            <span className="shield">✓</span>
            <div><strong>One exact effect</strong><p>No substitutions, add-ons, duplicate retries, unproven totals, or spend above the compiled contract.</p></div>
          </div>

          {!contract.ready && (
            <div className="validation-box" role="alert">
              <strong>Needs clarification</strong>
              <ul>{contract.validationErrors.map((error) => <li key={error}>{error}</li>)}</ul>
            </div>
          )}

          {selectedRunIsWorking && draftMatchesRun ? (
            <button className="activate stop" onClick={emergencyStop}><span>Emergency stop</span><b>×</b></button>
          ) : (
            <button className={`activate ${draftMatchesRun && runState === "complete" ? "activated" : ""}`} onClick={activate} disabled={activationDisabled}>
              <span>{draftMatchesRun && runState === "complete" ? "Run this intent again" : executionMode === "live_extension" ? (contract.kind === "appointment" ? "Open attended Calendly preparation" : "Start live extension preparation") : executionMode === "live_hosted" ? "Start hosted booking preparation" : "Activate autonomous run"}</span>
              <b>{draftMatchesRun && runState === "complete" ? "↻" : "→"}</b>
            </button>
          )}
          <p className="activation-note">{isLive ? (contract.kind === "appointment" ? "Live event page · stop at details-ready until attended promotion" : "Live inventory · exact one-use gates before guest disclosure and final reservation") : "Rehearsal adapter · no real reservation or charge"}</p>
        </aside>
      </section>

      <section className="programs-panel" aria-label="Programs">
        <div className="programs-head">
          <div><span className="section-number">All programs</span><h2>Running and recent intents</h2></div>
          <p>Draft edits never hide or cancel a program. Open any run to resume its live status and approval gates.</p>
        </div>
        {!programs.length ? (
          <div className="programs-empty">No hosted programs yet.</div>
        ) : (
          <div className="program-list">
            {programs.map((program) => (
              <button className={program.id === run?.id ? "selected" : ""} key={program.id} onClick={() => openProgram(program)}>
                <span className={`program-state ${program.state}`}>{hostedProgramStateLabel(program)}</span>
                <strong>{program.run.contract.display.title}</strong>
                <small>{program.run.contract.display.subtitle}</small>
                <code>{program.id.slice(0, 18)}…</code>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className={`run-panel ${run ? "has-run" : ""}`} aria-live="polite">
        <div className="run-heading">
          <div><span className="section-number">02 / Autonomous run</span><h2>{!run ? "Awaiting activation" : runState === "running" ? "Executing bounded capability" : runState === "stopped" ? "Stopped before completion" : unknownOutcome ? "Outcome needs reconciliation" : run.receipt.status === "blocked" ? "Safely refused" : reservationConfirmed ? "Reservation confirmed" : armed ? "Armed · final control untouched" : guestCheckoutReady ? "Guest checkout ready" : prepared ? "Checkout boundary ready" : "Effect verified"}</h2></div>
          {run && <code>{run.id}</code>}
        </div>

        {!run ? (
          <div className="empty-run">The execution trace, rejected candidates, and provider receipt will appear here.</div>
        ) : (
          <div className="run-grid">
            <div className="event-stream">
              {shownEvents.map((event) => (
                <article className={`event ${event.tone}`} key={event.id}>
                  <span className="event-icon">{iconForTone(event.tone)}</span>
                  <div><small>{event.stage}</small><h3>{event.title}</h3><p>{event.detail}</p></div>
                </article>
              ))}
              {runState === "running" && <div className="working-line"><i /> {hostedState === "queued" ? "Cloud browser worker accepted. A cold start currently takes about 1–2 minutes; you may leave this page and reopen the program." : "Agent is evaluating the next irreversible boundary…"}</div>}
              {runState === "stopped" && <article className="event blocked"><span className="event-icon">×</span><div><small>stop</small><h3>Operator stop requested</h3><p>The capability is revoking pending work and will dispatch no further effect.</p></div></article>}
            </div>

            <div className="result-column">
              <div className="candidate-card">
                <span className="section-number">Normalized candidates</span>
                {!run.candidates.length && <p className="candidate-empty">{runState === "running" ? "Waiting for provider observations…" : /provider-access|property-results page|redirected the hosted browser/i.test(run.receipt.explanation) ? "Provider access failed before real hotel cards were exposed. This was not treated as no availability." : "No readable provider candidates were retained."}</p>}
                {run.candidates.slice(0, 14).map((candidate) => {
                  const display = candidateDisplay(candidate);
                  const preparationFailed = Boolean(candidate.preparationOutcome);
                  return (
                    <div className={`candidate ${candidate.eligible && !preparationFailed ? "eligible" : "rejected"}`} key={candidate.id}>
                      <div><strong>{display.title}</strong><span>{display.subtitle}</span></div>
                      <div><b>{display.value}</b><span>{display.unit}</span></div>
                      <em>{candidate.preparationDetail ?? (candidate.eligible ? "eligible at search level" : candidate.rejectionReasons[0])}</em>
                      {!!candidate.preferenceResults?.length && (
                        <span className="pref-badges">
                          {candidate.preferenceResults.map((result) => (
                            <i className={`pref-badge ${result.status}`} key={result.id} title={`${result.text}: ${result.status}`}>
                              {result.status === "satisfied" ? "✓" : result.status === "unsatisfied" ? "✗" : "?"} {result.text}
                            </i>
                          ))}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>

              {(runState === "complete" || runState === "stopped") && (
                <div className={`receipt ${unknownOutcome ? "unknown" : success ? "success" : "blocked"}`}>
                  <div className="receipt-top"><span className="section-number">Provider receipt</span><b>{unknownOutcome ? "Do not retry" : reservationConfirmed ? "Booked · verified" : armed ? "Armed · not submitted" : guestCheckoutReady ? "Guest form ready" : prepared ? "Prepared safely" : success ? "Verified" : runState === "stopped" ? "Stopped" : "No effect"}</b></div>
                  {success && run.receipt.selected && selectedDisplay ? (
                    <>
                      <h3>{selectedDisplay.title}</h3>
                      <p>{selectedDisplay.subtitle} · {selectedDisplay.value}</p>
                      <dl><div><dt>Provider reference</dt><dd>{run.receipt.providerReference ?? "Not created"}</dd></div><div><dt>Committed total</dt><dd>{formatMoney(run.receipt.committedAmount ?? 0, run.contract.kind === "hotel" ? run.contract.currency : "INR")}</dd></div><div><dt>Immediate charge</dt><dd>{formatMoney(run.receipt.chargedAmount, run.contract.kind === "hotel" ? run.contract.currency : "INR")}</dd></div><div><dt>Grant</dt><dd>{run.receipt.grantDigest}</dd></div></dl>
                      {run.receipt.preferenceSummary && (
                        <dl aria-label="Soft preference outcome for the selected option">
                          {!!run.receipt.preferenceSummary.satisfied.length && <div><dt>Preferences met</dt><dd>{run.receipt.preferenceSummary.satisfied.join(", ")}</dd></div>}
                          {!!run.receipt.preferenceSummary.unsatisfied.length && <div><dt>Preferences missed</dt><dd>{run.receipt.preferenceSummary.unsatisfied.join(", ")}</dd></div>}
                          {!!run.receipt.preferenceSummary.unverifiable.length && <div><dt>Not verifiable</dt><dd>{run.receipt.preferenceSummary.unverifiable.join(", ")}</dd></div>}
                        </dl>
                      )}
                    </>
                  ) : <p>{runState === "stopped" ? "The operator interrupted the run before a verified completion." : run.receipt.explanation}</p>}
                  {unknownOutcome && outcomeEvidence && (
                    <dl aria-label="Sanitized provider outcome evidence">
                      <div><dt>Observed boundary</dt><dd>{outcomeEvidence.providerPath ?? "Unrecognized"}</dd></div>
                      <div><dt>Guest fields</dt><dd>{evidenceFields ? `${evidenceFields.length}/5 structural fields` : "Not applicable at final result"}</dd></div>
                      <div><dt>Exact total</dt><dd>{outcomeFacts.exactTotalVisible === true ? "Visible" : "Not proven"}</dd></div>
                      <div><dt>Final control</dt><dd>{outcomeFacts.finalControlPresent === true ? "Recognized, not pressed" : "Not recognized"}</dd></div>
                    </dl>
                  )}
                  {!!run.receipt.proof.length && <ul className="proof-list">{run.receipt.proof.map((proof) => <li key={proof}>{proof}</li>)}</ul>}
                  <small>{run.receipt.explanation}</small>
                </div>
              )}

              {runState === "complete" && prepared && run.receipt.liveBoundary === "property_rate_selected" && (
                <div className="checkout-gate">
                  <span className="section-number">Optional next boundary</span>
                  <h3>Prepare guest checkout</h3>
                  <p>Booking.com may place a temporary inventory hold when the agent enters guest details. This step still will not fill your profile or press the final reservation control.</p>
                  {!liveProfileReady ? (
                    selectedRunUsesExtension
                      ? <button type="button" onClick={openSessionProfile}>Set session guest profile first</button>
                      : <p className="policy-copy">The guest profile is incomplete. Start a fresh run after completing it above.</p>
                  ) : !checkoutChallenge ? (
                    <button type="button" onClick={requestCheckoutChallenge}>Review exact checkout gate</button>
                  ) : (
                    <div className="confirmation-review">
                      <dl>
                        <div><dt>Property</dt><dd>{checkoutChallenge.summary.propertyName}</dd></div>
                        <div><dt>Room</dt><dd>{checkoutChallenge.summary.roomName}</dd></div>
                        <div><dt>All-in amount</dt><dd>{formatMoney(checkoutChallenge.summary.totalPrice, checkoutChallenge.summary.currency)}</dd></div>
                        <div><dt>Dates</dt><dd>{formatDate(checkoutChallenge.summary.checkIn)} — {formatDate(checkoutChallenge.summary.checkOut)}</dd></div>
                      </dl>
                      <p className="policy-copy">{checkoutChallenge.summary.cancellationPolicy}</p>
                      <label><input type="checkbox" checked={checkoutConsent} onChange={(event) => setCheckoutConsent(event.target.checked)} /> I authorize this exact, one-use navigation. It may create a temporary hold; it does not authorize profile disclosure or reservation submission.</label>
                      <button type="button" disabled={!checkoutConsent} onClick={authorizeCheckoutNavigation}>Authorize guest-checkout preparation</button>
                      <small>Expires {new Date(checkoutChallenge.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · bound to {checkoutChallenge.profileHandle}</small>
                    </div>
                  )}
                </div>
              )}

              {runState === "complete" && guestCheckoutReady && (
                <div className="checkout-gate">
                  <span className="section-number">Real guest disclosure review</span>
                  <h3>Fill the booked guest details and arm</h3>
                  <p>{selectedRunUsesExtension ? "The local privileged broker" : "The hosted encrypted vault"} will release only the session guest&apos;s name, phone, and country plus one run-bound agent email alias. It will use the non-final continuation, recognize the final reservation control, and stop without pressing it.</p>
                  <div className="confirmation-review">
                    <dl>
                      <div><dt>Origin</dt><dd>https://www.booking.com</dd></div>
                      <div><dt>Purpose</dt><dd>hotel guest details for this run</dd></div>
                      <div><dt>Fields</dt><dd>Given name, family name, email alias, phone, country</dd></div>
                      <div><dt>Email</dt><dd>Run-bound alias at the configured agent mailbox</dd></div>
                      <div><dt>Final authority</dt><dd>Still requires a separate exact confirmation</dd></div>
                    </dl>
                    <label><input type="checkbox" checked={disclosureConsent} onChange={(event) => setDisclosureConsent(event.target.checked)} /> I authorize this exact one-use real guest disclosure and the non-final continuation only.</label>
                    <button type="button" disabled={!disclosureConsent || (!selectedRunUsesExtension && !disclosureChallenge)} onClick={authorizeRealDisclosure}>Authorize real guest disclosure and arm</button>
                    <small>{selectedRunUsesExtension ? "One-use extension release" : disclosureChallenge ? `Expires ${new Date(disclosureChallenge.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Refreshing disclosure grant…"} · no payment instrument entry · final reserve/confirm remains untouched</small>
                  </div>
                </div>
              )}

              {runState === "complete" && armed && run.receipt.finalSubmissionAllowed && (
                <div className="checkout-gate">
                  <span className="section-number">Final contractual boundary</span>
                  <h3>Submit this reservation once</h3>
                  <p>This is the action that creates the real hotel reservation. The confirmation is short-lived and bound to the exact final-review terms; any drift revokes it before dispatch.</p>
                  {!reservationChallenge ? (
                    <button type="button" onClick={requestReservationChallenge}>Review final reservation terms</button>
                  ) : (
                    <div className="confirmation-review">
                      <dl>
                        <div><dt>Property</dt><dd>{reservationChallenge.summary.propertyName}</dd></div>
                        <div><dt>Room</dt><dd>{reservationChallenge.summary.roomName}</dd></div>
                        <div><dt>Dates</dt><dd>{formatDate(reservationChallenge.summary.checkIn)} — {formatDate(reservationChallenge.summary.checkOut)}</dd></div>
                        <div><dt>All-in commitment</dt><dd>{formatMoney(reservationChallenge.summary.totalPrice, reservationChallenge.summary.currency)}</dd></div>
                        <div><dt>Maximum cancellation exposure</dt><dd>{formatMoney(reservationChallenge.summary.cancellationLiability, reservationChallenge.summary.currency)}</dd></div>
                        <div><dt>Payment timing</dt><dd>{reservationChallenge.summary.paymentTiming.replaceAll("_", " ")}</dd></div>
                      </dl>
                      <p className="policy-copy">{reservationPolicy || reservationChallenge.summary.cancellationCutoff}</p>
                      <label><input type="checkbox" checked={reservationConsent} onChange={(event) => setReservationConsent(event.target.checked)} /> I authorize one exact final reservation submission for these terms. I understand it creates a real booking and the agent will not retry if the outcome is uncertain.</label>
                      <button type="button" disabled={!reservationConsent} onClick={authorizeFinalReservation}>Confirm and book once</button>
                      <small>Expires {new Date(reservationChallenge.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · no payment instrument entry</small>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="execution-rail" aria-label="Execution lifecycle">
        {[
          ["01", "Observe", "Read provider state"],
          ["02", "Qualify", "Enforce hard constraints"],
          ["03", "Execute", "Spend one exact grant"],
          ["04", "Reconcile", "Never blind-retry"],
          ["05", "Verify", "Require provider proof"],
        ].map(([number, title, copy], index) => (
          <div className="rail-step" key={title}>
            <span>{number}</span><div><strong>{title}</strong><p>{copy}</p></div>
            {index < 4 && <i />}
          </div>
        ))}
      </section>
    </main>
  );
}

import { env } from "cloudflare:workers";
import { getChatGPTUser } from "../../chatgpt-auth";

type HostedEnvironment = {
  WINDOW_BOOKING_API_URL?: string;
  WINDOW_BOOKING_API_TOKEN?: string;
};

function hostedEnvironment(): HostedEnvironment {
  return env as unknown as HostedEnvironment;
}

function backendUrl(path: string) {
  const base = String(hostedEnvironment().WINDOW_BOOKING_API_URL ?? "").replace(/\/$/, "");
  if (!/^https:\/\//.test(base)) throw new Error("The hosted booking service is not configured.");
  return `${base}${path}`;
}

async function proxy(path: string, method: "GET" | "POST", userId: string, payload?: unknown) {
  const token = String(hostedEnvironment().WINDOW_BOOKING_API_TOKEN ?? "");
  if (!token) throw new Error("The hosted booking service credential is not configured.");
  const response = await fetch(backendUrl(path), {
    method,
    headers: {
      "x-window-api-token": token,
      "x-window-user-id": userId,
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await response.json().catch(() => ({ error: "The hosted booking service returned an unreadable response." }));
  return Response.json(body, { status: response.status });
}

export async function GET() {
  try {
    const response = await fetch(backendUrl("/healthz"), { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("The hosted booking service is unavailable.");
    const health = await response.json();
    return Response.json({ ready: true, ...health });
  } catch (error) {
    return Response.json({
      ready: false,
      error: error instanceof Error ? error.message : "The hosted booking service is unavailable.",
    }, { status: 503 });
  }
}

export async function POST(request: Request) {
  const suppliedOrigin = request.headers.get("origin");
  if (suppliedOrigin && suppliedOrigin !== new URL(request.url).origin) {
    return Response.json({ error: "Cross-origin booking commands are forbidden." }, { status: 403 });
  }

  const text = await request.text();
  if (text.length > 64_000) return Response.json({ error: "The booking command is too large." }, { status: 413 });
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "A JSON booking command is required." }, { status: 400 });
  }

  const user = await getChatGPTUser();
  const localUserId = process.env.NODE_ENV === "development" ? "window-local-preview" : null;
  const userId = user?.userId ?? localUserId;
  if (!userId) return Response.json({ error: "Sign in to use the hosted booking operator." }, { status: 401 });

  const action = String(body.action ?? "");
  const runId = encodeURIComponent(String(body.runId ?? ""));
  try {
    if (action === "compile") return proxy("/v1/intents:compile", "POST", userId, { intent: body.intent });
    if (action === "list") return proxy("/v1/runs", "GET", userId);
    if (action === "create") return proxy("/v1/runs", "POST", userId, { contract: body.contract, profile: body.profile });
    if (action === "get" && runId) return proxy(`/v1/runs/${runId}`, "GET", userId);
    if (action === "stop" && runId) return proxy(`/v1/runs/${runId}/stop`, "POST", userId, {});
    if (["checkout", "disclosure", "reservation"].includes(action) && runId) {
      return proxy(`/v1/runs/${runId}/confirmations/${action}`, "POST", userId, { confirmation: body.confirmation });
    }
    return Response.json({ error: "Unknown hosted booking command." }, { status: 400 });
  } catch (error) {
    return Response.json({
      error: error instanceof Error ? error.message : "The hosted booking service is unavailable.",
    }, { status: 503 });
  }
}

import { desc, eq } from "drizzle-orm";
import { getDb } from "../../../db";
import { runs } from "../../../db/schema";
import type { AutonomousRun } from "../../../lib/window-engine";
import { getChatGPTUser } from "../../chatgpt-auth";

function errorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected storage error";
  if (message.includes("no such table")) {
    return "Run storage is not initialized yet. Apply the generated D1 migration.";
  }
  return message;
}

async function currentOwnerId() {
  const user = await getChatGPTUser();
  if (user) return user.userId;
  if (process.env.NODE_ENV === "development") return "window-local-preview";
  return null;
}

export async function GET() {
  try {
    const ownerId = await currentOwnerId();
    if (!ownerId) return Response.json({ error: "Sign in to read run history." }, { status: 401 });
    const db = getDb();
    const rows = await db.select().from(runs).where(eq(runs.ownerId, ownerId)).orderBy(desc(runs.createdAt)).limit(20);
    return Response.json({ runs: rows });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const ownerId = await currentOwnerId();
    if (!ownerId) return Response.json({ error: "Sign in to store run history." }, { status: 401 });
    const payload = await request.json() as AutonomousRun;
    if (!payload.id || !payload.contract?.id || !payload.receipt?.status) {
      return Response.json({ error: "A complete autonomous run is required." }, { status: 400 });
    }

    const db = getDb();
    const projection = {
      id: payload.id,
      ownerId,
      intentId: payload.contract.id,
      provider: payload.contract.provider,
      capability: payload.contract.capability,
      mode: payload.mode,
      fault: payload.fault,
      status: payload.receipt.status,
      contractJson: JSON.stringify(payload.contract),
      receiptJson: JSON.stringify(payload.receipt),
      traceJson: JSON.stringify(payload.events ?? []),
    };
    await db.insert(runs).values(projection).onConflictDoUpdate({
      target: runs.id,
      set: {
        ownerId: projection.ownerId,
        intentId: projection.intentId,
        provider: projection.provider,
        capability: projection.capability,
        mode: projection.mode,
        fault: projection.fault,
        status: projection.status,
        contractJson: projection.contractJson,
        receiptJson: projection.receiptJson,
        traceJson: projection.traceJson,
      },
    });

    return Response.json({ stored: true, runId: payload.id, status: payload.receipt.status }, { status: 201 });
  } catch (error) {
    return Response.json({ error: errorMessage(error) }, { status: 500 });
  }
}

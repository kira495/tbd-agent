import "../../extension/lib/site-pack-core.js";
import "../../extension/packs/booking.js";

import { runPackHostedSession } from "./pack-driver.mjs";
import { runLegacyHostedSession, runLodgingPackSession } from "./lodging-session.mjs";
import { createFixtureRecorderFromEnvironment } from "./fixture-recorder.mjs";

const verticalSessions = Object.freeze({ lodging: runLodgingPackSession });

export async function runHostedSession(options) {
  if (process.env.WINDOW_LEGACY_SESSION === "1") return runLegacyHostedSession(options);
  return runPackHostedSession({
    ...options,
    fixtureRecorder: options.fixtureRecorder || createFixtureRecorderFromEnvironment(),
    pack: globalThis.WindowBookingPack,
    verticalSessions,
  });
}

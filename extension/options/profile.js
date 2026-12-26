(function installProfileOptions() {
  "use strict";

  const manifest = self.WindowCapabilityRuntime.validateManifest(self.WindowBookingCapabilityManifest);
  const Core = self.WindowProfileCore.create({
    purpose: manifest.purposes.profile,
    allowedOrigin: manifest.disclosure.origin,
  });
  const form = document.getElementById("profile-form");
  const message = document.getElementById("message");
  const clearButton = document.getElementById("clear-profile");
  const fixtureRecording = document.getElementById("fixture-recording");
  const exportFixtures = document.getElementById("export-fixtures");
  const fixtureMessage = document.getElementById("fixture-message");

  function show(text, ok = false) {
    message.textContent = text;
    message.classList.toggle("ok", ok);
  }

  async function load() {
    const { windowGuestProfile, windowFixtureRecording } = await chrome.storage.session.get(["windowGuestProfile", "windowFixtureRecording"]);
    fixtureRecording.checked = windowFixtureRecording === true;
    if (!windowGuestProfile?.profile) return;
    for (const [name, value] of Object.entries(windowGuestProfile.profile)) {
      const field = form.elements.namedItem(name);
      if (field) field.value = value;
    }
    const inspection = Core.inspectRecord(windowGuestProfile);
    show(inspection.ready ? `Ready until ${new Date(inspection.expiresAt).toLocaleTimeString()}.` : inspection.reason, inspection.ready);
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = Object.fromEntries(new FormData(form));
    try {
      const record = Core.createRecord(input, Date.now(), crypto.randomUUID());
      await chrome.storage.session.set({ windowGuestProfile: record });
      await chrome.storage.session.remove("windowProfileReservation");
      await chrome.runtime.sendMessage({ type: "WINDOW_PROFILE_UPDATED" });
      show(`Ready until ${new Date(record.expiresAt).toLocaleTimeString()}.`, true);
    } catch (error) {
      show(error.message || "The profile could not be stored.");
    }
  });

  clearButton.addEventListener("click", async () => {
    await chrome.storage.session.remove(["windowGuestProfile", "windowProfileReservation"]);
    form.reset();
    await chrome.runtime.sendMessage({ type: "WINDOW_PROFILE_UPDATED" });
    show("Session profile cleared.", true);
  });

  fixtureRecording.addEventListener("change", async () => {
    await chrome.storage.session.set({ windowFixtureRecording: fixtureRecording.checked });
    fixtureMessage.textContent = fixtureRecording.checked ? "Recording is enabled for this browser session." : "Recording is off.";
  });

  exportFixtures.addEventListener("click", async () => {
    const { windowJobs = [] } = await chrome.storage.session.get("windowJobs");
    const fixtures = windowJobs.flatMap((job) => (job.fixtureRecording || []).map((item, index) => ({
      name: `${job.contract?.provider || "provider"}-${job.runId}-${index + 1}`,
      provider: job.contract?.provider,
      capability: job.contract?.capability,
      ...item,
    })));
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify({ schemaVersion: "1.0", fixtures }, null, 2)], { type: "application/json" }));
    link.download = `window-fixtures-${new Date().toISOString().replaceAll(":", "-")}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
    fixtureMessage.textContent = `${fixtures.length} sanitized fixture record${fixtures.length === 1 ? "" : "s"} exported.`;
  });

  load().catch((error) => show(error.message || "The profile could not be read."));
})();

(function installProfileOptions() {
  "use strict";

  const Core = self.WindowProfileCore;
  const form = document.getElementById("profile-form");
  const message = document.getElementById("message");
  const clearButton = document.getElementById("clear-profile");

  function show(text, ok = false) {
    message.textContent = text;
    message.classList.toggle("ok", ok);
  }

  async function load() {
    const { windowGuestProfile } = await chrome.storage.session.get("windowGuestProfile");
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
      await chrome.runtime.sendMessage({ type: "WINDOW_PROFILE_UPDATED" });
      show(`Ready until ${new Date(record.expiresAt).toLocaleTimeString()}.`, true);
    } catch (error) {
      show(error.message || "The profile could not be stored.");
    }
  });

  clearButton.addEventListener("click", async () => {
    await chrome.storage.session.remove("windowGuestProfile");
    form.reset();
    await chrome.runtime.sendMessage({ type: "WINDOW_PROFILE_UPDATED" });
    show("Session profile cleared.", true);
  });

  load().catch((error) => show(error.message || "The profile could not be read."));
})();

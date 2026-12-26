(function installPrincipalActionCore(globalScope) {
  "use strict";

  function clean(value, maximum = 500) {
    return String(value || "").trim().slice(0, maximum);
  }

  function create(configuration = {}) {
    const ttlMs = Number(configuration.ttlMs || 2 * 60 * 1000);
    if (!Number.isInteger(ttlMs) || ttlMs < 10_000 || ttlMs > 10 * 60 * 1000) throw new Error("A bounded principal-action challenge TTL is required.");
    const consumedNonces = new Map();

    function purge(now) {
      for (const [nonce, expiresAt] of consumedNonces) if (expiresAt <= now) consumedNonces.delete(nonce);
    }

    function createChallenge(input, digest, nonce, now = Date.now()) {
      const action = clean(input?.action, 240);
      const boundary = clean(input?.boundary, 160);
      if (!action || !boundary) throw new Error("An exact action and boundary are required.");
      if (!/^sha256:[a-f0-9]{64}$/.test(digest || "")) throw new Error("A SHA-256 material digest is required.");
      if (!clean(nonce, 200)) throw new Error("A random confirmation nonce is required.");
      purge(now);
      if (consumedNonces.has(clean(nonce, 200))) throw new Error("The principal-action nonce was already used.");
      return {
        action,
        boundary,
        digest,
        nonce: clean(nonce, 200),
        profileHandle: input?.profileHandle ? clean(input.profileHandle, 240) : null,
        summary: input?.summary && typeof input.summary === "object" ? structuredClone(input.summary) : {},
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
        usedAt: null,
      };
    }

    function validateResponse(challenge, response, currentDigest, currentProfileHandle = null, now = Date.now()) {
      purge(now);
      const errors = [];
      if (!challenge?.action || !challenge?.boundary) errors.push("The principal-action challenge is invalid.");
      if (challenge?.usedAt || consumedNonces.has(challenge?.nonce)) errors.push("The principal-action challenge was already used.");
      if (Date.parse(challenge?.expiresAt || "") <= now) errors.push("The principal-action challenge expired.");
      if (response?.accepted !== true) errors.push("Explicit principal acceptance is required.");
      if (response?.digest !== challenge?.digest || currentDigest !== challenge?.digest) errors.push("The reviewed action material changed.");
      if (response?.nonce !== challenge?.nonce) errors.push("The principal-action nonce does not match.");
      if ((challenge?.profileHandle || null) !== (currentProfileHandle || null)) errors.push("The reviewed profile handle changed.");
      return { valid: errors.length === 0, errors };
    }

    function consume(challenge, response, currentDigest, currentProfileHandle = null, now = Date.now()) {
      const validation = validateResponse(challenge, response, currentDigest, currentProfileHandle, now);
      if (!validation.valid) throw new Error(validation.errors.join(" "));
      consumedNonces.set(challenge.nonce, Date.parse(challenge.expiresAt));
      return { ...challenge, usedAt: new Date(now).toISOString() };
    }

    return Object.freeze({ ttlMs, consume, createChallenge, validateResponse });
  }

  globalScope.WindowPrincipalActionCore = Object.freeze({ create });
})(typeof self === "undefined" ? globalThis : self);

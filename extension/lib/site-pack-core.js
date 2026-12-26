(function installSitePackCore(globalScope) {
  "use strict";

  function clean(value) {
    return String(value || "").trim();
  }

  function replaceValue(template, value) {
    return String(template || "").replaceAll("{value}", String(value));
  }

  function originAllowed(patterns, value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:") return false;
      return (patterns || []).some((pattern) => {
        const hostname = String(pattern).slice("https://".length);
        if (hostname.startsWith("*.")) {
          const suffix = hostname.slice(2);
          return url.hostname === suffix || url.hostname.endsWith(`.${suffix}`);
        }
        return url.hostname === hostname;
      });
    } catch {
      return false;
    }
  }

  function filterValues(rules, contract) {
    const values = [];
    for (const rule of rules || []) {
      if (rule.kind === "constant") values.push(rule.value);
      if (rule.kind === "boolean" && contract?.[rule.field] === true) values.push(rule.value);
      if (rule.kind === "range") {
        const minimum = Math.max(Number(rule.minimum), Number(contract?.[rule.field] || rule.minimum));
        for (let value = minimum; value <= Number(rule.maximum); value += 1) values.push(replaceValue(rule.value, value));
      }
      if (rule.kind === "threshold") {
        const actual = Number(contract?.[rule.field]);
        const match = [...(rule.thresholds || [])].sort((left, right) => Number(right.minimum) - Number(left.minimum)).find((item) => actual >= Number(item.minimum));
        if (match) values.push(replaceValue(rule.value, match.value));
      }
      if (rule.kind === "lookup") {
        const key = clean(contract?.[rule.field]).toLowerCase();
        if (rule.lookup?.[key]) values.push(replaceValue(rule.value, rule.lookup[key]));
      }
    }
    return values;
  }

  function buildUrl(pack, templateId, contract, context = {}) {
    const template = (pack?.url_templates || []).find((candidate) => candidate.id === templateId);
    if (!template) throw new Error(`Unknown URL template: ${templateId}.`);
    if (template.contract_url_field && contract?.[template.contract_url_field]) {
      const direct = new URL(String(contract[template.contract_url_field]));
      if (!originAllowed(pack.scope?.allowed_origins, direct.href)) throw new Error("The contract URL is outside the pack origin scope.");
      if (direct.protocol !== "https:" || direct.username || direct.password) throw new Error("The contract URL is not a safe HTTPS target.");
      if (template.contract_url_pattern_ref) {
        const source = pack.pattern_library?.[template.contract_url_pattern_ref];
        if (!source || !new RegExp(source).test(direct.pathname)) throw new Error("The contract URL path does not match the reviewed pack scope.");
      }
      direct.hash = "";
      return direct.href;
    }
    if (!originAllowed(pack.scope?.allowed_origins, template.base_url)) throw new Error("The URL template is outside the pack origin scope.");
    const url = new URL(template.base_url);
    for (const parameter of template.parameters || []) {
      const value = parameter.source === "constant" ? parameter.constant : parameter.source === "offset" ? context.offset : contract?.[parameter.source];
      if (parameter.omit_when_zero && Number(value) === 0) continue;
      if (value !== undefined && value !== null && String(value) !== "") url.searchParams.set(parameter.query, String(value));
    }
    const filters = filterValues(template.filter_rules, contract);
    if (template.filter_parameter && filters.length) url.searchParams.set(template.filter_parameter, filters.join(";"));
    return url.href;
  }

  function validateSemantics(pack) {
    const errors = [];
    const states = new Map((pack?.state_recognizers || []).map((recognizer) => [recognizer.state, recognizer]));
    const checks = new Map((pack?.cross_checks || []).map((check) => [check.id, check]));
    const bindings = new Map((pack?.action_bindings || []).map((binding) => [binding.action_id, binding]));
    const patterns = pack?.pattern_library || {};
    const replayAttestations = pack?.promotion?.replay_attestations || [];
    for (const template of pack?.url_templates || []) {
      if (template.contract_url_pattern_ref && !patterns[template.contract_url_pattern_ref]) errors.push(`URL template ${template.id} references unknown pattern ${template.contract_url_pattern_ref}`);
    }
    for (const recognizer of states.values()) {
      if (!recognizer.predicates?.length) errors.push(`state ${recognizer.state} has no predicates`);
      for (const predicate of recognizer.predicates || []) {
        if (predicate.pattern_ref && !patterns[predicate.pattern_ref]) errors.push(`state ${recognizer.state} references unknown pattern ${predicate.pattern_ref}`);
      }
    }
    for (const step of pack?.step_graph || []) {
      if (!states.has(step.expected_state)) errors.push(`step ${step.stage} targets unrecognized state ${step.expected_state}`);
    }
    for (const action of pack?.actions || []) {
      const consequential = !["observation", "reconciliation_observation", "servicing_observation"].includes(action.effect_class);
      if (!action.enabled || !consequential) continue;
      const binding = bindings.get(action.id);
      if (!binding) {
        errors.push(`enabled consequential action ${action.id} has no binding`);
        continue;
      }
      const boundChecks = (binding.cross_checks || []).map((id) => checks.get(id)).filter(Boolean);
      if (!boundChecks.some((check) => (check.authority_role || check.kind) === "money")) errors.push(`binding ${action.id} has no money cross-check`);
      if (!boundChecks.some((check) => (check.authority_role || check.kind) === "identity")) errors.push(`binding ${action.id} has no identity cross-check`);
      if ((binding.cross_checks || []).some((id) => !checks.has(id))) errors.push(`binding ${action.id} references an unknown cross-check`);
    }
    const attendedProof = pack?.proof?.attended;
    if ((pack?.proof?.success_cross_checks || []).length && (!attendedProof?.details_state || !attendedProof?.confirmed_state || !attendedProof?.provider_reference_field)) {
      errors.push("attended success proof requires details, confirmed, and provider-reference field declarations");
    }
    if (attendedProof?.details_state && !states.has(attendedProof.details_state)) errors.push(`attended details state ${attendedProof.details_state} is not recognized`);
    if (attendedProof?.confirmed_state && !states.has(attendedProof.confirmed_state)) errors.push(`attended confirmed state ${attendedProof.confirmed_state} is not recognized`);
    if (attendedProof?.details_state && attendedProof.details_state === attendedProof.confirmed_state) errors.push("attended details and confirmed states must differ");
    for (const id of pack?.proof?.success_cross_checks || []) {
      const check = checks.get(id);
      if (!check) errors.push(`proof references an unknown cross-check ${id}`);
      else if (check.state !== attendedProof?.confirmed_state) errors.push(`proof cross-check ${id} does not target the attended confirmed state`);
    }
    if ((pack?.proof?.success_cross_checks || []).length) {
      const providerReferenceRules = (pack?.extraction || []).filter((rule) => rule.state === attendedProof?.confirmed_state && rule.field === attendedProof?.provider_reference_field);
      if (providerReferenceRules.length !== 1) errors.push("attended proof requires exactly one declared provider-reference extraction rule");
      else if (providerReferenceRules[0].authority_source !== "deterministic" || !providerReferenceRules[0].pattern_ref) {
        errors.push("attended provider-reference extraction must be deterministic and pattern-bound");
      }
    }
    const authorityFacts = new Set((pack?.cross_checks || []).map((check) => check.fact));
    for (const rule of pack?.extraction || []) {
      if (rule.authority_source === "llm_fallback" && authorityFacts.has(rule.field)) errors.push(`grant material ${rule.field} cannot source from llm_fallback`);
      if (rule.pattern_ref && !patterns[rule.pattern_ref]) errors.push(`extraction ${rule.field} references unknown pattern ${rule.pattern_ref}`);
    }
    const replayKeys = new Set();
    for (const attestation of replayAttestations) {
      const key = `${attestation.from_adapter_version}:${attestation.failing_snapshot_digest}:${attestation.report_digest}`;
      if (replayKeys.has(key)) errors.push("promotion replay attestations must be unique");
      replayKeys.add(key);
      if (attestation.adapter_version !== pack.adapter_version) errors.push("promotion replay attestation must target the current adapter version");
      if (attestation.from_adapter_version === attestation.adapter_version) errors.push("promotion replay attestation must cross an adapter version change");
      if (attestation.promotion_level !== pack.promotion.level) errors.push("promotion replay attestation cannot change the retained promotion level");
    }
    if (errors.length) throw new Error(`Invalid site pack semantics: ${errors.join("; ")}.`);
    return pack;
  }

  function toManifest(pack, options = {}) {
    validateSemantics(pack);
    const interpreter = options.interpreter || "generic";
    const runtimeFragments = Object.fromEntries((pack.state_recognizers || []).map((recognizer) => [recognizer.state, {
      interpreter,
      snapshotKind: recognizer.snapshot_kind,
      allowedOrigins: pack.scope.allowed_origins,
      predicates: recognizer.predicates.map((predicate) => ({
        kind: predicate.kind,
        selector: predicate.selector || undefined,
        field: predicate.field || undefined,
        pattern: predicate.pattern_ref ? pack.pattern_library[predicate.pattern_ref] : undefined,
      })),
      extraction: pack.extraction.filter((rule) => rule.state === recognizer.state).map((rule) => ({
        field: rule.field,
        selector: rule.selector,
        source: rule.source,
        attribute: rule.attribute || undefined,
        patternRef: rule.pattern_ref || undefined,
        primitive: rule.primitive || undefined,
        multiple: rule.multiple === true,
      })),
      patternLibrary: pack.pattern_library,
      llmFallback: recognizer.llm_fallback || "annotate",
    }]));
    return {
      ...(options.packPath ? { packPath: options.packPath } : {}),
      provider: pack.provider,
      capability: pack.capability,
      adapterVersion: pack.adapter_version,
      vertical: pack.vertical,
      verticalConfig: {
        checkoutPath: pack.vertical_config?.checkout_path,
        requiredFields: pack.vertical_config?.required_fields || [],
        patterns: pack.vertical_config?.patterns || {},
        selectors: pack.vertical_config?.selectors || {},
        attributes: pack.vertical_config?.attributes || {},
        phoneTransform: pack.vertical_config?.phone_transform ? {
          countryCode: pack.vertical_config.phone_transform.country_code,
          internationalPrefix: pack.vertical_config.phone_transform.international_prefix,
        } : null,
      },
      patternLibrary: pack.pattern_library,
      promotionLevel: pack.promotion.level,
      replayAttestations: (pack.promotion.replay_attestations || []).map((attestation) => ({
        fromAdapterVersion: attestation.from_adapter_version,
        adapterVersion: attestation.adapter_version,
        promotionLevel: attestation.promotion_level,
        failingSnapshotDigest: attestation.failing_snapshot_digest,
        reportDigest: attestation.report_digest,
      })),
      allowedOrigins: pack.scope.allowed_origins,
      purposes: { profile: pack.purposes.profile, guestDetails: pack.purposes.guest_details },
      disclosure: pack.disclosure,
      limits: {
        maxSearchPages: pack.limits.max_search_pages,
        maxRooms: pack.limits.max_rooms,
        maxNights: pack.limits.max_nights,
        currencies: pack.limits.currencies,
      },
      hardConstraints: pack.hard_constraints || {},
      reconciliation: {
        method: pack.reconciliation?.method,
        queryMethod: pack.reconciliation?.query_method,
        servicingMethod: pack.reconciliation?.servicing_method,
      },
      urlTemplates: pack.url_templates,
      entryTemplate: pack.url_templates[0]?.id,
      initialStage: pack.step_graph[0]?.stage,
      stateRecognizers: pack.state_recognizers.map((recognizer) => ({
        state: recognizer.state,
        predicates: recognizer.predicates.map((predicate) => ({
          kind: predicate.kind,
          selector: predicate.selector || undefined,
          field: predicate.field || undefined,
          pattern: predicate.pattern_ref ? pack.pattern_library[predicate.pattern_ref] : undefined,
        })),
        confidence: recognizer.confidence,
        llmFallback: recognizer.llm_fallback,
      })),
      extraction: pack.extraction.map((rule) => ({
        state: rule.state,
        field: rule.field,
        selector: rule.selector,
        source: rule.source,
        patternRef: rule.pattern_ref,
        primitive: rule.primitive,
        multiple: rule.multiple === true,
        authoritySource: rule.authority_source,
      })),
      actions: pack.actions.map((action) => ({
        id: action.id,
        effectClass: action.effect_class,
        boundary: action.boundary,
        enabled: action.enabled,
        requiresConfirmation: action.requires_confirmation,
        ...(action.placeholder_only === undefined ? {} : { placeholderOnly: action.placeholder_only }),
      })),
      stepGraph: pack.step_graph.map((step) => ({
        stage: step.stage,
        command: step.command,
        expectedState: step.expected_state,
        onUnrecognized: step.on_unrecognized,
        boundary: step.boundary,
        ...(step.success_stage ? { successStage: step.success_stage } : {}),
        ...(step.live_boundary ? { liveBoundary: step.live_boundary } : {}),
      })),
      runtimeFragments,
      actionBindings: pack.action_bindings.map((binding) => ({
        actionId: binding.action_id,
        state: binding.state,
        control: {
          selector: binding.control.selector,
          labelPatternRef: binding.control.label_pattern_ref,
          elementType: binding.control.element_type,
        },
        crossChecks: binding.cross_checks,
      })),
      crossChecks: pack.cross_checks.map((check) => ({
        id: check.id,
        kind: check.kind,
        state: check.state,
        fact: check.fact,
        contractField: check.contract_field,
        ...(check.pattern_ref ? { patternRef: check.pattern_ref } : {}),
        ...(check.timezone_field ? { timezoneField: check.timezone_field } : {}),
        ...(check.datetime_field ? { datetimeField: check.datetime_field } : {}),
        ...(Object.prototype.hasOwnProperty.call(check, "expected_value") ? { expectedValue: check.expected_value } : {}),
        ...(check.authority_role ? { authorityRole: check.authority_role } : {}),
      })),
      receipt: {
        liveBoundaries: pack.receipt.live_boundaries,
        outcomeEvidenceFields: pack.receipt.outcome_evidence_fields,
        successProof: pack.receipt.success_proof,
      },
      blockedPagePatterns: pack.blocked_page_patterns,
      guards: pack.guards,
      brokers: pack.brokers,
      proof: pack.proof,
      servicing: pack.servicing,
      unknowns: pack.unknowns,
    };
  }

  globalScope.WindowSitePackCore = Object.freeze({ buildUrl, originAllowed, toManifest, validateSemantics });
})(typeof self === "undefined" ? globalThis : self);

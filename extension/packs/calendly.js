(function installCalendlyPackProjection(globalScope) {
  "use strict";

  const pack = Object.freeze({
  "pack_version": "1.0",
  "provider": "calendly.com",
  "capability": "appointment.schedule.v1",
  "vertical": "scheduling",
  "vertical_config": {
    "checkout_path": "/events",
    "required_fields": [
      "name",
      "email"
    ],
    "patterns": {
      "guestTitle": "enter details|your information",
      "finalTitle": "confirm|schedule event",
      "continuationControl": "continue|next",
      "finalControl": "schedule event|confirm",
      "confirmationText": "scheduled|confirmed"
    }
  },
  "adapter_version": "1.0.0",
  "promotion": {
    "level": "prepared",
    "reason": "Recorded fixtures prove preparation; attended self-owned event evidence is required for supervised promotion.",
    "tests_required": [
      "pack_validation",
      "fixture_replay",
      "attended_self_owned_event"
    ]
  },
  "scope": {
    "allowed_origins": [
      "https://calendly.com",
      "https://*.calendly.com"
    ],
    "entry_urls": [
      "https://calendly.com/events"
    ],
    "region": "global",
    "channel": "web"
  },
  "purposes": {
    "profile": "calendly.com/appointment.schedule.v1",
    "guest_details": "calendly.com/appointment.schedule.v1/attendee_details"
  },
  "limits": {
    "max_search_pages": 1,
    "max_rooms": 1,
    "max_nights": 1,
    "currencies": [
      "INR"
    ]
  },
  "url_templates": [
    {
      "id": "event",
      "base_url": "https://calendly.com/events",
      "contract_url_field": "eventUrl",
      "contract_url_pattern_ref": "event_path",
      "parameters": [],
      "filter_parameter": null,
      "filter_rules": []
    }
  ],
  "state_recognizers": [
    {
      "state": "event_selection",
      "snapshot_kind": "search",
      "predicates": [
        {
          "kind": "selector_exists",
          "selector": "[data-container='event-type-list']"
        }
      ],
      "confidence": 0.95,
      "llm_fallback": "annotate"
    },
    {
      "state": "slot_selection",
      "snapshot_kind": "property",
      "predicates": [
        {
          "kind": "selector_exists",
          "selector": "[data-testid='calendar']"
        },
        {
          "kind": "text_matches",
          "pattern_ref": "timezone"
        }
      ],
      "confidence": 0.95,
      "llm_fallback": "annotate"
    },
    {
      "state": "details_form",
      "snapshot_kind": "checkout",
      "predicates": [
        {
          "kind": "field_present",
          "selector": "input[name='name']",
          "field": "name"
        },
        {
          "kind": "field_present",
          "selector": "input[type='email']",
          "field": "email"
        },
        {
          "kind": "text_matches",
          "pattern_ref": "free_price"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "pause"
    },
    {
      "state": "confirmed",
      "snapshot_kind": "reservation_result",
      "predicates": [
        {
          "kind": "text_matches",
          "pattern_ref": "confirmation"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "pause"
    }
  ],
  "pattern_library": {
    "event_path": "^/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+/?$",
    "timezone": "Asia/Kolkata|India Standard Time|IST",
    "free_price": "free|INR\\s*0|₹\\s*0",
    "event_control": "select|book|schedule",
    "slot_control": "[0-9]{1,2}:[0-9]{2}",
    "details_title": "enter details|your information",
    "submit_control": "schedule event|confirm",
    "confirmation": "scheduled|confirmed",
    "reference": "(?:event|confirmation)\\s*(?:id|reference)?\\s*[:#-]\\s*([A-Z0-9-]{6,32})"
  },
  "extraction": [
    {
      "state": "event_selection",
      "field": "event",
      "selector": "[data-container='event-type-list']",
      "source": "text",
      "pattern_ref": null,
      "primitive": "scheduling.event",
      "multiple": false,
      "authority_source": "deterministic"
    },
    {
      "state": "slot_selection",
      "field": "slot",
      "selector": "[data-testid='calendar']",
      "source": "text",
      "pattern_ref": null,
      "primitive": "scheduling.slot",
      "multiple": false,
      "authority_source": "deterministic"
    },
    {
      "state": "details_form",
      "field": "details",
      "selector": "body",
      "source": "text",
      "pattern_ref": null,
      "primitive": "scheduling.details",
      "multiple": false,
      "authority_source": "deterministic"
    },
    {
      "state": "confirmed",
      "field": "confirmation",
      "selector": "body",
      "source": "text",
      "pattern_ref": "reference",
      "primitive": "scheduling.confirmation",
      "multiple": false,
      "authority_source": "deterministic"
    }
  ],
  "step_graph": [
    {
      "stage": "event_selection",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "event_selection",
      "on_unrecognized": "blocked",
      "boundary": "read_only"
    },
    {
      "stage": "slot_selection",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "slot_selection",
      "on_unrecognized": "blocked",
      "boundary": "prepare_only"
    },
    {
      "stage": "details_form",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "details_form",
      "on_unrecognized": "unknown",
      "boundary": "attendee_fields_only",
      "success_stage": "prepared",
      "live_boundary": "details_ready"
    },
    {
      "stage": "submitting",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "confirmed",
      "on_unrecognized": "unknown_final",
      "boundary": "single_final_submit"
    }
  ],
  "actions": [
    {
      "id": "appointment.observe.v1",
      "effect_class": "observation",
      "boundary": "read_only",
      "enabled": true,
      "requires_confirmation": false
    },
    {
      "id": "appointment.slot.select.v1",
      "effect_class": "reversible_preparation",
      "boundary": "prepare_only",
      "enabled": true,
      "requires_confirmation": false
    },
    {
      "id": "attendee.profile.disclose.v1",
      "effect_class": "personal_data_disclosure",
      "boundary": "attendee_fields_only",
      "enabled": true,
      "requires_confirmation": true
    },
    {
      "id": "appointment.schedule.submit.v1",
      "effect_class": "contractual_commitment",
      "boundary": "single_final_submit",
      "enabled": false,
      "requires_confirmation": true
    },
    {
      "id": "appointment.reconcile.v1",
      "effect_class": "reconciliation_observation",
      "boundary": "exact_effect_lookup",
      "enabled": false,
      "requires_confirmation": false
    }
  ],
  "action_bindings": [
    {
      "action_id": "appointment.slot.select.v1",
      "state": "slot_selection",
      "control": {
        "selector": "button[data-start-time]",
        "label_pattern_ref": "slot_control",
        "element_type": "button"
      },
      "cross_checks": [
        "slot_identity",
        "slot_price"
      ]
    },
    {
      "action_id": "attendee.profile.disclose.v1",
      "state": "details_form",
      "control": {
        "selector": "input[name='name']",
        "label_pattern_ref": "details_title",
        "element_type": "input"
      },
      "cross_checks": [
        "slot_identity",
        "slot_price",
        "attendee_fields"
      ]
    },
    {
      "action_id": "appointment.schedule.submit.v1",
      "state": "details_form",
      "control": {
        "selector": "button[type='submit']",
        "label_pattern_ref": "submit_control",
        "element_type": "button"
      },
      "cross_checks": [
        "slot_identity",
        "slot_duration",
        "slot_price",
        "slot_timezone"
      ]
    }
  ],
  "cross_checks": [
    {
      "id": "slot_identity",
      "kind": "datetime_visible",
      "state": "details_form",
      "fact": "surfaceText",
      "contract_field": "requestedStart",
      "timezone_field": "timezone",
      "authority_role": "identity"
    },
    {
      "id": "slot_duration",
      "kind": "duration_visible",
      "state": "details_form",
      "fact": "surfaceText",
      "contract_field": "durationMinutes",
      "authority_role": "identity"
    },
    {
      "id": "slot_timezone",
      "kind": "timezone_visible",
      "state": "details_form",
      "fact": "surfaceText",
      "contract_field": "timezone",
      "datetime_field": "requestedStart",
      "authority_role": "identity"
    },
    {
      "id": "slot_price",
      "kind": "pattern",
      "state": "details_form",
      "fact": "surfaceText",
      "contract_field": "maxTotal",
      "pattern_ref": "free_price",
      "expected_value": 0,
      "authority_role": "money"
    },
    {
      "id": "attendee_fields",
      "kind": "field_set",
      "state": "details_form",
      "fact": "fields",
      "contract_field": "disclosure.fields",
      "authority_role": "fields"
    },
    {
      "id": "confirmed_slot_identity",
      "kind": "datetime_visible",
      "state": "confirmed",
      "fact": "surfaceText",
      "contract_field": "requestedStart",
      "timezone_field": "timezone",
      "authority_role": "identity"
    },
    {
      "id": "confirmed_timezone",
      "kind": "timezone_visible",
      "state": "confirmed",
      "fact": "surfaceText",
      "contract_field": "timezone",
      "datetime_field": "requestedStart",
      "authority_role": "identity"
    }
  ],
  "disclosure": {
    "origin": "https://calendly.com",
    "purpose": "calendly.com/appointment.schedule.v1/attendee_details",
    "fields": [
      "name",
      "email"
    ],
    "controls": [
      {
        "field": "name",
        "selector": "input[name='name']"
      },
      {
        "field": "email",
        "selector": "input[type='email']"
      }
    ]
  },
  "receipt": {
    "live_boundaries": [
      "event_selected",
      "slot_selected",
      "details_ready",
      "appointment_confirmed"
    ],
    "outcome_evidence_fields": [
      "providerPath",
      "state",
      "reasons",
      "facts"
    ],
    "success_proof": [
      "event_reference",
      "exact_start",
      "exact_timezone",
      "free_price"
    ]
  },
  "blocked_page_patterns": [
    "verify you are human",
    "access denied",
    "sign in to continue"
  ],
  "guards": [
    "stop_before_submit",
    "stop_on_slot_drift",
    "stop_on_timezone_drift",
    "stop_on_price_drift",
    "reconcile_before_retry",
    "user_presence_required"
  ],
  "brokers": [
    "profile",
    "commitment",
    "reconciliation"
  ],
  "proof": {
    "preparation": [
      "exact_start",
      "exact_timezone",
      "free_price"
    ],
    "success": [
      "event_reference",
      "exact_start",
      "exact_timezone"
    ],
    "success_cross_checks": [
      "confirmed_slot_identity",
      "confirmed_timezone"
    ],
    "attended": {
      "details_state": "details_form",
      "confirmed_state": "confirmed",
      "provider_reference_field": "confirmation"
    }
  },
  "servicing": [
    "appointment_status_observation"
  ],
  "unknowns": [
    "attended self-owned event required before final-submit action enablement"
  ],
  "reconciliation": {
    "method": "event_reference_lookup",
    "query_method": "event_reference_lookup",
    "servicing_method": "event_reference_lookup"
  },
  "hard_constraints": {
    "free": true,
    "exactTimezone": true,
    "exactStart": true
  }
});
  const manifest = Object.freeze(globalScope.WindowSitePackCore.toManifest(pack, {
    interpreter: "generic",
    packPath: "packs/calendly.com/appointment.schedule.v1/pack.json",
  }));
  globalScope.WindowCalendlyPack = pack;
  globalScope.WindowCalendlyCapabilityManifest = manifest;
  globalScope.WindowActiveCapabilityManifest = manifest;
})(typeof self === "undefined" ? globalThis : self);

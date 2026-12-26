(function installBookingPackProjection(globalScope) {
  "use strict";

  const pack = Object.freeze({
  "pack_version": "1.0",
  "provider": "booking.com",
  "capability": "hotel.search_and_book.v1",
  "vertical": "lodging",
  "vertical_config": {
    "checkout_path": "/book.html",
    "required_fields": [
      "givenName",
      "familyName",
      "email",
      "phone",
      "countryCode"
    ],
    "patterns": {
      "guestTitle": "your details|guest details|enter your details",
      "finalTitle": "final details|review|complete (?:your )?booking|your booking",
      "continuationControl": "next|final details|continue|review",
      "finalControl": "complete booking|book now|confirm (?:booking|reservation)|reserve now",
      "confirmationText": "booking (?:is )?confirmed|reservation (?:is )?confirmed|confirmation",
      "taxOrFee": "tax|fee|additional charges",
      "freeCancellation": "free cancellation",
      "roomKind": "room|studio|suite|bed",
      "propertyCount": "[^\\n]+:\\s*([\\d,]+)\\s+properties found",
      "ratePolicy": "Price|taxes and fees|free cancellation|prepayment",
      "currencyAmount": "(?:₹|\\bINR\\b|\\bRs\\.?)\\s*[\\d,]+",
      "checkoutBoundary": "reserve",
      "propertyPath": "^/hotel/",
      "guestCheckoutControl": "^i['’]ll reserve$",
      "reference": "(?:confirmation|booking|reservation)\\s*(?:number|reference|ref(?:erence)?\\.?|id)?\\s*[:#-]\\s*([A-Z0-9-]{6,32})",
      "domesticPhone": "^\\+91\\d{10}$",
      "propertyLinkPath": "^/hotel/[^/]+/[^/]+\\.html$",
      "noAvailability": "no properties found|no availability|we couldn['’]t find any results|try different dates",
      "providerError": "something went wrong|technical error|page (?:isn['’]t|is not) available"
    },
    "selectors": {
      "searchCard": "[data-testid='property-card']",
      "searchCardCandidates": "[data-testid='property-card'], [data-testid='property-card-container']",
      "propertyLinkFallback": "a[href*='/hotel/']",
      "availabilityRateInformation": "[data-testid='availability-rate-information']",
      "title": "[data-testid='title']",
      "titleLink": "[data-testid='title-link']",
      "ratingStars": "[data-testid='rating-stars']",
      "reviewScore": "[data-testid='review-score']",
      "addressLink": "[data-testid='address-link']",
      "price": "[data-testid='price-and-discounted-price']",
      "taxes": "[data-testid='taxes-and-charges']",
      "rateSelector": "[data-testid='select-room-trigger']",
      "rateRowById": "[data-block-id='{rateId}']",
      "roomOption": "option[value='{rooms}']",
      "rateSelectorById": "[data-testid='select-room-trigger'][data-block-id='{rateId}']",
      "submitControls": "button[type='submit'], input[type='submit']",
      "propertyHeading": "h2",
      "pageHeading": "h1",
      "hiddenAncestor": "[hidden], .u-hidden, [aria-hidden='true']",
      "rateRow": "tr",
      "givenName": "input[name='firstname'], input[autocomplete='given-name']",
      "familyName": "input[name='lastname'], input[autocomplete='family-name']",
      "email": "input[name='email'], input[type='email'], input[autocomplete='email']",
      "phone": "input[name='phone'], input[name='phoneNumber'], input[type='tel'], input[autocomplete='tel']",
      "countryPresent": "select[name='cc1'], select[name='country'], select[autocomplete='country'], [data-testid='phone-country-picker'], button[aria-label*='country code' i]",
      "countryFill": "select[name='cc1'], select[name='country'], select[autocomplete='country']",
      "phoneCountry": "select[name='countryCode']",
      "checkoutReady": "input[name='firstname'], input[autocomplete='given-name'], button[type='submit'], input[type='submit']",
      "confirmationCandidates": "[data-testid*='confirmation' i], [data-testid*='booking-number' i], [data-testid*='reservation-number' i]",
      "body": "body"
    },
    "attributes": {
      "rateId": "data-block-id",
      "roomDescription": "aria-describedby",
      "accessibleLabel": "aria-label",
      "formAction": "action"
    },
    "phone_transform": {
      "country_code": "IN",
      "international_prefix": "+91"
    }
  },
  "adapter_version": "1.2.0",
  "promotion": {
    "level": "supervised",
    "reason": "Recorded-fixture and attended execution require exact action-time confirmation.",
    "tests_required": [
      "pack_validation",
      "fixture_parity",
      "drift_recovery",
      "worker_restart"
    ]
  },
  "scope": {
    "allowed_origins": [
      "https://booking.com",
      "https://*.booking.com"
    ],
    "entry_urls": [
      "https://www.booking.com/searchresults.html"
    ],
    "region": "IN",
    "channel": "web"
  },
  "purposes": {
    "profile": "booking.com/hotel.search_and_book.v1",
    "guest_details": "booking.com/hotel.search_and_book.v1/guest_details"
  },
  "limits": {
    "max_search_pages": 3,
    "max_rooms": 3,
    "max_nights": 30,
    "currencies": [
      "INR"
    ]
  },
  "url_templates": [
    {
      "id": "search",
      "base_url": "https://www.booking.com/searchresults.html",
      "parameters": [
        {
          "query": "ss",
          "source": "destination"
        },
        {
          "query": "checkin",
          "source": "checkIn"
        },
        {
          "query": "checkout",
          "source": "checkOut"
        },
        {
          "query": "group_adults",
          "source": "adults"
        },
        {
          "query": "no_rooms",
          "source": "rooms"
        },
        {
          "query": "group_children",
          "source": "constant",
          "constant": "0"
        },
        {
          "query": "selected_currency",
          "source": "currency"
        },
        {
          "query": "offset",
          "source": "offset",
          "omit_when_zero": true
        }
      ],
      "filter_parameter": "nflt",
      "filter_rules": [
        {
          "kind": "constant",
          "value": "ht_id=204"
        },
        {
          "kind": "boolean",
          "field": "requireFreeCancellation",
          "value": "fc=2"
        },
        {
          "kind": "boolean",
          "field": "requireBreakfast",
          "value": "mealplan=1"
        },
        {
          "kind": "range",
          "field": "minStars",
          "minimum": 1,
          "maximum": 5,
          "value": "class={value}"
        },
        {
          "kind": "threshold",
          "field": "minRating",
          "value": "review_score={value}",
          "thresholds": [
            {
              "minimum": 9,
              "value": 90
            },
            {
              "minimum": 8,
              "value": 80
            }
          ]
        },
        {
          "kind": "lookup",
          "field": "area",
          "value": "{value}",
          "lookup": {
            "shinjuku": "di=3054",
            "shinjuku area": "di=3054",
            "shinjuku ward": "di=316"
          }
        }
      ]
    }
  ],
  "state_recognizers": [
    {
      "state": "search_results",
      "snapshot_kind": "search",
      "predicates": [
        {
          "kind": "selector_exists",
          "selector": "[data-testid='property-card']"
        },
        {
          "kind": "url_path",
          "pattern_ref": "search_path"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "annotate"
    },
    {
      "state": "property_rates",
      "snapshot_kind": "property",
      "predicates": [
        {
          "kind": "selector_exists",
          "selector": "[data-testid='select-room-trigger']"
        },
        {
          "kind": "url_path",
          "pattern_ref": "property_path"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "annotate"
    },
    {
      "state": "guest_details",
      "snapshot_kind": "checkout",
      "predicates": [
        {
          "kind": "url_path",
          "pattern_ref": "checkout_path"
        },
        {
          "kind": "title_matches",
          "pattern_ref": "guest_title"
        },
        {
          "kind": "field_present",
          "selector": "input[name='firstname'], input[autocomplete='given-name']",
          "field": "givenName"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "pause"
    },
    {
      "state": "final_review",
      "snapshot_kind": "checkout",
      "predicates": [
        {
          "kind": "url_path",
          "pattern_ref": "checkout_path"
        },
        {
          "kind": "title_matches",
          "pattern_ref": "final_title"
        },
        {
          "kind": "selector_exists",
          "selector": "button[type='submit'], input[type='submit']"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "pause"
    },
    {
      "state": "reservation_result",
      "snapshot_kind": "reservation_result",
      "predicates": [
        {
          "kind": "text_matches",
          "pattern_ref": "confirmation_text"
        },
        {
          "kind": "selector_exists",
          "selector": "[data-testid*='confirmation' i], [data-testid*='booking-number' i], [data-testid*='reservation-number' i]"
        }
      ],
      "confidence": 0.99,
      "llm_fallback": "pause"
    }
  ],
  "pattern_library": {
    "search_path": "^/searchresults\\.html$",
    "property_path": "^/hotel/",
    "checkout_path": "^/book\\.html$",
    "guest_title": "your details|guest details|enter your details",
    "final_title": "final details|review|complete (?:your )?booking|your booking",
    "confirmation_text": "booking (?:is )?confirmed|reservation (?:is )?confirmed|confirmation",
    "localized_money": "(?:₹|\\bINR\\b|\\bRs\\.?)\\s*([\\d,]+(?:\\.\\d{1,2})?)",
    "percentage_exclusions": "(\\d+(?:\\.\\d+)?)\\s*%\\s*(?:VAT|tax|service charge|fee)",
    "reserve_control": "^i['’]ll reserve$|reserve",
    "continue_control": "next|final details|continue|review",
    "final_control": "complete booking|book now|confirm (?:booking|reservation)|reserve now",
    "reference": "(?:confirmation|booking|reservation)\\s*(?:number|reference|ref(?:erence)?\\.?|id)?\\s*[:#-]\\s*([A-Z0-9-]{6,32})"
  },
  "extraction": [
    {
      "state": "search_results",
      "field": "cards",
      "selector": "[data-testid='property-card']",
      "source": "text",
      "pattern_ref": null,
      "primitive": "lodging.search_card",
      "multiple": true,
      "authority_source": "deterministic"
    },
    {
      "state": "property_rates",
      "field": "rate_options",
      "selector": "[data-testid='select-room-trigger']",
      "source": "text",
      "pattern_ref": "localized_money",
      "primitive": "lodging.rate_with_exclusions",
      "multiple": true,
      "authority_source": "deterministic"
    },
    {
      "state": "guest_details",
      "field": "checkout_body",
      "selector": "body",
      "source": "text",
      "pattern_ref": "localized_money",
      "primitive": "lodging.checkout_context",
      "multiple": false,
      "authority_source": "deterministic"
    },
    {
      "state": "final_review",
      "field": "final_control",
      "selector": "button[type='submit'], input[type='submit']",
      "source": "text",
      "pattern_ref": "final_control",
      "primitive": "lodging.final_review",
      "multiple": false,
      "authority_source": "deterministic"
    },
    {
      "state": "reservation_result",
      "field": "provider_reference",
      "selector": "body",
      "source": "text",
      "pattern_ref": "reference",
      "primitive": "lodging.reservation_result",
      "multiple": false,
      "authority_source": "deterministic"
    }
  ],
  "step_graph": [
    {
      "stage": "search",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "search_results",
      "on_unrecognized": "blocked",
      "boundary": "read_only"
    },
    {
      "stage": "property",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "property_rates",
      "on_unrecognized": "blocked",
      "boundary": "read_only"
    },
    {
      "stage": "preparing",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "property_rates",
      "on_unrecognized": "blocked",
      "boundary": "prepare_only"
    },
    {
      "stage": "checkout_navigating",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "guest_details",
      "on_unrecognized": "unknown",
      "boundary": "checkout_navigation_only"
    },
    {
      "stage": "final_review",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "final_review",
      "on_unrecognized": "unknown",
      "boundary": "guest_fields_only"
    },
    {
      "stage": "disclosing",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "final_review",
      "on_unrecognized": "unknown",
      "boundary": "guest_fields_only"
    },
    {
      "stage": "reservation_revalidating",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "final_review",
      "on_unrecognized": "armed",
      "boundary": "single_final_submit"
    },
    {
      "stage": "reservation_submitting",
      "command": "WINDOW_OBSERVE_STATE",
      "expected_state": "reservation_result",
      "on_unrecognized": "unknown_final",
      "boundary": "single_final_submit"
    }
  ],
  "actions": [
    {
      "id": "hotel.search.observe.v1",
      "effect_class": "observation",
      "boundary": "read_only",
      "enabled": true,
      "requires_confirmation": false
    },
    {
      "id": "hotel.rate.select.v1",
      "effect_class": "reversible_preparation",
      "boundary": "prepare_only",
      "enabled": true,
      "requires_confirmation": false
    },
    {
      "id": "booking.com/guest_checkout.enter.v1",
      "effect_class": "possible_inventory_hold",
      "boundary": "checkout_navigation_only",
      "enabled": true,
      "requires_confirmation": true
    },
    {
      "id": "guest_profile.disclose.v1",
      "effect_class": "personal_data_disclosure",
      "boundary": "guest_fields_only",
      "enabled": true,
      "requires_confirmation": true,
      "placeholder_only": false
    },
    {
      "id": "payment.instrument.resolve.v1",
      "effect_class": "payment_instrument",
      "boundary": "architecture_fixture_only",
      "enabled": false,
      "requires_confirmation": true
    },
    {
      "id": "hotel.reservation.submit.v1",
      "effect_class": "contractual_commitment",
      "boundary": "single_final_submit",
      "enabled": true,
      "requires_confirmation": true
    },
    {
      "id": "hotel.reservation.reconcile.v1",
      "effect_class": "reconciliation_observation",
      "boundary": "exact_effect_lookup",
      "enabled": false,
      "requires_confirmation": false
    },
    {
      "id": "hotel.reservation.service.observe.v1",
      "effect_class": "servicing_observation",
      "boundary": "exact_reservation_status",
      "enabled": false,
      "requires_confirmation": false
    }
  ],
  "action_bindings": [
    {
      "action_id": "hotel.rate.select.v1",
      "state": "property_rates",
      "control": {
        "selector": "[data-testid='select-room-trigger']",
        "label_pattern_ref": "localized_money",
        "element_type": "select"
      },
      "cross_checks": [
        "rate_identity",
        "rate_total"
      ]
    },
    {
      "action_id": "booking.com/guest_checkout.enter.v1",
      "state": "property_rates",
      "control": {
        "selector": "button[type='submit']",
        "label_pattern_ref": "reserve_control",
        "element_type": "button"
      },
      "cross_checks": [
        "rate_identity",
        "rate_total"
      ]
    },
    {
      "action_id": "guest_profile.disclose.v1",
      "state": "guest_details",
      "control": {
        "selector": "input[name='firstname'], input[autocomplete='given-name']",
        "label_pattern_ref": "guest_title",
        "element_type": "input"
      },
      "cross_checks": [
        "property_identity",
        "checkout_total",
        "guest_field_set"
      ]
    },
    {
      "action_id": "hotel.reservation.submit.v1",
      "state": "final_review",
      "control": {
        "selector": "button[type='submit'], input[type='submit']",
        "label_pattern_ref": "final_control",
        "element_type": "button"
      },
      "cross_checks": [
        "property_identity",
        "checkout_total",
        "liability_terms"
      ]
    }
  ],
  "cross_checks": [
    {
      "id": "rate_identity",
      "kind": "identity",
      "state": "property_rates",
      "fact": "rateId",
      "contract_field": "selectedRate.rateId"
    },
    {
      "id": "rate_total",
      "kind": "money",
      "state": "property_rates",
      "fact": "totalPrice",
      "contract_field": "selectedRate.totalPrice"
    },
    {
      "id": "property_identity",
      "kind": "identity",
      "state": "guest_details",
      "fact": "propertyName",
      "contract_field": "selected.name"
    },
    {
      "id": "checkout_total",
      "kind": "money",
      "state": "guest_details",
      "fact": "totalPrice",
      "contract_field": "selectedRate.totalPrice"
    },
    {
      "id": "guest_field_set",
      "kind": "field_set",
      "state": "guest_details",
      "fact": "fields",
      "contract_field": "disclosure.fields"
    },
    {
      "id": "liability_terms",
      "kind": "terms",
      "state": "final_review",
      "fact": "cancellationPolicyText",
      "contract_field": "finalReview.cancellationPolicyText"
    }
  ],
  "disclosure": {
    "origin": "https://www.booking.com",
    "purpose": "booking.com/hotel.search_and_book.v1/guest_details",
    "fields": [
      "givenName",
      "familyName",
      "email",
      "phone",
      "countryCode"
    ]
  },
  "receipt": {
    "live_boundaries": [
      "property_rate_selected",
      "guest_checkout_ready",
      "armed",
      "reservation_confirmed"
    ],
    "outcome_evidence_fields": [
      "providerPath",
      "state",
      "reasons",
      "facts"
    ],
    "success_proof": [
      "reservation_reference",
      "exact_property",
      "exact_dates",
      "exact_all_in_amount"
    ]
  },
  "blocked_page_patterns": [
    "verify you are human",
    "unusual traffic",
    "access denied",
    "sign in to continue"
  ],
  "guards": [
    "stop_before_payment",
    "stop_on_terms_drift",
    "stop_on_price_drift",
    "stop_on_unknown_effect",
    "reconcile_before_retry",
    "user_presence_required",
    "provider_permission_required"
  ],
  "brokers": [
    "profile",
    "communication",
    "commitment",
    "reconciliation",
    "servicing"
  ],
  "proof": {
    "preparation": [
      "property_url",
      "rate_id",
      "exact_all_in_amount",
      "selected_room_quantity"
    ],
    "success": [
      "reservation_reference",
      "exact_property",
      "exact_dates",
      "exact_all_in_amount"
    ]
  },
  "servicing": [
    "reservation_status_observation"
  ],
  "unknowns": [],
  "reconciliation": {
    "method": "browser_confirmation_or_run_bound_email",
    "query_method": "booking_reference_lookup",
    "servicing_method": "booking_reference_lookup"
  },
  "hard_constraints": {
    "freeCancellation": true,
    "paymentTiming": "pay_at_property",
    "prepaymentAllowed": false
  },
  "driver": {
    "dismiss_control_patterns": [
      "reject all",
      "decline",
      "only necessary",
      "accept"
    ]
  }
});
  const manifest = Object.freeze(globalScope.WindowSitePackCore.toManifest(pack, {
    interpreter: "legacy_adapter",
    packPath: "packs/booking.com/hotel.search_and_book.v1/pack.json",
  }));
  globalScope.WindowBookingPack = pack;
  globalScope.WindowBookingCapabilityManifest = manifest;
  globalScope.WindowActiveCapabilityManifest = manifest;
})(typeof self === "undefined" ? globalThis : self);

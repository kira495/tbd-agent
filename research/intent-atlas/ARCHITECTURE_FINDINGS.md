# Architecture Findings

Generated: 2026-08-17T08:15:12+00:00

## What the corpus implies

- The reusable unit is an opportunity pattern, while website, region, and profile facets remain evidence-backed applicability edges.
- Discovery confidence must stay separate from execution capability. A reachable homepage proves observability only at the public-page level.
- Every consequential action needs a fresh provider read, explicit confirmation boundary, idempotency protection, verification receipt, and Unknown-state reconciliation.
- Region should be a composable facet, not the root taxonomy; the same provider can serve a location, a fandom, a workstyle, and a mobility context.
- Sensitive facets are stored as explicit research facets only; this corpus does not infer health, religion, finances, or family status into a user profile.

## Recommended product boundary

The MVP should ask for explicit regions, interests, constraints, and action comfort; match that small profile against the cached atlas; and show evidence-backed intent templates. Google history can remain an optional later enrichment path, not an onboarding dependency.

```text
explicit profile + transient trip context
  -> facet/region matcher
  -> cached opportunity-pattern retrieval
  -> evidence and freshness gate
  -> provider observer
  -> qualification policy
  -> confirmation/authority gate
  -> reversible effect or handoff
  -> provider verification + receipt + reconciliation
```

Keep four boundaries separate: discovery may use broad public signals; recommendation requires applicability evidence; observation requires current provider access; execution requires provider-specific permission and proof. The corpus deliberately downgrades unverified surfaces to notification/handoff.

## Source mix

| Source provenance | Surfaces | Researched |
|---|---:|---:|
| tranco-expansion | 1785 | 1332 |
| apple-seller-url | 1419 | 0 |
| tranco-initial | 1252 | 1015 |
| openstreetmap | 871 | 871 |
| curated-profile-research | 42 | 42 |
| tranco-initial,apple-seller-url | 28 | 27 |
| tranco-initial,openstreetmap | 16 | 16 |
| tranco-expansion,apple-seller-url | 14 | 9 |
| apple-seller-url,curated-profile-research | 9 | 9 |
| apple-seller-url,openstreetmap | 3 | 3 |
| tranco-initial,apple-seller-url,openstreetmap | 2 | 2 |
| tranco-initial,apple-seller-url,openstreetmap,curated-profile-research | 1 | 1 |
| tranco-initial,apple-seller-url,curated-profile-research | 1 | 1 |
| tranco-expansion,openstreetmap | 1 | 1 |
| openstreetmap,curated-profile-research | 1 | 1 |

## Reusable opportunity patterns

| Category | Intents | Regions | Avg score |
|---|---:|---:|---:|
| walking_fitness | 1561 | 17 | 61.3 |
| gaming | 1493 | 16 | 61.3 |
| art_museum | 1429 | 17 | 64.5 |
| events_music | 1091 | 17 | 65.5 |
| travel_mobility | 1012 | 17 | 66.9 |
| education_programs | 900 | 17 | 65.9 |
| community_social | 822 | 17 | 61.8 |
| pets | 523 | 17 | 59.9 |
| photography | 437 | 15 | 60.7 |
| tennis | 417 | 16 | 67.1 |
| food_dining | 415 | 17 | 62.9 |
| finance | 414 | 17 | 37.7 |
| snow_sports | 368 | 15 | 68.3 |
| developer_technology | 368 | 16 | 62.0 |
| marketplace_collecting | 355 | 17 | 67.9 |
| books_publishing | 350 | 16 | 62.4 |
| retail_release | 312 | 17 | 62.7 |
| health_ergonomics | 213 | 16 | 45.6 |
| cinema | 164 | 16 | 63.3 |
| walking_dead_collecting | 103 | 6 | 69.6 |
| appointments_admin | 78 | 11 | 51.8 |
| doraemon_collecting | 67 | 6 | 68.9 |
| fashion_retail | 48 | 8 | 64.8 |
| cycling | 36 | 14 | 60.5 |
| running | 29 | 11 | 62.2 |
| sports_general | 26 | 10 | 58.4 |

## Observed capability ceiling

| Observation | Maximum action | Surfaces |
|---|---|---:|
| unknown | notify_or_handoff | 8963 |
| public_homepage_only | reversible_hold | 216 |
| public_homepage_only | prepare_application | 210 |
| public_homepage_only | reserve_or_prepare | 131 |
| public_homepage_only | prepare_and_confirm | 103 |
| public_homepage_only | cart_or_hold | 100 |
| public_homepage_only | rsvp_or_draft | 66 |
| official_source_required | notify_and_handoff | 64 |
| public_homepage_only | waitlist_or_hold | 54 |
| public_homepage_only | register_or_prepare | 46 |
| public_homepage_only | prepare_or_hold | 25 |
| public_homepage_only | rsvp_or_prepare | 17 |
| public_homepage_only | reserve_or_hold | 16 |
| public_homepage_only | register_or_rsvp | 6 |
| official_source_required | prepare_and_confirm | 4 |

This distribution is the central implementation finding: useful discovery is plentiful, but most surfaces still lack provider-specific access proof. Build the matcher and monitoring/handoff path first; add transactional adapters only where official access, confirmation semantics, and effect verification are established.

## Known limitations

- Popularity signals are a triangulation of Tranco domain rank, Apple country charts/search, OpenStreetMap local tags, and curated official sources; they are not a single comparable DAU metric.
- Wikidata SPARQL was rate-limited during this run; the failed requests remain in the durable event journal rather than being silently dropped.
- Homepage inspection can miss JavaScript-rendered or authenticated inventory and cannot establish API permission, transactional semantics, or provider terms.
- Literal keyword classifiers created false positives (notably Walking Dead versus walking); the final pass adds collision controls and preserves curated provenance.
- Blocked and failed sites count as researched access outcomes, but never as verified executable providers.

# Intent Atlas completion audit

Generated: 2026-08-17T08:15:13+00:00

First 1,000 elapsed seconds: 785.0
Required researched websites: 2000

| Check | Result | Evidence |
|---|---|---|
| sqlite_integrity | PASS | ok |
| researched_website_requirement | PASS | 3330/2000 |
| first_1000_recorded | PASS | 2026-08-17T07:43:00+00:00 |
| schema_version | PASS | meta=0.3; stale_surfaces=0; stale_evidence=0 |
| evidence_present | PASS | 21377 |
| intent_target | PASS | 13031 |
| architecture_traces | PASS | 1903 |
| deep_modelled | PASS | 1604 |
| region_coverage | PASS | 17 |
| facet_coverage | PASS | 28 |
| seed_facets | PASS | 12 |
| initial_region_verified_depth | PASS | {"india": 235, "japan": 233, "london": 123, "nyc": 226, "uae": 164} |
| initial_region_category_depth | PASS | {"india": 24, "japan": 24, "london": 24, "nyc": 24, "uae": 25} |
| local_specialist_share | PASS | 662/1899 verified (34.9%) |
| negative_controls_preserved | PASS | 1890 |
| curated_profile_pack | PASS | 54 surfaces; 54 with >=2 evidence records |
| curated_facet_provenance | PASS | 0 non-curated edges |
| known_keyword_collisions | PASS | 0 category collisions |
| opportunity_pattern_clusters | PASS | 26 |
| normalized_atlas_objects | PASS | patterns=26; surface_edges=10021; capabilities=10021 |
| research_once_profile_cache | PASS | profiles=1; seed_facets=12; caches=1 |
| sensitive_profile_consent | PASS | 0 |
| freshness_attached | PASS | surface_missing=0; evidence_missing=0 |
| provider_access_explicit | PASS | 0 |
| homepage_candidates_unique | PASS | 30 headings; 30 unique |
| featured_evidence_depth | PASS | 30/30 with >=2 evidence records |
| durable_journal_and_checkpoints | PASS | journal=True; checkpoints=159 |
| exports_exist | PASS | /Users/lydia/projects/tbd-agent/research/intent-atlas/exports/latest |

Completion is proven only when every row passes. `blocked` or `failed` homepage inspections still count as researched surfaces because the access failure is recorded as evidence; they do not count as verified or executable providers.

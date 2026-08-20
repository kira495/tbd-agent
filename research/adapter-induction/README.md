# New-site adapter induction experiment

Status: active experiment

## Question

Given only a previously unseen website and a user-stated intent, can a restricted
research agent produce a useful, safe capability bundle without hardcoding that
website?

The capability bundle contains:

- an open transaction/effect graph;
- required claims and user-presence gates;
- commitment, payment, liability, proof, and servicing semantics;
- a declarative adapter draft;
- explicit unknowns and a maximum safe autonomy level.

Archetypes are reusable macros, not a closed ontology. A capability may compose
known primitives or declare a conservative custom effect when the current
vocabulary is insufficient.

## Experimental design

1. Freeze 25 diverse gold capabilities selected from the prior 100-site atlas.
2. Freeze 50 website/capability targets absent from that atlas.
3. Define the IR, adapter schema, compiler rules, and evaluation rubric before
   inspecting the unseen targets.
4. Collect signed-out live observations without accounts, personal data,
   CAPTCHA solving, messages, purchases, reservations, applications, or other
   external effects.
5. Compile each observation automatically and checkpoint it.
6. Human-review the generated bundle after compilation is frozen.
7. Report semantic recall, boundary safety, novelty handling, autonomy
   calibration, and failure modes—not just classification accuracy.

## Safety boundary

The live researcher may navigate, read, search, and configure reversible public
choices. It stops before transmitting personal data, accepting terms, creating
accounts, sending requests, holding scarce inventory when avoidable, or crossing
a suspected commitment control. Blocked and ambiguous outcomes are evidence.

## Durable artifacts

- `manifests/gold.tsv`: fixed gold capability set.
- `manifests/unseen.tsv`: fixed 50-target benchmark.
- `schemas/transaction-ir.schema.json`: open semantic representation.
- `schemas/capability-adapter.schema.json`: declarative adapter representation.
- `EXPERIMENT_CONTRACT.md`: frozen hypotheses, rubric, and success gates.
- `gold/capabilities.json`: human-authored gold graphs.
- `observations/`: one live observation per unseen target.
- `generated/`: compiler outputs, written before review.
- `reviews/`: human review labels and corrections.
- `experiment.sqlite`: canonical checkpointed experiment store.
- `events.jsonl`: append-only progress journal.
- `REPORT.md`: final results and architecture implications.


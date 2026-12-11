# Lean UI build docs

Working documents for the lean shell redesign (approved 2026-12-11). They live on
the `feat/lean-shell` branch while the work is in progress.

- `contract.md`: the binding build contract. Decisions (section 1), shared class
  recipes (2), the only seams between streams (3), stream ownership (4), merge
  order and integration steps (5), what every existing control maps to (6), risks
  (7), and what was not verified (8).
- `streams/<id>.md`: one spec per build stream. Each stream owns a disjoint set of
  files, so the streams are built in parallel and merge without conflicts.

Status: final. All nine specs are written and an adversarial check of the whole
contract was folded in (55 findings, all accepted). The streams are being built
on `lean/<id>` branches and are merged into this branch in the order of section 5.

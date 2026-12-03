/**
 * @aiclarity/shared — public barrel.
 *
 * Consumers import from the package name (`@aiclarity/shared`), never from
 * deep source paths (`../../shared/src/...`). Deep source imports drag this
 * package's source into the consumer's tsc program and force its rootDir up
 * to `packages/`, triggering TS6 "common source directory is '..'".
 */
export * from './canonical'; // includes getSpecBodyOnly (SPEC-017 FR-4)
export * from './rework'; // SPEC-017 M1 — reworkPct
export * from './trust-model'; // SPEC-017 Slice 6 — TrustChartModel + renderTrustChart
export * from './review-signals';
export * from './next-task';
export * from './spec-freshness'; // SPEC-134 FR-16 - stale / fresh / unknown
export * from './project-prefix'; // DR-053 — cross-project reference prefixes (#500)
export * from './contracts'; // DR-041 — Approvable union (#325)

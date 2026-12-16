/**
 * Output of the replay diff (IRIS-248 / IRIS-249).
 *
 * PROVISIONAL: this type exists so the diff has a published, versioned schema
 * and fixture contract before its producer ships. IRIS-249 owns the final
 * shape and must ship with `schemaVersion` stamped and a fixture under
 * tests/fixtures/replay-diffs/ from day one. Until then, edit it freely, but
 * through the normal schema workflow (`npm run schema:generate -- --note`).
 */
export interface ReplayDiff {
  /** Version of this document shape; see SCHEMA_VERSION. */
  schemaVersion: string;
  baseRunId: string;
  currentRunId: string;
  hasChanges: boolean;
  scenarios: ReplayScenarioDiff[];
}

export interface ReplayScenarioDiff {
  scenarioId: string;
  status: "unchanged" | "changed" | "new" | "removed";
  /** Tool names present only in the current replay. */
  toolsAdded: string[];
  /** Tool names present only in the baseline. */
  toolsRemoved: string[];
  reasons: string[];
}

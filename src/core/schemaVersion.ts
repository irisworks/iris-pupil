/**
 * Version of Pupil's published result/diff document shapes (see schemas/ and
 * the "Schema compatibility" rules in CLAUDE.md).
 *
 * Format is "<major>.<minor>". A new optional field bumps the minor; removing,
 * renaming or re-meaning a field bumps the major. Changing it is only valid
 * together with a note in schemas/schema-history.json — `npm run schema:generate
 * -- --note "..."` writes both, and `npm run schema:check` (CI) enforces it.
 *
 * This is NOT the npm package version: it moves only when a document shape does.
 */
export const SCHEMA_VERSION = "1.2";

/**
 * Files written before schemaVersion existed carry no stamp. They are read as
 * this version: the shape that was locked when versioning was introduced.
 */
export const LEGACY_SCHEMA_VERSION = "1.0";

export interface ParsedSchemaVersion {
  major: number;
  minor: number;
}

export function parseSchemaVersion(value: unknown): ParsedSchemaVersion | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+)\.(\d+)$/.exec(value);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

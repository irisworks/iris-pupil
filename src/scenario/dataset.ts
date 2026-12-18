import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { isRecord } from "../core/json.js";
import { PupilError } from "../core/types.js";

/** `dataset:` block on a scenario file. One scenario instance is generated per row. */
export const datasetSchema = z
  .object({
    path: z.string().min(1, "dataset.path is required"),
    format: z.enum(["csv", "jsonl"]).optional(),
    idColumn: z.string().min(1).optional(),
  })
  .strict();

export type DatasetSpec = z.infer<typeof datasetSchema>;
export type DatasetRow = Record<string, unknown>;

/** Guards against a dataset that would silently fan out into an enormous run. */
export const MAX_DATASET_ROWS = 10_000;
export const MAX_DATASET_BYTES = 50 * 1024 * 1024;

/** Keys of a scenario file that are never templated. */
const UNTEMPLATED_KEYS = new Set(["id", "dataset", "driver"]);
const PLACEHOLDER = /\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}/g;
const WHOLE_PLACEHOLDER = /^\{\{\s*([A-Za-z_][\w.-]*)\s*\}\}$/;

/**
 * RFC 4180 CSV: quoted fields, doubled quotes, newlines inside quotes, CRLF,
 * optional BOM. The first record is the header. Malformed quoting (a quote in
 * the middle of an unquoted field, or text after a closing quote) is an error,
 * not a guess. Fully blank lines are skipped, so a single-column file cannot
 * represent an empty value unless it is quoted (`""`). A row with a different cell
 * count than the header is an error, never silently padded or truncated.
 */
export function parseCsv(text: string, file?: string): DatasetRow[] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  let sawContent = false;
  let atFieldStart = true;
  let closedQuote = false;
  const malformed = (detail: string): PupilError =>
    new PupilError(`Invalid CSV in ${file ?? "dataset"}: ${detail}`, { file });

  const endField = () => {
    record.push(field);
    field = "";
    atFieldStart = true;
    closedQuote = false;
  };
  const endRecord = () => {
    endField();
    // A fully blank line carries no data (typically the trailing newline).
    if (!(record.length === 1 && record[0] === "" && !sawContent)) records.push(record);
    record = [];
    sawContent = false;
  };

  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      if (!atFieldStart) {
        throw malformed(
          closedQuote
            ? `unexpected quote after a closing quote in record ${records.length + 1}`
            : `stray quote inside an unquoted field in record ${records.length + 1}`,
        );
      }
      inQuotes = true;
      atFieldStart = false;
      sawContent = true;
    } else if (closedQuote && char !== "," && char !== "\n" && char !== "\r") {
      throw malformed(`text after a closing quote in record ${records.length + 1}`);
    } else if (char === ",") {
      sawContent = true;
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[i + 1] === "\n") i++;
      endRecord();
    } else {
      sawContent = true;
      atFieldStart = false;
      field += char;
    }
  }
  if (inQuotes) {
    throw new PupilError(`Invalid CSV in ${file ?? "dataset"}: unterminated quoted field`, {
      file,
    });
  }
  if (field !== "" || record.length > 0 || sawContent) endRecord();

  const [header, ...body] = records;
  if (header === undefined) return [];
  const names = header.map((name) => name.trim());
  if (names.some((name) => name === "")) {
    throw new PupilError(`Invalid CSV in ${file ?? "dataset"}: empty column name in header`, {
      file,
    });
  }
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) {
    throw new PupilError(`Invalid CSV in ${file ?? "dataset"}: duplicate column "${duplicate}"`, {
      file,
    });
  }
  return body.map((cells, index) => {
    if (cells.length !== names.length) {
      throw new PupilError(
        `Invalid CSV in ${file ?? "dataset"}: row ${index + 1} has ${cells.length} cells, header has ${names.length}`,
        { file },
      );
    }
    return Object.fromEntries(names.map((name, column) => [name, cells[column]]));
  });
}

/** One JSON object per non-blank line. */
export function parseJsonl(text: string, file?: string): DatasetRow[] {
  const rows: DatasetRow[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new PupilError(
        // The parser's own message can quote the offending text; keep dataset content out of errors.
        `Invalid JSONL in ${file ?? "dataset"}: line ${index + 1} is not valid JSON`,
        { file },
      );
    }
    if (!isRecord(value)) {
      throw new PupilError(
        `Invalid JSONL in ${file ?? "dataset"}: line ${index + 1} must be a JSON object`,
        { file },
      );
    }
    rows.push(value);
  });
  return rows;
}

function formatFor(spec: DatasetSpec, file: string): "csv" | "jsonl" {
  if (spec.format) return spec.format;
  const extension = extname(spec.path).toLowerCase();
  if (extension === ".csv") return "csv";
  if (extension === ".jsonl" || extension === ".ndjson") return "jsonl";
  throw new PupilError(
    `Cannot infer dataset format from "${spec.path}"; set dataset.format to csv or jsonl`,
    { file, path: "dataset.format" },
  );
}

export async function loadDatasetRows(
  spec: DatasetSpec,
  scenarioFile: string,
): Promise<DatasetRow[]> {
  const datasetFile = resolve(dirname(scenarioFile), spec.path);
  await assertDatasetInsideProject(datasetFile, scenarioFile, spec.path);
  let text: string;
  try {
    const { size } = await stat(datasetFile);
    if (size > MAX_DATASET_BYTES) {
      throw new PupilError(
        `Dataset ${datasetFile} is ${size} bytes; the limit is ${MAX_DATASET_BYTES}. Split it into several files.`,
        { file: scenarioFile, path: "dataset.path" },
      );
    }
    text = await readFile(datasetFile, "utf-8");
  } catch (error) {
    if (error instanceof PupilError) throw error;
    throw new PupilError(
      `Failed to read dataset ${datasetFile} (dataset.path of ${scenarioFile}): ${
        error instanceof Error ? error.message : String(error)
      }`,
      { file: scenarioFile, path: "dataset.path" },
    );
  }
  const rows =
    formatFor(spec, scenarioFile) === "csv"
      ? parseCsv(text, datasetFile)
      : parseJsonl(text, datasetFile);
  if (rows.length === 0) {
    throw new PupilError(`Dataset ${datasetFile} is empty: it has no rows`, {
      file: scenarioFile,
      path: "dataset.path",
    });
  }
  if (rows.length > MAX_DATASET_ROWS) {
    throw new PupilError(
      `Dataset ${datasetFile} has ${rows.length} rows; the limit is ${MAX_DATASET_ROWS} (every row is a full scenario run). Split it or sample it.`,
      { file: scenarioFile, path: "dataset.path" },
    );
  }
  return rows;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * A dataset must live under the scenario file's directory or the working
 * directory (the project root when run from it), after resolving symlinks, so a
 * scenario cannot read `/etc/passwd` or `~/.ssh/...` into prompts and errors.
 * A missing file is left for the read to report.
 */
async function assertDatasetInsideProject(
  datasetFile: string,
  scenarioFile: string,
  specPath: string,
): Promise<void> {
  let real: string;
  try {
    real = await realpath(datasetFile);
  } catch {
    return;
  }
  const roots = await Promise.all(
    [dirname(scenarioFile), process.cwd()].map((root) => realpath(root).catch(() => root)),
  );
  if (roots.some((root) => isInside(root, real))) return;
  throw new PupilError(
    `dataset.path "${specPath}" in ${scenarioFile} resolves outside the scenario directory and the working directory; move the dataset into the project`,
    { file: scenarioFile, path: "dataset.path" },
  );
}

function lookup(row: DatasetRow, column: string): unknown {
  if (Object.hasOwn(row, column)) return row[column];
  let current: unknown = row;
  for (const part of column.split(".")) {
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

function renderValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** Every `{{column}}` referenced anywhere in the templated parts of a scenario. */
export function referencedColumns(raw: Record<string, unknown>): Set<string> {
  const found = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(PLACEHOLDER)) found.add(match[1]);
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (isRecord(value)) {
      Object.values(value).forEach(visit);
    }
  };
  for (const [key, value] of Object.entries(raw)) {
    if (!UNTEMPLATED_KEYS.has(key)) visit(value);
  }
  return found;
}

function substitute(value: unknown, row: DatasetRow): unknown {
  if (typeof value === "string") {
    const whole = WHOLE_PLACEHOLDER.exec(value);
    // A value that is only a placeholder keeps its JSON type, so a numeric
    // column can feed a jsonpath `equals` without turning into a string.
    if (whole) return lookup(row, whole[1]);
    return value.replace(PLACEHOLDER, (_match, column: string) => renderValue(lookup(row, column)));
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, row));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, row)]));
  }
  return value;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

/**
 * Stable per-row key. With `idColumn`, that cell's value. Without, the first 8
 * hex chars of the SHA-256 of the row's canonical JSON, so reordering or
 * inserting rows never renames the others, while editing a row gives it a new
 * id (its baseline correctly starts over).
 */
export function rowKey(row: DatasetRow, idColumn: string | undefined): string {
  if (idColumn === undefined) {
    return createHash("sha256")
      .update(JSON.stringify(canonical(row)))
      .digest("hex")
      .slice(0, 8);
  }
  const value = lookup(row, idColumn);
  if (value === undefined || value === null || String(value).trim() === "") {
    throw new PupilError(`dataset.idColumn "${idColumn}" is missing or empty in a row`, {
      path: "dataset.idColumn",
    });
  }
  return String(value).trim();
}

/**
 * Turn one scenario file with a `dataset:` block into one raw scenario per row.
 * Throws on an empty dataset, a missing column, a duplicate id, or a template
 * that never references a column (every row would be the same scenario).
 */
export async function expandDataset(
  raw: Record<string, unknown>,
  scenarioFile: string,
): Promise<Record<string, unknown>[]> {
  const parsedSpec = datasetSchema.safeParse(raw.dataset);
  if (!parsedSpec.success) {
    const details = parsedSpec.error.issues
      .map((issue) =>
        `${scenarioFile}:dataset.${issue.path.join(".")}: ${issue.message}`.replace(".:", ":"),
      )
      .join("\n");
    throw new PupilError(`Invalid scenario in ${scenarioFile}\n${details}`, {
      file: scenarioFile,
      path: "dataset",
    });
  }
  const spec = parsedSpec.data;
  if (typeof raw.id !== "string" || raw.id === "") {
    throw new PupilError(
      `Invalid scenario in ${scenarioFile}\n${scenarioFile}:id: id is required`,
      {
        file: scenarioFile,
      },
    );
  }
  const baseId = raw.id;

  const columns = referencedColumns(raw);
  if (columns.size === 0) {
    throw new PupilError(
      `Scenario "${baseId}" in ${scenarioFile} declares a dataset but never references a {{column}}; every row would produce the same scenario`,
      { file: scenarioFile, path: "dataset" },
    );
  }

  const rows = await loadDatasetRows(spec, scenarioFile);
  const { dataset: _dataset, ...template } = raw;
  const firstRowById = new Map<string, number>();

  return rows.map((row, index) => {
    for (const column of columns) {
      const value = lookup(row, column);
      if (value === undefined || value === null) {
        throw new PupilError(
          `Dataset ${spec.path} row ${index + 1} has no column "${column}" (referenced as {{${column}}} in ${scenarioFile})`,
          { file: scenarioFile, path: "dataset" },
        );
      }
    }
    let key: string;
    try {
      key = rowKey(row, spec.idColumn);
    } catch (error) {
      if (error instanceof PupilError) {
        throw new PupilError(`Dataset ${spec.path} row ${index + 1}: ${error.message}`, {
          file: scenarioFile,
          path: "dataset.idColumn",
        });
      }
      throw error;
    }
    const id = `${baseId}/${key}`;
    const first = firstRowById.get(id);
    if (first !== undefined) {
      throw new PupilError(
        `Duplicate scenario id "${id}" in ${spec.path}: rows ${first} and ${index + 1}${
          spec.idColumn ? ` share ${spec.idColumn}` : " are identical"
        }`,
        { file: scenarioFile, path: "dataset" },
      );
    }
    firstRowById.set(id, index + 1);

    const expanded = Object.fromEntries(
      Object.entries(template).map(([name, value]) => [
        name,
        UNTEMPLATED_KEYS.has(name) ? value : substitute(value, row),
      ]),
    ) as Record<string, unknown>;
    const metadata = isRecord(expanded.metadata) ? expanded.metadata : {};
    return {
      ...expanded,
      id,
      metadata: { ...metadata, dataset: { path: spec.path, rowId: key } },
    };
  });
}

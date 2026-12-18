/**
 * Best-effort redaction of obvious secrets and PII from text that is about to be
 * written into a scenario file under version control. It is a safety net, not a
 * guarantee: the author must still read the file before committing it.
 */
export interface RedactionReport {
  readonly text: string;
  /** Replacements made, by kind. */
  readonly counts: Readonly<Record<string, number>>;
}

interface Rule {
  readonly kind: string;
  readonly pattern: RegExp;
  readonly replace?: (match: string, ...groups: string[]) => string | undefined;
}

const mark = (kind: string): string => `[REDACTED_${kind}]`;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

// Order matters: specific token shapes first, so a bearer token is not later
// half-matched as something else.
const RULES: readonly Rule[] = [
  {
    kind: "PRIVATE_KEY",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  },
  { kind: "JWT", pattern: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g },
  { kind: "TOKEN", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  {
    kind: "API_KEY",
    pattern:
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|pk-lf-[A-Za-z0-9-]{8,}|sk-lf-[A-Za-z0-9-]{8,})/g,
  },
  {
    // key=value / "key": "value" for names that say they are secrets.
    kind: "SECRET",
    pattern:
      /\b((?:api[_-]?key|secret|token|password|passwd|authorization)["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi,
    replace: (_match, prefix: string) => `${prefix}${mark("SECRET")}`,
  },
  {
    kind: "EMAIL",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g,
  },
  { kind: "SSN", pattern: /\b\d{3}-\d{2}-\d{4}\b/g },
  {
    kind: "CARD",
    pattern: /\b\d(?:[ -]?\d){12,18}\b/g,
    replace: (match) => (luhn(match.replace(/\D/g, "")) ? mark("CARD") : undefined),
  },
  {
    kind: "PHONE",
    pattern: /(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w])/g,
    replace: (match) => {
      const digits = match.replace(/\D/g, "").length;
      // Bare digit runs are order numbers and timestamps far more often than
      // phones; require a plus sign or separators.
      const looksLikePhone = match.startsWith("+") || /[\s().-]/.test(match);
      return digits >= 10 && digits <= 15 && looksLikePhone ? mark("PHONE") : undefined;
    },
  },
];

export function redactText(text: string): RedactionReport {
  const counts: Record<string, number> = {};
  let current = text;
  for (const rule of RULES) {
    current = current.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      const groups = rest.filter((item): item is string => typeof item === "string");
      const replacement = rule.replace ? rule.replace(match, ...groups) : mark(rule.kind);
      if (replacement === undefined) return match;
      counts[rule.kind] = (counts[rule.kind] ?? 0) + 1;
      return replacement;
    });
  }
  return { text: current, counts };
}

export function mergeCounts(
  into: Record<string, number>,
  counts: Readonly<Record<string, number>>,
): void {
  for (const [kind, count] of Object.entries(counts)) into[kind] = (into[kind] ?? 0) + count;
}

export function formatRedactionCounts(counts: Readonly<Record<string, number>>): string {
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  if (total === 0) return "no secrets or PII patterns matched";
  const parts = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => `${count} ${kind.toLowerCase()}`);
  return `${total} value${total === 1 ? "" : "s"} redacted (${parts.join(", ")})`;
}

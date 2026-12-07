import * as fs from "fs";

export type Row = Record<string, string>;

/** Minimal CSV reader for the generated files in data/ (comma-separated, optional quotes). */
export function parseCSV(filePath: string): Row[] {
  try {
    if (!fs.existsSync(filePath)) {
      console.error(`CSV file not found: ${filePath}`);
      return [];
    }
    const content = fs.readFileSync(filePath, "utf-8");
    const lines = content.trim().split("\n");
    if (lines.length < 2) return [];

    const headers = lines[0].split(",").map((h) => h.trim().replace(/^"|"$/g, ""));
    const results: Row[] = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;

      const values: string[] = [];
      let current = "";
      let inQuotes = false;
      for (let j = 0; j < line.length; j++) {
        const char = line[j];
        if (char === '"') {
          inQuotes = !inQuotes;
        } else if (char === "," && !inQuotes) {
          values.push(current.trim().replace(/^"|"$/g, ""));
          current = "";
        } else {
          current += char;
        }
      }
      values.push(current.trim().replace(/^"|"$/g, ""));

      const row: Row = {};
      headers.forEach((h, idx) => {
        row[h] = values[idx] || "";
      });
      results.push(row);
    }
    return results;
  } catch (error) {
    console.error(`Error parsing CSV ${filePath}:`, error);
    return [];
  }
}

/**
 * Reads one value of an IBGE/SIDRA series. The API sends numbers as strings and
 * uses symbols for special cases: "-" is a true zero, while "...", "..", "X"
 * mean the figure is unavailable or suppressed. Returns null for anything that
 * is not a real number, so callers never mistake missing data for zero.
 */
export function parseIbgeValue(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s === "-") return 0;
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Like parseIbgeValue, but throws naming the indicator when the value is missing. */
export function requireIbgeValue(raw: unknown, label: string): number {
  const n = parseIbgeValue(raw);
  if (n === null) {
    const got = raw === undefined ? "nada" : `"${String(raw)}"`;
    throw new Error(`a API do IBGE não retornou um valor numérico para ${label} (recebido: ${got}).`);
  }
  return n;
}

/** Lowercases, strips accents and collapses whitespace: "  Mãe  Luíza " -> "mae luiza". */
export function normalizeText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

export type BairroMatch =
  | { status: "found"; bairro: Row }
  | { status: "ambiguous"; candidates: Row[] }
  | { status: "not_found" };

/**
 * Finds a bairro by 10-digit code or by name (accent- and case-insensitive).
 * An exact name wins; otherwise a partial name is accepted only when it matches
 * a single bairro — several matches are reported as ambiguous, never guessed.
 */
export function resolveBairro(bairros: Row[], query: unknown): BairroMatch {
  if (typeof query === "number") query = String(query);
  if (typeof query !== "string") return { status: "not_found" };
  const q = normalizeText(query);
  if (q === "") return { status: "not_found" };

  const byCode = bairros.find((b) => b.codigo_bairro === q);
  if (byCode) return { status: "found", bairro: byCode };

  const exact = bairros.filter((b) => normalizeText(b.bairro) === q);
  if (exact.length === 1) return { status: "found", bairro: exact[0] };

  const partial = bairros.filter((b) => normalizeText(b.bairro).includes(q));
  if (partial.length === 1) return { status: "found", bairro: partial[0] };
  if (partial.length === 0) return { status: "not_found" };
  return {
    status: "ambiguous",
    candidates: [...partial].sort((a, b) => a.bairro.localeCompare(b.bairro, "pt-BR")),
  };
}

// Reading a list of realtors that Andrew pastes or uploads (a spreadsheet saved
// as CSV, a tab-separated copy from Excel or Numbers, or one name per line)
// into rows for People I work with. Pure: no server or browser APIs, so the
// page shows a preview and the server action checks the same rows again.

export type RealtorRow = {
  name: string;
  brokerage: string | null;
  email: string | null;
  cell: string | null;
  officePhone: string | null;
  website: string | null;
};

export type ParsedRealtor = RealtorRow & {
  /** The row's line in the list as Andrew sees it (1 = first line). */
  line: number;
  /** Something left out of this row, in plain words. */
  note: string | null;
};

export type SkippedRealtor = { line: number; name: string; reason: string };

export type ParsedRealtorList = {
  rows: ParsedRealtor[];
  skipped: SkippedRealtor[];
  /** The first line was column names. */
  hadHeader: boolean;
  /** Rows past MAX_IMPORT_ROWS were left out. */
  truncated: boolean;
};

export const MAX_IMPORT_ROWS = 1000;
const MAX_TEXT = 200;
const MAX_PHONE = 60;

type Field = keyof RealtorRow | "first" | "last";

// Column names, compared lower case with everything but letters removed.
const HEADER_ALIASES: Record<string, Field> = {
  name: "name", fullname: "name", agent: "name", agentname: "name", realtor: "name",
  realtorname: "name", contact: "name", contactname: "name",
  first: "first", firstname: "first", givenname: "first",
  last: "last", lastname: "last", surname: "last", familyname: "last",
  brokerage: "brokerage", brokeragename: "brokerage", company: "brokerage", firm: "brokerage",
  office: "brokerage", officename: "brokerage", agency: "brokerage", board: "brokerage",
  email: "email", emailaddress: "email", mail: "email",
  cell: "cell", cellphone: "cell", mobile: "cell", mobilephone: "cell", phone: "cell",
  phonenumber: "cell", cellnumber: "cell", mobilenumber: "cell", direct: "cell", directline: "cell",
  officephone: "officePhone", officenumber: "officePhone", officeline: "officePhone",
  workphone: "officePhone", businessphone: "officePhone", officetel: "officePhone", brokeragephone: "officePhone",
  website: "website", web: "website", url: "website", site: "website", websiteurl: "website", homepage: "website",
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function headerKey(cell: string): string {
  return cell.toLowerCase().replace(/[^a-z]/g, "");
}

function sniffDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) ?? "";
  let best = ",";
  let bestCount = 0;
  for (const d of ["\t", ",", ";"]) {
    let count = 0;
    let inQuotes = false;
    for (const ch of firstLine) {
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === d && !inQuotes) count++;
    }
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

/** Rows of cells, with quoted fields (commas and line breaks inside quotes) kept whole. */
function splitRows(text: string, delimiter: string): { cells: string[]; line: number }[] {
  const rows: { cells: string[]; line: number }[] = [];
  let cells: string[] = [];
  let current = "";
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  const endCell = () => {
    cells.push(current.trim());
    current = "";
  };
  const endRow = () => {
    endCell();
    if (cells.some((c) => c.length > 0)) rows.push({ cells, line: rowLine });
    cells = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      endCell();
    } else if ((ch === "\r" || ch === "\n") && !inQuotes) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
      line++;
      rowLine = line;
    } else {
      if (ch === "\n") line++;
      current += ch;
    }
  }
  endRow();
  return rows;
}

function clip(value: string | null | undefined, max: number): string | null {
  const v = (value ?? "").replace(/\s+/g, " ").trim();
  return v ? v.slice(0, max) : null;
}

function looksLikeEmail(v: string): boolean {
  return v.includes("@");
}

function looksLikeWebsite(v: string): boolean {
  return !v.includes("@") && !/\s/.test(v) && (/^https?:\/\//i.test(v) || /^www\./i.test(v) || /\.(ca|com|net|org|realtor|realty|homes|info|biz|us|io|co)(\/|$)/i.test(v));
}

function looksLikePhone(v: string): boolean {
  const digits = v.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 && /^[\d\s()+.\-x/ext]+$/i.test(v);
}

/** One saved name, compared ignoring case and extra spaces. */
export function nameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * A row as the server will save it: trimmed, cut to the column limits, the
 * email lower case and dropped (with a note) when it does not look like one.
 * Null when there is no name.
 */
export function cleanRealtorRow(raw: Partial<RealtorRow>): { row: RealtorRow; note: string | null } | null {
  const name = clip(raw.name, MAX_TEXT);
  if (!name) return null;
  let email = clip(raw.email, MAX_TEXT)?.toLowerCase() ?? null;
  let note: string | null = null;
  if (email && !EMAIL_RE.test(email)) {
    note = "Email left out: it does not look like an address.";
    email = null;
  }
  return {
    row: {
      name,
      brokerage: clip(raw.brokerage, MAX_TEXT),
      email,
      cell: clip(raw.cell, MAX_PHONE),
      officePhone: clip(raw.officePhone, MAX_PHONE),
      website: clip(raw.website, MAX_TEXT),
    },
    note,
  };
}

/** A row with no column names: emails, websites and phone numbers are found by shape; the first other cell is the name, the next the brokerage. */
function rowByShape(cells: string[]): Partial<RealtorRow> {
  const out: Partial<RealtorRow> = {};
  const text: string[] = [];
  for (const c of cells) {
    if (!c) continue;
    if (!out.email && looksLikeEmail(c)) out.email = c;
    else if (!out.website && looksLikeWebsite(c)) out.website = c;
    else if (looksLikePhone(c) && (!out.cell || !out.officePhone)) {
      if (!out.cell) out.cell = c;
      else out.officePhone = c;
    } else text.push(c);
  }
  out.name = text[0];
  out.brokerage = text[1];
  return out;
}

export function parseRealtorList(input: string): ParsedRealtorList {
  const text = input.replace(/﻿/g, "");
  const all = splitRows(text, sniffDelimiter(text));
  if (all.length === 0) return { rows: [], skipped: [], hadHeader: false, truncated: false };

  const headerFields = all[0].cells.map((c) => HEADER_ALIASES[headerKey(c)] ?? null);
  const hadHeader = headerFields.filter(Boolean).length >= 1 &&
    headerFields.some((f) => f === "name" || f === "first" || f === "last" || f === "email");
  const body = hadHeader ? all.slice(1) : all;
  const truncated = body.length > MAX_IMPORT_ROWS;

  const rows: ParsedRealtor[] = [];
  const skipped: SkippedRealtor[] = [];
  const seenEmail = new Set<string>();
  const seenName = new Set<string>();

  for (const { cells, line } of body.slice(0, MAX_IMPORT_ROWS)) {
    let raw: Partial<RealtorRow>;
    if (hadHeader) {
      raw = {};
      let first = "";
      let last = "";
      headerFields.forEach((f, i) => {
        const v = cells[i] ?? "";
        if (!f || !v) return;
        if (f === "first") first = v;
        else if (f === "last") last = v;
        else if (!raw[f]) raw[f] = v;
        else if (f === "cell" && !raw.officePhone) raw.officePhone = v;
      });
      if (!raw.name) raw.name = [first, last].filter(Boolean).join(" ");
    } else {
      raw = rowByShape(cells);
    }

    const cleaned = cleanRealtorRow(raw);
    if (!cleaned) {
      skipped.push({ line, name: cells.find(Boolean) ?? "", reason: "No name" });
      continue;
    }
    const { row, note } = cleaned;
    const key = nameKey(row.name);
    if ((row.email && seenEmail.has(row.email)) || seenName.has(key)) {
      skipped.push({ line, name: row.name, reason: "Listed twice" });
      continue;
    }
    if (row.email) seenEmail.add(row.email);
    seenName.add(key);
    rows.push({ ...row, line, note });
  }
  return { rows, skipped, hadHeader, truncated };
}

/**
 * Which rows are new. Someone already saved (same email, or the same name)
 * is skipped, never changed, so an import cannot overwrite a profile.
 */
export function planRealtorImport<T extends RealtorRow & { line?: number }>(
  rows: T[],
  existing: { name: string; email: string | null }[],
): { add: T[]; skipped: SkippedRealtor[] } {
  const emails = new Set(existing.map((e) => e.email?.trim().toLowerCase()).filter((e): e is string => !!e));
  const names = new Set(existing.map((e) => nameKey(e.name)));
  const add: T[] = [];
  const skipped: SkippedRealtor[] = [];
  for (const r of rows) {
    if ((r.email && emails.has(r.email.toLowerCase())) || names.has(nameKey(r.name))) {
      skipped.push({ line: r.line ?? 0, name: r.name, reason: "Already saved" });
      continue;
    }
    add.push(r);
    if (r.email) emails.add(r.email.toLowerCase());
    names.add(nameKey(r.name));
  }
  return { add, skipped };
}

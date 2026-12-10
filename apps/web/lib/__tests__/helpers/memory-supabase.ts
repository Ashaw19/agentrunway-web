/**
 * A small stateful fake Supabase client: tables are arrays of rows, and an
 * update changes the rows its filters pick, so a test can read the end
 * state. Each query is lazy and runs when awaited (or on single /
 * maybeSingle). Every write is logged with its filters in `log`.
 * Supports select, eq, neq, in, is, not(col, "is", v), gte, lte, order,
 * limit, update and insert; a select after a write returns the changed rows.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type Row = Record<string, unknown>;

export interface LoggedWrite {
  table: string;
  op: "update" | "insert";
  payload: Row;
  filters: Array<[string, string, unknown]>;
  /** Rows the write changed. */
  count: number;
}

export interface MemorySupabaseOptions {
  /** Return an error to fail a write. */
  writeError?: (w: { table: string; op: string; payload: Row }) => { code?: string; message: string } | null;
}

export function memorySupabase(tables: Record<string, Row[]>, options: MemorySupabaseOptions = {}) {
  const log: LoggedWrite[] = [];

  function from(table: string) {
    tables[table] ??= [];
    const filters: Array<[string, string, unknown]> = [];
    const tests: Array<(r: Row) => boolean> = [];
    let write: { op: "update" | "insert"; payload: Row } | null = null;
    let order: { k: string; asc: boolean } | null = null;
    let limit: number | null = null;

    const add = (op: string, k: string, v: unknown, test: (r: Row) => boolean) => {
      filters.push([op, k, v]);
      tests.push(test);
      return builder;
    };

    const run = (): { data: Row[] | null; error: { code?: string; message: string } | null } => {
      const all = tables[table]!;
      if (write?.op === "insert") {
        const err = options.writeError?.({ table, op: "insert", payload: write.payload }) ?? null;
        if (err) return { data: null, error: err };
        const row = { id: `${table}-${all.length + 1}`, ...write.payload };
        all.push(row);
        log.push({ table, op: "insert", payload: write.payload, filters, count: 1 });
        return { data: [{ ...row }], error: null };
      }
      let rows = all.filter((r) => tests.every((t) => t(r)));
      if (write?.op === "update") {
        const err = options.writeError?.({ table, op: "update", payload: write.payload }) ?? null;
        if (err) return { data: null, error: err };
        for (const r of rows) Object.assign(r, write.payload);
        log.push({ table, op: "update", payload: write.payload, filters, count: rows.length });
      }
      if (order) {
        const { k, asc } = order;
        rows = [...rows].sort((a, b) => (String(a[k]) > String(b[k]) ? 1 : String(a[k]) < String(b[k]) ? -1 : 0) * (asc ? 1 : -1));
      }
      if (limit != null) rows = rows.slice(0, limit);
      return { data: rows.map((r) => ({ ...r })), error: null };
    };

    const builder = {
      select: () => builder,
      eq: (k: string, v: unknown) => add("eq", k, v, (r) => r[k] === v),
      neq: (k: string, v: unknown) => add("neq", k, v, (r) => r[k] !== v),
      in: (k: string, vs: readonly unknown[]) => add("in", k, vs, (r) => vs.includes(r[k])),
      is: (k: string, v: unknown) => add("is", k, v, (r) => (r[k] ?? null) === v),
      not: (k: string, op: string, v: unknown) => {
        if (op !== "is") throw new Error(`memory supabase: not.${op} not supported`);
        return add("not.is", k, v, (r) => (r[k] ?? null) !== v);
      },
      gte: (k: string, v: unknown) => add("gte", k, v, (r) => r[k] != null && String(r[k]) >= String(v)),
      lte: (k: string, v: unknown) => add("lte", k, v, (r) => r[k] != null && String(r[k]) <= String(v)),
      order: (k: string, opts?: { ascending?: boolean }) => {
        order = { k, asc: opts?.ascending !== false };
        return builder;
      },
      limit: (n: number) => {
        limit = n;
        return builder;
      },
      update: (payload: Row) => {
        write = { op: "update", payload };
        return builder;
      },
      insert: (payload: Row) => {
        write = { op: "insert", payload };
        return builder;
      },
      maybeSingle: async () => {
        const r = run();
        return r.error ? { data: null, error: r.error } : { data: r.data?.[0] ?? null, error: null };
      },
      single: async () => {
        const r = run();
        if (r.error) return { data: null, error: r.error };
        return r.data?.[0] ? { data: r.data[0], error: null } : { data: null, error: { message: "no rows" } };
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve().then(run).then(resolve, reject),
    };
    return builder;
  }

  const client = { from } as unknown as SupabaseClient;
  return { client, tables, log };
}

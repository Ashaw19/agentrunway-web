/** Acting on one understood email. Made-up data only; an in-memory fake admin client. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../mail/file-attachments", () => ({
  fileEmailAttachments: vi.fn(async () => ({ filed: 0, duplicates: 0, skipped: [] })),
}));
vi.mock("../mail/people-from-email", () => ({
  linkPeopleFromEmail: vi.fn(async () => ({ created: 0, linked: 0 })),
}));

import { fileEmailAttachments } from "../mail/file-attachments";
import { linkPeopleFromEmail } from "../mail/people-from-email";
import { applyMessage, deterministicId, type ApplyMessageDeps, type ApplyMessageInput } from "../mail/apply-message";
import { applyReceipt as realApplyReceipt } from "../mail/apply-receipt";
import { undoAIAction } from "@agent-runway/core/lib/ai-undo";
import type { MailUnderstanding } from "../mail/understanding";
import { actionUndoBlocker, groupWritesIntoActions, jsonEqual, rowMatchesImage } from "@agent-runway/core/lib/ai-activity";
import type { AiRunWrite } from "@agent-runway/core/types/database";

type Row = Record<string, unknown>;
type Err = { code?: string; message: string };

/** A LIKE / ILIKE pattern as a case-insensitive whole-value regex: % any run, _ one character, a backslash escapes. */
function likeRegex(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "\\" && i + 1 < pattern.length) out += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    else if (c === "%") out += ".*";
    else if (c === "_") out += ".";
    else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "is");
}

const USER = "user-1";
const GRAPH = "graph-abc";

/**
 * A small PostgREST look-alike over arrays. Supports the chains the executor
 * and the writers use. A contact_activities insert of any type but note moves
 * clients.last_contact_at and first_contacted_at, as the database trigger does.
 */
function fakeDb(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const rows = (t: string) => (tables[t] ??= []);
  const calls: Array<{ table: string; op: string }> = [];
  const failures: Array<{ table: string; op: string; error: Err }> = [];
  let n = 0;

  function builder(table: string) {
    let op: "select" | "insert" | "update" | "upsert" | null = null;
    let payload: Row[] = [];
    let patch: Row = {};
    let upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
    const filters: Array<(r: Row) => boolean> = [];
    let max = Infinity;

    const run = (): { data: Row[] | null; error: Err | null } => {
      calls.push({ table, op: op ?? "select" });
      const fail = failures.find((f) => f.table === table && f.op === (op ?? "select"));
      if (fail) return { data: null, error: fail.error };
      const match = (r: Row) => filters.every((f) => f(r));
      if (op === "insert") {
        const made: Row[] = [];
        for (const r of payload) {
          if (r.id && rows(table).some((x) => x.id === r.id)) return { data: null, error: { code: "23505", message: "duplicate key" } };
          const row: Row = { id: r.id ?? `${table}-${++n}`, ...r };
          if (table === "ai_run_writes") Object.assign(row, { created_at: "2026-03-11T15:00:00.000Z", undone_at: null });
          rows(table).push(row);
          made.push({ ...row });
          if (table === "contact_activities" && row.type !== "note") {
            const c = rows("clients").find((x) => x.id === row.client_id);
            if (c) {
              c.last_contact_at = row.activity_date;
              c.first_contacted_at ??= row.activity_date;
            }
          }
        }
        return { data: made, error: null };
      }
      if (op === "upsert") {
        const keys = (upsertOpts.onConflict ?? "id").split(",");
        const made: Row[] = [];
        for (const r of payload) {
          if (rows(table).some((x) => keys.every((k) => x[k] === r[k]))) continue;
          const row = { id: `${table}-${++n}`, ...r };
          rows(table).push(row);
          made.push({ ...row });
        }
        return { data: made, error: null };
      }
      if (op === "update") {
        const hit = rows(table).filter(match);
        for (const r of hit) Object.assign(r, patch);
        return { data: hit.map((r) => ({ ...r })), error: null };
      }
      return { data: rows(table).filter(match).slice(0, max).map((r) => ({ ...r })), error: null };
    };

    const q: Record<string, unknown> = {
      select: () => ((op ??= "select"), q),
      insert: (r: Row | Row[]) => ((op = "insert"), (payload = Array.isArray(r) ? r : [r]), q),
      upsert: (r: Row | Row[], o: typeof upsertOpts) => ((op = "upsert"), (payload = Array.isArray(r) ? r : [r]), (upsertOpts = o ?? {}), q),
      update: (p: Row) => ((op = "update"), (patch = p), q),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      in: (c: string, v: unknown[]) => (filters.push((r) => v.includes(r[c])), q),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
      ilike: (c: string, p: string) => (filters.push((r) => typeof r[c] === "string" && likeRegex(p).test(r[c] as string)), q),
      gte: () => q,
      order: () => q,
      limit: (k: number) => ((max = k), q),
      maybeSingle: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error };
      },
      single: async () => {
        const { data, error } = run();
        return { data: data?.[0] ?? null, error: error ?? (data?.[0] ? null : { code: "PGRST116", message: "no rows" }) };
      },
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
    };
    return q;
  }

  /**
   * The two functions undo calls, over the same arrays. fn_ai_row_references
   * counts rows pointing at a client (timeline, notes, tasks) other than the
   * excluded ids; fn_ai_undo_apply checks each step's expected row key by key,
   * then deletes, and stamps the ledger rows undone.
   */
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    if (fn === "fn_ai_row_references") {
      if (args.p_table !== "clients") return { data: [], error: null };
      const exclude = new Set(args.p_exclude_ids as string[]);
      return {
        data: ["contact_activities", "client_notes", "contact_tasks"].map((t) => ({
          child_table: t,
          child_column: "client_id",
          refs: rows(t).filter((r) => r.client_id === args.p_row_id && !exclude.has(String(r.id))).length,
        })),
        error: null,
      };
    }
    if (fn === "fn_ai_undo_apply") {
      const steps = args.p_steps as Array<{ op: string; table: string; row_id?: string; expect?: Row }>;
      for (const step of steps) {
        if (step.op !== "delete") return { data: null, error: { message: `unsupported ${step.op}` } };
        const row = rows(step.table).find((r) => r.id === step.row_id);
        if (!row) return { data: null, error: { message: `ai_undo_gone: ${step.table}` } };
        if (!jsonEqual(row, step.expect)) return { data: null, error: { message: `ai_undo_changed: ${step.table}` } };
      }
      for (const step of steps) tables[step.table] = rows(step.table).filter((r) => r.id !== step.row_id);
      for (const w of rows("ai_run_writes")) if ((args.p_write_ids as string[]).includes(String(w.id))) w.undone_at = "2026-03-11T16:00:00.000Z";
      return { data: steps.length, error: null };
    }
    return { data: null, error: { message: `unknown rpc ${fn}` } };
  };
  const admin = { from: (table: string) => builder(table), rpc };
  return {
    admin: admin as never,
    rows,
    calls,
    failOn: (table: string, op: string, error: Err = { code: "XX000", message: "boom" }) => failures.push({ table, op, error }),
    clearFailures: () => failures.splice(0),
    ledger: (part?: string) => rows("ai_run_writes").filter((r) => !part || r.tool_call_id === `${GRAPH}:${part}`),
    writes: () => calls.filter((c) => c.op !== "select" && c.table !== "ai_run_writes" && c.table !== "client_memory_profiles"),
  };
}

function u(over: Partial<MailUnderstanding> = {}): MailUnderstanding {
  return {
    senderRole: "client",
    contact: { matchedClientId: "client-1", matchedWorkContactId: null, newPerson: null },
    deal: { ref: null, evidence: "" },
    facts: [],
    personalDetails: [],
    documents: [],
    signingNotice: null,
    receipt: null,
    lead: null,
    replyOwed: false,
    draftReply: null,
    confidence: { contact: "high", deal: "high" },
    ...over,
  };
}

function input(understanding: MailUnderstanding, msg: Partial<ApplyMessageInput["message"]> = {}): ApplyMessageInput {
  return {
    userId: USER,
    ownAddresses: ["agent@example.test"],
    message: {
      id: "mail-1",
      graph_id: GRAPH,
      folder: "inbox",
      from_address: "pat@example.test",
      from_name: "Pat Example",
      subject: "Kitchen question",
      received_at: "2026-03-10T02:30:00Z", // 9 Mar in Atlantic time
      attachments: [],
      ...msg,
    },
    understanding,
  };
}

/** A work contact Andrew entered: the lawyer the test mail comes from (case differs on purpose). */
const LAWYER = { id: "wc-1", user_id: USER, name: "Lee Lawyer", email: "Pat@Example.TEST", role: "lawyer", confirmed_at: "2026-03-01T12:00:00Z", trust_declined_at: null };

const CLIENT = { id: "client-1", user_id: USER, name: "Pat Example", name_search: "pat example", last_contact_at: null, first_contacted_at: null };

function deps(db: ReturnType<typeof fakeDb>, applyReceipt = vi.fn(async () => undefined)): ApplyMessageDeps {
  return {
    admin: db.admin,
    graph: { getAttachmentBytes: vi.fn() as never },
    accessToken: "token",
    now: () => new Date("2026-03-11T15:00:00Z"),
    applyReceipt,
  };
}

/** The ledger rows of one part as undo sees them: one action. */
function actionOf(db: ReturnType<typeof fakeDb>, part: string) {
  const writes = db.ledger(part).map((r, i) => ({ id: `w-${i}`, created_at: "2026-03-11T15:00:00Z", undone_at: null, ...r })) as unknown as AiRunWrite[];
  const [action] = groupWritesIntoActions(writes);
  return action!;
}
const UNDO_NOW = new Date("2026-03-11T16:00:00Z");

beforeEach(() => {
  vi.mocked(fileEmailAttachments).mockClear();
  vi.mocked(linkPeopleFromEmail).mockClear();
});

describe("deterministicId", () => {
  it("is a stable, valid uuid per graph id, part and number", () => {
    const a = deterministicId("g1", "memory", 0);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(deterministicId("g1", "memory", 0)).toBe(a);
    expect(deterministicId("g1", "memory", 1)).not.toBe(a);
    expect(deterministicId("g1", "timeline", 0)).not.toBe(a);
    expect(deterministicId("g2", "memory", 0)).not.toBe(a);
  });
});

describe("applyMessage", () => {
  it("logs one email activity on the client and records the client's contact dates", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    const out = await applyMessage(deps(db), input(u()));
    expect(out).toEqual({ parts: ["timeline"], skipped: false });

    const acts = db.rows("contact_activities");
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({
      id: deterministicId(GRAPH, "timeline", 0),
      client_id: "client-1",
      type: "email",
      description: "Email from Pat: Kitchen question",
      activity_date: "2026-03-09T12:00:00.000Z",
    });
    const ledger = db.ledger("timeline");
    expect(ledger.map((r) => [r.table_name, r.action])).toEqual([
      ["contact_activities", "insert"],
      ["clients", "update"],
    ]);
    // Full rows, as the Flight Crew ledger records a trigger's parent.
    expect(ledger[1].before_image).toEqual(CLIENT);
    expect(ledger[1].after_image).toEqual({
      ...CLIENT,
      last_contact_at: "2026-03-09T12:00:00.000Z",
      first_contacted_at: "2026-03-09T12:00:00.000Z",
    });
    // Undo sees the live client unchanged since and offers the timeline action.
    expect(rowMatchesImage("clients", db.rows("clients")[0]!, ledger[1].after_image as Row)).toBe(true);
    expect(actionUndoBlocker(actionOf(db, "timeline"), UNDO_NOW)).toBeNull();
  });

  it("writes nothing new the second time", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    const understanding = u({ personalDetails: [{ detail: "Moving in June", followUpOn: "2026-04-01", quote: "moving in June" }] });
    await applyMessage(deps(db), input(understanding));
    const writes = db.writes().length;
    const ledger = db.ledger().length;
    const again = await applyMessage(deps(db), input(understanding));
    expect(again.parts).toEqual([]);
    expect(db.writes().length).toBe(writes);
    expect(db.ledger().length).toBe(ledger);
    expect(db.rows("contact_activities")).toHaveLength(1);
    expect(db.rows("client_notes")).toHaveLength(1);
    expect(db.rows("contact_tasks")).toHaveLength(1);
  });

  it("a retry after the ledger row was lost writes no second row and records the part", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    const understanding = u({ personalDetails: [{ detail: "Moving in June", followUpOn: "2026-04-01", quote: "moving in June" }] });
    await applyMessage(deps(db), input(understanding));
    db.rows("ai_run_writes").splice(0);
    const again = await applyMessage(deps(db), input(understanding));
    expect(again.parts).toEqual(["timeline", "memory"]);
    expect(db.rows("contact_activities")).toHaveLength(1);
    expect(db.rows("client_notes")).toHaveLength(1);
    expect(db.rows("contact_tasks")).toHaveLength(1);
    expect(db.ledger("timeline").map((r) => r.table_name)).toEqual(["contact_activities"]);
    expect(db.ledger("memory").map((r) => r.table_name)).toEqual(["client_notes", "contact_tasks"]);
  });

  it("a new lead creates one client with lead source other, then logs on it", async () => {
    const db = fakeDb();
    const understanding = u({
      senderRole: "new_lead",
      contact: {
        matchedClientId: null,
        matchedWorkContactId: null,
        newPerson: { name: "Sam Sample", email: "sam@example.test", phone: "506-555-0100", company: null },
      },
    });
    const out = await applyMessage(deps(db), input(understanding, { from_address: "sam@example.test" }));
    // The client is recorded after the timeline, so its image includes the trigger's change.
    expect(out.parts).toEqual(["timeline", "client"]);
    const clients = db.rows("clients");
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({
      id: deterministicId(GRAPH, "client", 0),
      name: "Sam Sample",
      email: "sam@example.test",
      phone: "506-555-0100",
      lead_source: "other",
    });
    expect(db.ledger("client").map((r) => [r.table_name, r.action, r.row_id])).toEqual([
      ["clients", "insert", clients[0].id],
    ]);
    expect(db.rows("contact_activities")[0].client_id).toBe(clients[0].id);

    // Applied again (the ledger was lost): still one client.
    db.rows("ai_run_writes").splice(0);
    await applyMessage(deps(db), input(understanding, { from_address: "sam@example.test" }));
    expect(db.rows("clients")).toHaveLength(1);
  });

  it("a duplicateOf answer uses that client and records nothing for the client part", async () => {
    const db = fakeDb({ clients: [{ ...CLIENT, id: "client-9", name: "Sam Sample", name_search: "sam sample" }] });
    const understanding = u({
      senderRole: "new_lead",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Sam Sample", email: null, phone: null, company: null } },
    });
    await applyMessage(deps(db), input(understanding));
    expect(db.rows("clients")).toHaveLength(1);
    expect(db.ledger("client")).toEqual([]);
    expect(db.rows("contact_activities")[0].client_id).toBe("client-9");
  });

  it("a follow-up makes a note and a Checklist item due that day", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    await applyMessage(
      deps(db),
      input(u({ personalDetails: [{ detail: "Daughter starts school in May", followUpOn: "2026-05-04", quote: "school in May" }] })),
    );
    expect(db.rows("client_notes")).toEqual([
      expect.objectContaining({
        id: deterministicId(GRAPH, "memory", 0),
        user_id: USER,
        client_id: "client-1",
        content: "Daughter starts school in May",
      }),
    ]);
    expect(db.rows("contact_tasks")).toEqual([
      expect.objectContaining({
        id: deterministicId(GRAPH, "memory", 1),
        client_id: "client-1",
        title: "Follow up with Pat: Daughter starts school in May",
        due_date: "2026-05-04",
        priority: "normal",
      }),
    ]);
    expect(db.ledger("memory").map((r) => r.table_name)).toEqual(["client_notes", "contact_tasks"]);
  });

  it("a lawyer's stated change moves a transaction's date and stamps edited_at", async () => {
    const tx = { id: "tx-1", user_id: USER, date: "2026-03-23", sale_price: 350000, edited_at: null, address: "10 Example Court" };
    const db = fakeDb({ transactions: [tx], work_contacts: [LAWYER] });
    const understanding = u({
      senderRole: "lawyer",
      contact: { matchedClientId: null, matchedWorkContactId: "wc-1", newPerson: null },
      deal: { ref: { transactionId: "tx-1" }, evidence: "" },
      facts: [{ kind: "closing_date", value: "2026-03-30", quote: "closing moved to March 30", statesChange: true }],
    });
    const out = await applyMessage(deps(db), input(understanding));
    expect(out.parts).toContain("deal");
    const row = db.rows("transactions")[0];
    expect(row.date).toBe("2026-03-30");
    expect(typeof row.edited_at).toBe("string");
    const [w] = db.ledger("deal");
    expect(w).toMatchObject({ table_name: "transactions", action: "update", row_id: "tx-1" });
    expect(w.before_image).toMatchObject({ date: "2026-03-23" });
    expect(w.after_image).toMatchObject({ date: "2026-03-30" });
    expect(w.after_image).not.toHaveProperty("reason");
    // Undo compares the live row with the after image key by key: it must match.
    expect(rowMatchesImage("transactions", db.rows("transactions")[0]!, w.after_image as Row)).toBe(true);
    expect(actionUndoBlocker(actionOf(db, "deal"), UNDO_NOW)).toBeNull();
  });

  it("a pipeline deal's expected close date moves through writeDealCloseDate", async () => {
    const db = fakeDb({ pipeline_deals: [{ id: "d-1", user_id: USER, expected_close_date: null, estimated_price: 400000 }] });
    const understanding = u({
      senderRole: "lawyer",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
      deal: { ref: { pipelineDealId: "d-1" }, evidence: "" },
      facts: [{ kind: "closing_date", value: "2026-04-15", quote: "closing April 15", statesChange: false }],
    });
    await applyMessage(deps(db), input(understanding));
    expect(db.rows("pipeline_deals")[0].expected_close_date).toBe("2026-04-15");
    const [w] = db.ledger("deal");
    expect(w.before_image).toEqual({ id: "d-1", user_id: USER, expected_close_date: null, estimated_price: 400000 });
    expect(w.after_image).toEqual({ id: "d-1", user_id: USER, expected_close_date: "2026-04-15", estimated_price: 400000, updated_at: expect.any(String) });
    expect(rowMatchesImage("pipeline_deals", db.rows("pipeline_deals")[0]!, w.after_image as Row)).toBe(true);
  });

  it("a personal email touches no table", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    const out = await applyMessage(
      deps(db),
      input(u({ senderRole: "personal", deal: { ref: { pipelineDealId: "d-1" }, evidence: "" }, documents: [{ attachmentName: "a.pdf", docType: "aps" }] })),
    );
    expect(out).toEqual({ parts: [], skipped: true });
    expect(db.calls).toEqual([]);
    expect(fileEmailAttachments).not.toHaveBeenCalled();
  });

  it("a throw in the deal part leaves the earlier parts recorded and rethrows; a retry finishes", async () => {
    const tx = { id: "tx-1", user_id: USER, date: "2026-03-23", sale_price: 350000 };
    const db = fakeDb({ clients: [CLIENT], transactions: [tx], work_contacts: [LAWYER] });
    const understanding = u({
      senderRole: "lawyer",
      deal: { ref: { transactionId: "tx-1" }, evidence: "" },
      personalDetails: [{ detail: "Prefers mornings", followUpOn: null, quote: "mornings" }],
      facts: [{ kind: "closing_date", value: "2026-03-30", quote: "closing moved to March 30", statesChange: true }],
    });
    db.failOn("transactions", "update");
    await expect(applyMessage(deps(db), input(understanding))).rejects.toThrow(/deal/);
    expect(db.ledger("timeline").length).toBeGreaterThan(0);
    expect(db.ledger("memory").length).toBe(1);
    expect(db.ledger("deal")).toEqual([]);

    db.clearFailures();
    const out = await applyMessage(deps(db), input(understanding));
    expect(out.parts[0]).toBe("deal");
    expect(db.rows("contact_activities")).toHaveLength(1);
    expect(db.rows("client_notes")).toHaveLength(1);
    expect(db.rows("transactions")[0].date).toBe("2026-03-30");
  });

  it("files documents, links people and raises a signing flag the way the backfill does", async () => {
    const db = fakeDb({ pipeline_deals: [{ id: "d-1", user_id: USER, expected_close_date: "2026-04-15", estimated_price: 400000 }] });
    const understanding = u({
      senderRole: "co_op_agent",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
      deal: { ref: { pipelineDealId: "d-1" }, evidence: "" },
      documents: [{ attachmentName: "offer.pdf", docType: "offer" }],
      signingNotice: { documentName: "Amendment 2", signedBy: ["Pat Example"] },
    });
    const msg = input(understanding, { attachments: [{ id: "att-1", name: "offer.pdf", contentType: "application/pdf", size: 1000, isInline: false }] });
    const out = await applyMessage(deps(db), msg);
    expect(out.parts).toEqual(["documents", "people", "flags"]);
    expect(fileEmailAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ admin: db.admin, accessToken: "token" }),
      {
        userId: USER,
        dealRef: { pipelineDealId: "d-1" },
        message: { graph_id: GRAPH, received_at: msg.message.received_at, attachments: msg.message.attachments },
        documents: understanding.documents,
      },
    );
    const file = db.rows("deal_files")[0];
    expect(file).toMatchObject({ pipeline_deal_id: "d-1" });
    expect(linkPeopleFromEmail).toHaveBeenCalledWith(
      { admin: db.admin },
      {
        userId: USER,
        dealFileId: file.id,
        ownAddresses: ["agent@example.test"],
        understanding,
        message: { from_address: "pat@example.test", from_name: "Pat Example", graph_id: GRAPH },
      },
    );
    expect(db.rows("assistant_flags")).toEqual([
      expect.objectContaining({ kind: "signing_link", deal_file_id: file.id, mail_message_id: "mail-1" }),
    ]);
  });

  it("links people on a low-confidence contact and raises an unsure_match flag", async () => {
    const db = fakeDb({ pipeline_deals: [{ id: "d-1", user_id: USER, expected_close_date: null, estimated_price: null }] });
    const understanding = u({
      senderRole: "lawyer",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Lee Lawyer", email: null, phone: null, company: null } },
      deal: { ref: { pipelineDealId: "d-1" }, evidence: "" },
      confidence: { contact: "low", deal: "high" },
    });
    await applyMessage(deps(db), input(understanding));
    expect(linkPeopleFromEmail).toHaveBeenCalledTimes(1);
    const flags = db.rows("assistant_flags");
    expect(flags).toEqual([expect.objectContaining({ kind: "unsure_match", title: "Check this match: Kitchen question" })]);
    expect(flags[0].deal_file_id).toBe(db.rows("deal_files")[0].id);
  });

  it("raises an unsure_match on a guessed client with no deal, with no deal file", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    await applyMessage(deps(db), input(u({ confidence: { contact: "low", deal: "high" } })));
    expect(db.rows("contact_activities")).toHaveLength(1);
    expect(db.rows("deal_files")).toEqual([]);
    expect(db.rows("assistant_flags")).toEqual([
      expect.objectContaining({ kind: "unsure_match", deal_file_id: null, mail_message_id: "mail-1" }),
    ]);
    // Again: no second flag.
    db.rows("ai_run_writes").splice(0);
    await applyMessage(deps(db), input(u({ confidence: { contact: "low", deal: "high" } })));
    expect(db.rows("assistant_flags")).toHaveLength(1);
  });

  it("hands a receipt to applyReceipt with the plan's decision, once", async () => {
    const db = fakeDb();
    const applyReceipt = vi.fn(async () => undefined);
    const receipt = {
      vendor: "Staples", total: "$10.00", hst: "$1.30", businessOrPersonal: "business" as const,
      quote: "total $10.00", receiptDate: "2026-03-01", categoryKey: "office",
    };
    const understanding = u({ senderRole: "receipt_or_bill", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null }, receipt });
    const out = await applyMessage(deps(db, applyReceipt), input(understanding));
    expect(out.parts).toEqual(["receipt"]);
    expect(applyReceipt).toHaveBeenCalledWith({
      admin: db.admin,
      graph: expect.any(Object),
      accessToken: "token",
      userId: USER,
      message: { id: "mail-1", graph_id: GRAPH, received_at: "2026-03-10T02:30:00Z", attachments: [] },
      receipt,
      decision: "business",
      decidedBy: "assistant",
    });

    // A vendor rule decides. applyReceipt handles repeats itself, so it runs again.
    const db2 = fakeDb({ vendor_rules: [{ user_id: USER, vendor_key: "staples", decision: "personal" }] });
    const again = vi.fn(async () => undefined);
    await applyMessage(deps(db2, again), input(understanding));
    expect(again).toHaveBeenCalledWith(expect.objectContaining({ decision: "personal", decidedBy: "vendor_rule" }));
    db2.rows("ai_run_writes").push({ user_id: USER, tool_call_id: `${GRAPH}:receipt` });
    await applyMessage(deps(db2, again), input(understanding));
    expect(again).toHaveBeenCalledTimes(2);
  });

  it("passes open conditions on the deal's file to the planner", async () => {
    const db = fakeDb({
      pipeline_deals: [{ id: "d-1", user_id: USER, expected_close_date: null, estimated_price: null }],
      deal_files: [{ id: "file-1", user_id: USER, pipeline_deal_id: "d-1", transaction_id: null }],
      deal_conditions: [
        { id: "c-1", user_id: USER, deal_file_id: "file-1", kind: "inspection", label: "Home inspection", status: "open" },
        { id: "c-2", user_id: USER, deal_file_id: "file-1", kind: "financing", label: "Financing", status: "waived" },
      ],
    });
    const understanding = u({
      senderRole: "co_op_agent",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
      deal: { ref: { pipelineDealId: "d-1" }, evidence: "" },
      facts: [{ kind: "condition_fulfilled", value: "Inspection is fulfilled", quote: "inspection is fulfilled", statesChange: true }],
    });
    await applyMessage(deps(db), input(understanding));
    const [flag] = db.rows("assistant_flags");
    expect(flag).toMatchObject({ kind: "condition_email", deal_file_id: "file-1" });
    expect((flag.details as Row).openConditions).toEqual(["Home inspection"]);
    expect(db.rows("deal_conditions").map((c) => c.status)).toEqual(["open", "waived"]);
  });

  it("files nothing for a deal that is no longer there", async () => {
    const db = fakeDb();
    const understanding = u({
      senderRole: "lawyer",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
      deal: { ref: { pipelineDealId: "gone" }, evidence: "" },
      documents: [{ attachmentName: "a.pdf", docType: "aps" }],
    });
    const out = await applyMessage(deps(db), input(understanding));
    expect(out.parts).toEqual([]);
    expect(fileEmailAttachments).not.toHaveBeenCalled();
    expect(db.rows("deal_files")).toEqual([]);
  });
  it("files documents even when a documents ledger row exists from the deal file alone", async () => {
    const db = fakeDb({ pipeline_deals: [{ id: "d-1", user_id: USER, expected_close_date: null, estimated_price: null }] });
    db.rows("ai_run_writes").push({ user_id: USER, tool_call_id: `${GRAPH}:documents`, table_name: "deal_files" });
    const understanding = u({
      senderRole: "lawyer",
      contact: { matchedClientId: null, matchedWorkContactId: "wc-1", newPerson: null },
      deal: { ref: { pipelineDealId: "d-1" }, evidence: "" },
      documents: [{ attachmentName: "aps.pdf", docType: "aps" }],
    });
    const out = await applyMessage(deps(db), input(understanding));
    expect(out.parts).toContain("documents");
    expect(fileEmailAttachments).toHaveBeenCalledTimes(1);
  });

  it("a matched client deleted or archived since is skipped quietly", async () => {
    const understanding = u({ personalDetails: [{ detail: "Moving in June", followUpOn: "2026-04-01", quote: "moving in June" }] });
    const seeds: Record<string, Row[]>[] = [{}, { clients: [{ ...CLIENT, archived_at: "2026-03-01T00:00:00Z" }] }];
    for (const seed of seeds) {
      const db = fakeDb(seed);
      const out = await applyMessage(deps(db), input(understanding));
      expect(out).toEqual({ parts: [], skipped: false });
      expect(db.rows("contact_activities")).toEqual([]);
      expect(db.rows("client_notes")).toEqual([]);
      expect(db.rows("contact_tasks")).toEqual([]);
      expect(db.ledger()).toEqual([]);
    }
  });

});

describe("final review fixes", () => {
  const lead = () =>
    u({
      senderRole: "new_lead",
      contact: {
        matchedClientId: null,
        matchedWorkContactId: null,
        newPerson: { name: "Sam Sample", email: "sam@example.test", phone: null, company: null },
      },
      personalDetails: [{ detail: "Moving in June", followUpOn: "2026-04-01", quote: "moving in June" }],
    });
  const leadMail = () => input(lead(), { from_address: "sam@example.test" });
  const clientId = deterministicId(GRAPH, "client", 0);

  it("G: a created client is recorded after timeline and memory, from a fresh read; the timeline records no client update", async () => {
    const db = fakeDb();
    const out = await applyMessage(deps(db), leadMail());
    expect(out.parts).toEqual(["timeline", "memory", "client"]);
    expect(db.ledger("timeline").map((r) => r.table_name)).toEqual(["contact_activities"]);
    const [w] = db.ledger("client");
    expect(w).toMatchObject({ table_name: "clients", action: "insert", row_id: clientId });
    // The trigger's last contact is in the image: it matches the live row.
    expect((w.after_image as Row).last_contact_at).toBe("2026-03-09T12:00:00.000Z");
    expect(rowMatchesImage("clients", db.rows("clients")[0]!, w.after_image as Row)).toBe(true);
    for (const part of ["memory", "timeline", "client"]) expect(actionUndoBlocker(actionOf(db, part), UNDO_NOW)).toBeNull();
  });

  it("G: undo in the order memory, timeline, client goes through at each step and removes everything", async () => {
    const db = fakeDb();
    await applyMessage(deps(db), leadMail());
    const undoClient = db.admin as never;
    // The client first is refused: the timeline and notes still point at it.
    const early = await undoAIAction(undoClient, USER, `${GRAPH}:client`, { now: UNDO_NOW });
    expect(early.status).toBe("refused");

    for (const part of ["memory", "timeline", "client"]) {
      if (part === "client") {
        // At its turn the client image still matches the live row.
        const [w] = db.ledger("client");
        expect(rowMatchesImage("clients", db.rows("clients")[0]!, w.after_image as Row)).toBe(true);
      }
      const res = await undoAIAction(undoClient, USER, `${GRAPH}:${part}`, { now: UNDO_NOW });
      expect({ part, status: res.status, message: res.message }).toMatchObject({ part, status: "undone" });
    }
    expect(db.rows("clients")).toEqual([]);
    expect(db.rows("contact_activities")).toEqual([]);
    expect(db.rows("client_notes")).toEqual([]);
    expect(db.rows("contact_tasks")).toEqual([]);
  });

  it("G: a retry that finds the client made by this email treats it as made here", async () => {
    const db = fakeDb();
    // First run: the timeline insert fails after the client landed.
    db.failOn("contact_activities", "insert");
    await expect(applyMessage(deps(db), leadMail())).rejects.toThrow(/timeline/);
    expect(db.rows("clients")).toHaveLength(1);
    // Recorded anyway (re-review 3), so it is undoable even if every retry fails.
    expect(db.ledger("client").map((r) => r.action)).toEqual(["insert"]);
    db.rows("ai_run_writes").splice(0); // and a retry that lost it is handled too

    db.clearFailures();
    const out = await applyMessage(deps(db), leadMail());
    expect(out.parts).toEqual(["timeline", "memory", "client"]);
    expect(db.rows("clients")).toHaveLength(1);
    expect(db.ledger("timeline").map((r) => r.table_name)).toEqual(["contact_activities"]);
    expect(rowMatchesImage("clients", db.rows("clients")[0]!, db.ledger("client")[0]!.after_image as Row)).toBe(true);
    for (const part of ["memory", "timeline", "client"]) {
      expect((await undoAIAction(db.admin as never, USER, `${GRAPH}:${part}`, { now: UNDO_NOW })).status).toBe("undone");
    }
  });

  it("G: an existing client still gets its clients side-effect update on the timeline", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    await applyMessage(deps(db), input(u()));
    expect(db.ledger("timeline").map((r) => r.table_name)).toEqual(["contact_activities", "clients"]);
    expect(db.ledger("client")).toEqual([]);
  });

  const bill = {
    vendor: "Staples Canada", total: "$113.00", hst: "$14.74", businessOrPersonal: "business" as const,
    quote: "Total $113.00 HST $14.74", receiptDate: "2026-03-05", categoryKey: "office_supplies",
  };
  const billMail = () =>
    input(u({ senderRole: "receipt_or_bill", contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null }, receipt: bill }));
  const realDeps = (db: ReturnType<typeof fakeDb>) => ({ ...deps(db), applyReceipt: realApplyReceipt });

  it("H: a failure after the mail_receipts insert is completed on the retry", async () => {
    const db = fakeDb();
    db.failOn("receipt_expenses", "insert");
    await expect(applyMessage(realDeps(db), billMail())).rejects.toThrow(/expense insert/);
    expect(db.rows("mail_receipts")).toHaveLength(1);
    expect(db.ledger("receipt")).toHaveLength(1);
    expect(db.rows("receipt_expenses")).toHaveLength(0);

    db.clearFailures();
    await applyMessage(realDeps(db), billMail());
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect(db.rows("mail_receipts")).toHaveLength(1);
    expect(db.ledger("expense")).toHaveLength(1);
  });

  it("H: an undone expense is not made again, even when the receipt part's ledger row was lost", async () => {
    const db = fakeDb();
    await applyMessage(realDeps(db), billMail());
    expect(db.rows("receipt_expenses")).toHaveLength(1);
    expect((await undoAIAction(db.admin as never, USER, `${GRAPH}:expense`, { now: UNDO_NOW })).status).toBe("undone");
    expect(db.rows("receipt_expenses")).toHaveLength(0);

    await applyMessage(realDeps(db), billMail());
    expect(db.rows("receipt_expenses")).toHaveLength(0);
    // The receipt part's ledger row lost: still not made again.
    const keep = db.rows("ai_run_writes").filter((r) => r.tool_call_id !== `${GRAPH}:receipt`);
    db.rows("ai_run_writes").splice(0, Infinity, ...keep);
    await applyMessage(realDeps(db), billMail());
    expect(db.rows("receipt_expenses")).toHaveLength(0);
  });

  const lawyerMail = (from = "pat@example.test") =>
    input(
      u({
        senderRole: "lawyer",
        contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
        deal: { ref: { transactionId: "tx-1" }, evidence: "" },
        facts: [{ kind: "closing_date", value: "2026-03-30", quote: "closing moved to March 30", statesChange: true }],
      }),
      { from_address: from },
    );
  const tx = () => ({ id: "tx-1", user_id: USER, date: "2026-03-23", sale_price: 350000 });

  it("L: a lawyer reading from an address with no stored work contact raises a discrepancy flag", async () => {
    const db = fakeDb({ transactions: [tx()], work_contacts: [{ ...LAWYER, email: "someone.else@example.test" }, { ...LAWYER, id: "wc-2", user_id: "other-user" }] });
    const out = await applyMessage(deps(db), lawyerMail());
    expect(out.parts).not.toContain("deal");
    expect(db.rows("transactions")[0]!.date).toBe("2026-03-23");
    expect(db.rows("assistant_flags")).toEqual([expect.objectContaining({ kind: "discrepancy" })]);
  });

  it("L: a stored lawyer work contact (email matched ignoring case) moves the date", async () => {
    const db = fakeDb({ transactions: [tx()], work_contacts: [LAWYER] });
    const out = await applyMessage(deps(db), lawyerMail("PAT@example.test"));
    expect(out.parts).toContain("deal");
    expect(db.rows("transactions")[0]!.date).toBe("2026-03-30");
    expect(db.rows("assistant_flags")).toEqual([]);
  });

  it("L: a work contact Andrew has not trusted yet (the assistant saved it) does not count", async () => {
    const db = fakeDb({ transactions: [tx()], work_contacts: [{ ...LAWYER, confirmed_at: null }] });
    await applyMessage(deps(db), lawyerMail());
    expect(db.rows("transactions")[0]!.date).toBe("2026-03-23");
    expect(db.rows("assistant_flags")).toEqual([expect.objectContaining({ kind: "discrepancy" })]);
  });

  it("L: a work contact Andrew said No to does not count", async () => {
    const db = fakeDb({ transactions: [tx()], work_contacts: [{ ...LAWYER, confirmed_at: null, trust_declined_at: "2026-03-02T12:00:00Z" }] });
    await applyMessage(deps(db), lawyerMail());
    expect(db.rows("transactions")[0]!.date).toBe("2026-03-23");
    expect(db.rows("assistant_flags")).toEqual([expect.objectContaining({ kind: "discrepancy" })]);
  });

  it("L: a transaction coordinator Andrew trusts moves the date", async () => {
    const db = fakeDb({ transactions: [tx()], work_contacts: [{ ...LAWYER, role: "transaction_coordinator" }] });
    await applyMessage(deps(db), lawyerMail());
    expect(db.rows("transactions")[0]!.date).toBe("2026-03-30");
  });

  it("L: a stored inspector does not count", async () => {
    const db = fakeDb({ transactions: [tx()], work_contacts: [{ ...LAWYER, role: "inspector" }] });
    await applyMessage(deps(db), lawyerMail());
    expect(db.rows("transactions")[0]!.date).toBe("2026-03-23");
  });

  it("M2: a duplicateOf client that is archived gets no timeline or memory", async () => {
    const db = fakeDb({ clients: [{ ...CLIENT, id: "client-9", name: "Sam Sample", name_search: "sam sample", archived_at: "2026-03-01T00:00:00Z" }] });
    const out = await applyMessage(deps(db), leadMail());
    expect(out.parts).toEqual([]);
    expect(db.rows("contact_activities")).toEqual([]);
    expect(db.rows("client_notes")).toEqual([]);
  });

  it("M3: the new client gets the sender's address", async () => {
    const db = fakeDb();
    const noEmail = u({ ...lead(), contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Sam Sample", email: null, phone: "506-555-0100", company: null } } });
    await applyMessage(deps(db), input(noEmail, { from_address: "Lead.Form@Example.test" }));
    expect(db.rows("clients")[0]).toMatchObject({ email: "Lead.Form@Example.test" });
    expect(db.rows("clients")[0]).not.toHaveProperty("phone");
  });

  it("re-review 1: a lead whose email is not the sender's makes no client and one unsure_match flag", async () => {
    const db = fakeDb();
    await applyMessage(deps(db), input(lead(), { from_address: "leads@portal.example.test" }));
    expect(db.rows("clients")).toEqual([]);
    expect(db.rows("contact_activities")).toEqual([]);
    expect(db.rows("assistant_flags")).toEqual([expect.objectContaining({ kind: "unsure_match", deal_file_id: null })]);
  });

  it("re-review 2: several contacts on the sender's address: one Andrew trusts with a trusted role is enough, in any order", async () => {
    const untrusted = { confirmed_at: null };
    const cases: Array<{ contacts: Row[]; moves: boolean }> = [
      { contacts: [{ ...LAWYER, id: "wc-a", ...untrusted }, { ...LAWYER, id: "wc-b" }], moves: true },
      { contacts: [{ ...LAWYER, id: "wc-b" }, { ...LAWYER, id: "wc-a", ...untrusted }], moves: true },
      { contacts: [{ ...LAWYER, id: "wc-a", role: "inspector" }, { ...LAWYER, id: "wc-b" }], moves: true },
      { contacts: [{ ...LAWYER, id: "wc-a", ...untrusted }, { ...LAWYER, id: "wc-b", role: "inspector" }], moves: false },
      { contacts: [{ ...LAWYER, id: "wc-a", ...untrusted }, { ...LAWYER, id: "wc-b", ...untrusted }], moves: false },
    ];
    for (const c of cases) {
      const db = fakeDb({ transactions: [tx()], work_contacts: c.contacts });
      await applyMessage(deps(db), lawyerMail());
      expect({ contacts: c.contacts.map((x) => x.id), date: db.rows("transactions")[0]!.date }).toEqual({
        contacts: c.contacts.map((x) => x.id),
        date: c.moves ? "2026-03-30" : "2026-03-23",
      });
    }
  });

  it("re-review 2: no work contact lookup unless the email states a closing date change", async () => {
    for (const facts of [[], [{ kind: "closing_date" as const, value: "2026-03-30", quote: "closing on March 30", statesChange: false }]]) {
      const db = fakeDb({ transactions: [tx()], work_contacts: [LAWYER] });
      const mail = lawyerMail();
      mail.understanding = { ...mail.understanding, facts };
      await applyMessage(deps(db), mail);
      expect(db.calls.filter((x) => x.table === "work_contacts")).toEqual([]);
    }
    const db = fakeDb({ transactions: [tx()], work_contacts: [LAWYER] });
    await applyMessage(deps(db), lawyerMail());
    expect(db.calls.filter((x) => x.table === "work_contacts")).toHaveLength(1);
  });

  it("re-review 3: a created client is recorded even when memory throws, and undoes after a retry", async () => {
    const db = fakeDb();
    db.failOn("client_notes", "insert");
    await expect(applyMessage(deps(db), leadMail())).rejects.toThrow(/memory/);
    const [w] = db.ledger("client");
    expect(w).toMatchObject({ table_name: "clients", action: "insert", row_id: clientId });
    expect(rowMatchesImage("clients", db.rows("clients")[0]!, w.after_image as Row)).toBe(true);

    db.clearFailures();
    await applyMessage(deps(db), leadMail());
    expect(db.ledger("client")).toHaveLength(1);
    for (const part of ["memory", "timeline", "client"]) {
      expect((await undoAIAction(db.admin as never, USER, `${GRAPH}:${part}`, { now: UNDO_NOW })).status).toBe("undone");
    }
    expect(db.rows("clients")).toEqual([]);
  });

  it("re-review 3: a client recorded before its timeline landed gets the timeline's change recorded under the client part", async () => {
    const db = fakeDb();
    db.failOn("contact_activities", "insert");
    await expect(applyMessage(deps(db), leadMail())).rejects.toThrow(/timeline/);
    expect(db.ledger("client").map((r) => r.action)).toEqual(["insert"]);

    db.clearFailures();
    await applyMessage(deps(db), leadMail());
    // The timeline itself records no client update; the client part carries it.
    expect(db.ledger("timeline").map((r) => r.table_name)).toEqual(["contact_activities"]);
    expect(db.ledger("client").map((r) => r.action)).toEqual(["insert", "update"]);
    expect(actionUndoBlocker(actionOf(db, "client"), UNDO_NOW)).toBeNull();
    for (const part of ["memory", "timeline", "client"]) {
      const res = await undoAIAction(db.admin as never, USER, `${GRAPH}:${part}`, { now: UNDO_NOW });
      expect({ part, status: res.status, message: res.message }).toMatchObject({ part, status: "undone" });
    }
    expect(db.rows("clients")).toEqual([]);
  });
});

describe("leads from a lead source", () => {
  const LEAD = {
    name: "Sam Sample",
    email: "sam.sample@example.test",
    phone: "(506) 555-0142",
    property: "10 Example Court",
    message: "Evenings this week.",
    side: "buyer" as const,
    source: "REALTOR.ca",
  };
  const leadU = (over: Partial<MailUnderstanding> = {}) =>
    u({
      senderRole: "new_lead",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
      lead: { ...LEAD },
      replyOwed: true,
      draftReply: "Hi Sam, thanks for reaching out.",
      ...over,
    });
  const FUB = { from_address: "leads@followupboss.com", from_name: "Follow Up Boss", subject: "Lead assigned - Sam Sample - $249,900" };
  const ERIN = { id: "wc-erin", user_id: USER, name: "Erin Leader", email: "Erin@Team.Example.test", role: "other", confirmed_at: "2026-03-01T12:00:00Z", trust_declined_at: null };
  const FORWARD = { id: "mail-2", graph_id: "graph-fwd", from_address: "erin@team.example.test", from_name: "Erin Leader", subject: "Fwd: Showing request for 10 Example Court" };
  const tasks = (db: ReturnType<typeof fakeDb>) => db.rows("contact_tasks");

  it("creates the client from the lead, with a timeline line, a note and a high-priority follow-up due the day it arrived", async () => {
    const db = fakeDb();
    const out = await applyMessage(deps(db), input(leadU(), FUB));
    expect(out.parts).toEqual(["timeline", "memory", "client"]);
    const clients = db.rows("clients");
    expect(clients).toHaveLength(1);
    expect(clients[0]).toMatchObject({
      id: deterministicId(GRAPH, "client", 0),
      name: "Sam Sample",
      email: "sam.sample@example.test",
      phone: "(506) 555-0142",
      lead_source: "online",
      property_interest_type: "budget",
    });
    expect(db.rows("contact_activities")[0]).toMatchObject({ client_id: clients[0].id, description: "Lead from REALTOR.ca: 10 Example Court" });
    expect(db.rows("client_notes").map((r) => r.content)).toEqual(['New lead from REALTOR.ca, asking about 10 Example Court. Their message: "Evenings this week."']);
    expect(tasks(db)).toEqual([
      expect.objectContaining({ id: deterministicId(GRAPH, "memory", 1), client_id: clients[0].id, title: "Contact Sam Sample", due_date: "2026-03-09", priority: "high" }),
    ]);
    expect(db.rows("assistant_flags")).toEqual([]);
  });

  it("a referral source is saved as a referral lead", async () => {
    const db = fakeDb();
    await applyMessage(deps(db), input(leadU({ lead: { ...LEAD, source: "ReferralExchange" } }), FUB));
    expect(db.rows("clients")[0]).toMatchObject({ lead_source: "referral" });
  });

  it("a second email for the same lead (a trusted colleague's forward) gives one client and one follow-up", async () => {
    const db = fakeDb({ work_contacts: [ERIN] });
    await applyMessage(deps(db), input(leadU(), FUB));
    const out = await applyMessage(deps(db), input(leadU(), FORWARD));
    expect(db.rows("clients")).toHaveLength(1);
    expect(tasks(db)).toHaveLength(1);
    expect(tasks(db)[0].id).toBe(deterministicId(GRAPH, "memory", 1));
    // The forward still logs its line and note on the same client, and records no task.
    expect(out.parts).toEqual(["timeline", "memory"]);
    expect(db.rows("contact_activities").map((r) => r.client_id)).toEqual([db.rows("clients")[0].id, db.rows("clients")[0].id]);
    const fwdMemory = db.rows("ai_run_writes").filter((r) => r.tool_call_id === "graph-fwd:memory");
    expect(fwdMemory.map((r) => r.table_name)).toEqual(["client_notes"]);
  });

  it("a completed Contact item does not stop a new one", async () => {
    const db = fakeDb({ work_contacts: [ERIN] });
    await applyMessage(deps(db), input(leadU(), FUB));
    tasks(db)[0].completed_at = "2026-03-10T12:00:00Z";
    await applyMessage(deps(db), input(leadU(), FORWARD));
    expect(tasks(db)).toHaveLength(2);
  });

  it("a retry after the ledger was lost writes no second row and still records its own follow-up", async () => {
    const db = fakeDb();
    await applyMessage(deps(db), input(leadU(), FUB));
    db.rows("ai_run_writes").splice(0);
    const again = await applyMessage(deps(db), input(leadU(), FUB));
    expect(again.parts).toEqual(["timeline", "memory", "client"]);
    expect(db.rows("clients")).toHaveLength(1);
    expect(db.rows("contact_activities")).toHaveLength(1);
    expect(db.rows("client_notes")).toHaveLength(1);
    expect(tasks(db)).toHaveLength(1);
    // Its own earlier row is recorded, not skipped as a duplicate.
    expect(db.ledger("memory").map((r) => r.table_name)).toEqual(["client_notes", "contact_tasks"]);
    expect(db.ledger("memory")[1].row_id).toBe(deterministicId(GRAPH, "memory", 1));
  });

  it("a lead forwarded by someone Andrew has not trusted makes no client and one unsure_match flag", async () => {
    const db = fakeDb({ work_contacts: [{ ...ERIN, confirmed_at: null }] });
    const np = { name: "Sam Sample", email: "sam.sample@example.test", phone: null, company: null };
    await applyMessage(deps(db), input(leadU({ contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: np } }), FORWARD));
    expect(db.rows("clients")).toEqual([]);
    expect(tasks(db)).toEqual([]);
    expect(db.rows("assistant_flags").map((f) => f.kind)).toEqual(["unsure_match"]);
  });

  it("a trusted colleague's own email (not a forward) naming a lead is not a lead source", async () => {
    const db = fakeDb({ work_contacts: [ERIN] });
    await applyMessage(deps(db), input(leadU(), { ...FORWARD, subject: "Showing request for 10 Example Court" }));
    expect(db.rows("clients")).toEqual([]);
  });

  it("the follow-up check ignores case and spacing in the title", async () => {
    const db = fakeDb({ work_contacts: [ERIN] });
    await applyMessage(deps(db), input(leadU(), FUB));
    tasks(db)[0].title = "contact  SAM sample";
    await applyMessage(deps(db), input(leadU({ lead: { ...LEAD, name: "SAM  Sample" } }), FORWARD));
    expect(tasks(db)).toHaveLength(1);
  });

  it("a matched client that is the forwarder is not the lead: the lead gets its own client", async () => {
    const erinClient = { ...CLIENT, id: "client-erin", name: "Erin Leader", name_search: "erin leader", email: "erin@team.example.test" };
    const db = fakeDb({ work_contacts: [ERIN], clients: [erinClient] });
    await applyMessage(deps(db), input(leadU({ contact: { matchedClientId: "client-erin", matchedWorkContactId: null, newPerson: null } }), FORWARD));
    const sam = db.rows("clients").find((c) => c.name === "Sam Sample");
    expect(sam).toMatchObject({ email: "sam.sample@example.test" });
    expect(tasks(db)[0].client_id).toBe(sam!.id);
    expect(db.rows("contact_activities").map((a) => a.client_id)).toEqual([sam!.id]);
  });

  it("a matched client whose stored email is the lead's is used", async () => {
    const samClient = { ...CLIENT, id: "client-sam", name: "Samuel Sample", name_search: "samuel sample", email: "SAM.SAMPLE@example.test" };
    const db = fakeDb({ clients: [samClient] });
    await applyMessage(deps(db), input(leadU({ contact: { matchedClientId: "client-sam", matchedWorkContactId: null, newPerson: null } }), FUB));
    expect(db.rows("clients")).toHaveLength(1);
    expect(tasks(db)[0].client_id).toBe("client-sam");
  });

  it("when who is trusted can't be read, the apply throws (code only) and writes nothing; a retry finishes", async () => {
    const db = fakeDb({ work_contacts: [ERIN] });
    db.failOn("work_contacts", "select");
    const err = await applyMessage(deps(db), input(leadU(), FORWARD)).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("XX000");
    expect(err.message).not.toMatch(/Sam|erin/i);
    expect(db.rows("clients")).toEqual([]);
    expect(db.rows("assistant_flags")).toEqual([]);
    db.clearFailures();
    await applyMessage(deps(db), input(leadU(), FORWARD));
    expect(db.rows("clients")).toHaveLength(1);
  });

  it("a direct inquiry (the lead is the sender) is the sender path: a client from the sender, no lead follow-up", async () => {
    const db = fakeDb();
    const jane = { name: "Jane Doe", email: "jane@gmail.com", phone: null, property: "12 Main St", message: null, side: "buyer" as const, source: null };
    await applyMessage(deps(db), input(leadU({ lead: jane }), { from_address: "jane@gmail.com", from_name: "Jane Doe", subject: "12 Main St" }));
    expect(db.rows("clients")).toEqual([expect.objectContaining({ name: "Jane Doe", email: "jane@gmail.com", lead_source: "other" })]);
    expect(tasks(db)).toEqual([]);
    expect(db.rows("assistant_flags")).toEqual([]);
  });

  it("mail with no lead never reads work contacts for it", async () => {
    const db = fakeDb({ clients: [CLIENT] });
    await applyMessage(deps(db), input(u()));
    expect(db.calls.filter((c) => c.table === "work_contacts")).toEqual([]);
  });
});

describe("notice-only senders (Touchbase)", () => {
  it("a Touchbase email makes no client and raises no flag, even understood as a new lead naming a person", async () => {
    const db = fakeDb();
    const understanding = u({
      senderRole: "new_lead",
      contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: { name: "Touchbase", email: "touchbase@telmatik.com", phone: null, company: null } },
      lead: { name: "Jo Buyer", email: "jo@example.test", phone: null, property: "10 Example Court", message: null, side: "buyer", source: null },
    });
    const out = await applyMessage(deps(db), input(understanding, { from_address: "touchbase@telmatik.com", from_name: "Touchbase", subject: "Showing confirmation - Jo Agent" }));
    expect(out).toEqual({ parts: [], skipped: false });
    expect(db.rows("clients")).toEqual([]);
    expect(db.rows("contact_tasks")).toEqual([]);
    expect(db.rows("assistant_flags")).toEqual([]);
  });
});

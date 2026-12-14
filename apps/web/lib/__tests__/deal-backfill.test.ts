/**
 * runDealBackfill with an in-memory db and fake Graph, model and writers.
 * Made-up data, no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MailMessage } from "@agent-runway/core/types/database";
import type { GraphMessage, GraphAttachmentMeta } from "@/lib/microsoft/mail-client";
import type { MailDirectory, DealRef } from "@/lib/mail/triage";
import type { MailUnderstanding } from "@/lib/mail/understanding";

const fileDocs = vi.fn();
const linkPeople = vi.fn();
const raise = vi.fn();
const getOrCreate = vi.fn();
const record = vi.fn();

vi.mock("../mail/file-attachments", () => ({ fileEmailAttachments: (...a: unknown[]) => fileDocs(...a) }));
vi.mock("../mail/people-from-email", () => ({ linkPeopleFromEmail: (...a: unknown[]) => linkPeople(...a) }));
vi.mock("../mail/deal-flags", async (orig) => ({
  ...(await orig<typeof import("../mail/deal-flags")>()),
  raiseFlags: (...a: unknown[]) => raise(...a),
}));
vi.mock("@agent-runway/core/lib/deal-documents/deal-files", async (orig) => ({
  ...(await orig<typeof import("@agent-runway/core/lib/deal-documents/deal-files")>()),
  getOrCreateDealFile: (...a: unknown[]) => getOrCreate(...a),
}));
vi.mock("../mail/assistant-writes", async (orig) => ({
  ...(await orig<typeof import("../mail/assistant-writes")>()),
  recordAssistantWrites: (...a: unknown[]) => record(...a),
}));

import { fakeSupabase } from "@/lib/ai/__tests__/helpers/fake-supabase";
import {
  dealSearchQuery,
  mentionsDeal,
  runDealBackfill,
  supabaseDealBackfillDb,
  type BackfillDeal,
  type BackfillRow,
  type DealBackfillDb,
} from "@/lib/mail/deal-backfill";
import { dealBackfillLine } from "@/lib/mail/deal-backfill-summary";

const NOW = new Date("2026-12-10T15:00:00Z");
const USER = "00000000-0000-4000-8000-000000000001";
const PIPE: DealRef = { pipelineDealId: "00000000-0000-4000-8000-0000000000d1" };
const OTHER: DealRef = { pipelineDealId: "00000000-0000-4000-8000-0000000000d2" };
const TX: DealRef = { transactionId: "00000000-0000-4000-8000-0000000000t1" };
const CLIENT_ID = "00000000-0000-4000-8000-0000000000c1";

const PIPE_DEAL: BackfillDeal = {
  kind: "pipeline",
  address: "10 Example Court",
  closeDate: "2027-01-15",
  price: 400000,
  clientName: "Sam Example",
};

class FakeDb implements DealBackfillDb {
  deal: BackfillDeal | null = PIPE_DEAL;
  directory: MailDirectory = {
    clients: [{ id: CLIENT_ID, name: "Sam Example", email: "sam@example.test" }],
    workContacts: [],
    deals: [],
  };
  messages: MailMessage[] = [];
  fileExists = false;
  onFile = new Set<string>();
  private seq = 0;

  async loadDeal() {
    return this.deal;
  }
  async loadDirectory() {
    return this.directory;
  }
  async storedMessages(userId: string, graphIds: string[]) {
    return this.messages.filter((m) => m.user_id === userId && graphIds.includes(m.graph_id)).map((m) => ({ ...m }));
  }
  async insertMessages(rows: BackfillRow[]) {
    for (const r of rows) {
      if (this.messages.some((m) => m.user_id === r.user_id && m.graph_id === r.graph_id)) continue;
      this.messages.push({
        id: `row-${++this.seq}`,
        understanding: null,
        model: null,
        error: null,
        understood_at: null,
        created_at: NOW.toISOString(),
        ...r,
      } as MailMessage);
    }
  }
  async claim(_userId: string, id: string, claimedAt: string) {
    const m = this.messages.find((x) => x.id === id);
    if (!m || !["pending", "processing", "error"].includes(m.status)) return null;
    Object.assign(m, { status: "processing", claimed_at: claimedAt });
    return { ...m };
  }
  async markUnderstood(id: string, patch: { understanding: unknown; model: string; understood_at: string; applied_at?: string }) {
    Object.assign(this.messages.find((x) => x.id === id)!, { status: "understood", error: null, ...patch });
  }
  async markError(id: string, error: string) {
    Object.assign(this.messages.find((x) => x.id === id)!, { status: "error", error });
  }
  async dealFileExists() {
    return this.fileExists;
  }
  async docTypesOnFile() {
    return new Set(this.onFile);
  }
  alreadyAppliedCalls: string[] = [];
  async alreadyApplied(_userId: string, _ref: DealRef, graphId: string) {
    this.alreadyAppliedCalls.push(graphId);
    return appliedIds.has(graphId);
  }
}

function gm(id: string, over: Partial<GraphMessage> = {}): GraphMessage {
  return {
    id,
    conversationId: `conv-${id}`,
    subject: `Offer on 10 Example Court (${id})`,
    from: { emailAddress: { address: "lawyer@example.test", name: "Lee Lawyer" } },
    toRecipients: [{ emailAddress: { address: "agent@example.test" } }],
    receivedDateTime: "2026-11-01T14:00:00Z",
    hasAttachments: true,
    body: { contentType: "text", content: "Please find the agreement attached." },
    ...over,
  };
}

const ATT: GraphAttachmentMeta = { id: "att-1", name: "Agreement.pdf", contentType: "application/pdf", size: 80_000, isInline: false };

function understanding(over: Partial<MailUnderstanding> = {}): MailUnderstanding {
  return {
    senderRole: "lawyer",
    contact: { matchedClientId: null, matchedWorkContactId: null, newPerson: null },
    deal: { ref: PIPE, evidence: "address" },
    facts: [],
    personalDetails: [],
    documents: [{ attachmentName: "Agreement.pdf", docType: "agreement_of_purchase_and_sale" }],
    signingNotice: null,
    receipt: null,
    lead: null,
    replyOwed: false,
    draftReply: null,
    confidence: { contact: "high", deal: "high" },
    ...over,
  };
}

function setup(messages: GraphMessage[], opts: { u?: (id: string) => MailUnderstanding; now?: () => Date } = {}) {
  const db = new FakeDb();
  const graph = {
    searchMessages: vi.fn(async () => messages),
    listAttachments: vi.fn(async () => [ATT]),
    getAttachmentBytes: vi.fn(),
  };
  const understand = vi.fn(async (msg: { subject: string | null }, ..._rest: unknown[]) => ({
    understanding: (opts.u ?? (() => understanding()))(msg.subject ?? ""),
    model: "claude-sonnet-5-5",
  }));
  const deps = { admin: {} as never, db, graph: graph as never, understand: understand as never, now: opts.now ?? (() => NOW) };
  const input = {
    userId: USER,
    accessToken: "tok",
    dealRef: PIPE,
    ownAddresses: ["agent@example.test"],
    deadlineMs: NOW.getTime() + 240_000,
  };
  return { db, graph, understand, run: (over: Partial<typeof input> = {}) => runDealBackfill(deps, { ...input, ...over }) };
}

/** Files by attachment name, once per message: a repeat is a duplicate. */
const filedKeys = new Set<string>();
/** Messages an earlier run wrote for (what the ledger would show). */
const appliedIds = new Set<string>();

beforeEach(() => {
  vi.clearAllMocks();
  filedKeys.clear();
  appliedIds.clear();
  getOrCreate.mockResolvedValue({ id: "file-1" });
  fileDocs.mockImplementation(async (_deps: unknown, input: { message: { graph_id: string }; documents: { attachmentName: string }[] }) => {
    let filed = 0;
    let duplicates = 0;
    for (const d of input.documents) {
      const key = `${input.message.graph_id}:${d.attachmentName}`;
      if (filedKeys.has(key)) duplicates++;
      else {
        filedKeys.add(key);
        appliedIds.add(input.message.graph_id);
        filed++;
      }
    }
    return { filed, duplicates, skipped: [] };
  });
  linkPeople.mockResolvedValue({ created: 1, linked: 1 });
  raise.mockImplementation(async (_d: unknown, input: { flags: unknown[] }) => input.flags.length);
});

describe("supabaseDealBackfillDb, a transaction whose file sits on its pipeline deal", () => {
  const PD = "00000000-0000-4000-8000-0000000000d9";
  const tables = () => ({
    transactions: [{ id: (TX as { transactionId: string }).transactionId, user_id: USER, pipeline_deal_id: PD }],
    deal_files: [{ id: "file-pd", user_id: USER, pipeline_deal_id: PD, transaction_id: null }],
    deal_documents: [{ id: "doc-1", user_id: USER, deal_file_id: "file-pd", source_message_id: "m1" }],
    ai_run_writes: [],
  });
  it("finds the file through the pipeline deal", async () => {
    const db = supabaseDealBackfillDb(fakeSupabase(tables()).client);
    expect(await db.dealFileExists(USER, TX)).toBe(true);
  });
  it("sees a document already filed from the message", async () => {
    const db = supabaseDealBackfillDb(fakeSupabase(tables()).client);
    expect(await db.alreadyApplied(USER, TX, "m1")).toBe(true);
    expect(await db.alreadyApplied(USER, TX, "m2")).toBe(false);
  });
});

describe("dealSearchQuery", () => {
  it("is the leading number and the first street word", () => {
    expect(dealSearchQuery("10 Example Court")).toBe("10 Example");
    expect(dealSearchQuery("  250  Main Street, Saint John")).toBe("250 Main");
  });
  it("is null without a leading number", () => {
    expect(dealSearchQuery("Example Court")).toBeNull();
    expect(dealSearchQuery("")).toBeNull();
  });
});

describe("runDealBackfill", () => {
  it("files, links and counts an email understood to this deal", async () => {
    const { db, run, understand } = setup([gm("m1")]);
    const r = await run();
    expect(r).toEqual({
      found: 1, processed: 1, filed: 1, duplicates: 0, peopleCreated: 1, peopleLinked: 1,
      flags: 0, otherDeal: 0, skipped: 0, partial: false, errors: 0,
    });
    expect(understand).toHaveBeenCalledTimes(1);
    const row = db.messages[0]!;
    expect(row).toMatchObject({ status: "understood", folder: "inbox", model: "claude-sonnet-5-5" });
    expect(row.claimed_at).toBe(NOW.toISOString());
    expect(fileDocs.mock.calls[0][1]).toMatchObject({ userId: USER, dealRef: PIPE, message: { graph_id: "m1" } });
    expect(linkPeople.mock.calls[0][1]).toMatchObject({ dealFileId: "file-1", message: { graph_id: "m1" } });
  });

  it("stamps applied_at when it marks a row understood, so the 5-minute run never applies it", async () => {
    const { db, run } = setup([gm("m1")]);
    await run();
    expect(db.messages[0]!.applied_at).toBe(NOW.toISOString());
  });

  it("inserts new rows as processing with a claim, so the cron leaves them alone", async () => {
    const { db, run } = setup([gm("m1")]);
    const statuses: string[] = [];
    const orig = db.insertMessages.bind(db);
    db.insertMessages = async (rows) => {
      statuses.push(...rows.map((x) => `${x.status}:${x.claimed_at}`));
      return orig(rows);
    };
    await run();
    expect(statuses).toEqual([`processing:${NOW.toISOString()}`]);
  });

  it("excludes a 10 Example Road email for a 10 Example Court deal", async () => {
    const { run, understand } = setup([
      gm("road", { subject: "Showing at 10 Example Road", body: { contentType: "text", content: "See you at 10 Example Road." } }),
      gm("court"),
      gm("none", { subject: "Hello", body: { contentType: "text", content: "Nothing about the house." } }),
    ]);
    const r = await run();
    expect(r.found).toBe(1);
    expect(understand).toHaveBeenCalledTimes(1);
  });

  it("keeps only messages in the window", async () => {
    const { run } = setup([gm("old", { receivedDateTime: "2026-01-01T00:00:00Z" }), gm("new")]);
    expect((await run()).found).toBe(1);
  });

  it("uses date - 150 to date + 90 days for a transaction", async () => {
    const { db, run } = setup([
      gm("before", { receivedDateTime: "2026-02-15T00:00:00Z" }),
      gm("in", { receivedDateTime: "2026-07-01T00:00:00Z" }),
      // A commission EFT 80 days after closing is still this deal's mail.
      gm("eft", { receivedDateTime: "2026-10-20T00:00:00Z" }),
      gm("after", { receivedDateTime: "2026-11-05T00:00:00Z" }),
    ], { u: () => understanding({ deal: { ref: TX, evidence: "" } }) });
    db.deal = { kind: "transaction", address: "10 Example Court", closeDate: "2026-08-01", price: 400000, clientName: null };
    const r = await run({ dealRef: TX });
    expect(r.found).toBe(2);
    expect(r.filed).toBe(2);
  });

  it("asks the search for up to 500 messages", async () => {
    const { graph, run } = setup([gm("m1")]);
    await run();
    expect(graph.searchMessages).toHaveBeenCalledWith("tok", "10 Example", { maxResults: 500 });
  });

  it("writes nothing for an understanding that points at another deal", async () => {
    const { run } = setup([gm("m1")], { u: () => understanding({ deal: { ref: OTHER, evidence: "" } }) });
    const r = await run();
    expect(r.otherDeal).toBe(1);
    expect(r.filed).toBe(0);
    expect(fileDocs).not.toHaveBeenCalled();
    expect(linkPeople).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
    expect(getOrCreate).not.toHaveBeenCalled();
  });

  it("applies a null deal when this deal was the only candidate", async () => {
    const { run } = setup([gm("m1")], { u: () => understanding({ deal: { ref: null, evidence: "" } }) });
    const r = await run();
    expect(r.otherDeal).toBe(0);
    expect(r.filed).toBe(1);
  });

  it("a client-only email files its attachment when understood to this deal", async () => {
    const { run, understand } = setup([gm("m1", { from: { emailAddress: { address: "sam@example.test", name: "Sam Example" } } })], {
      u: () => understanding({ senderRole: "client", contact: { matchedClientId: CLIENT_ID, matchedWorkContactId: null, newPerson: null } }),
    });
    const r = await run();
    expect(understand.mock.calls[0][1]).toEqual({ clients: [CLIENT_ID], workContacts: [], deals: [PIPE] });
    expect((understand.mock.calls[0][2] as MailDirectory).deals).toEqual([
      { ref: PIPE, address: "10 Example Court", clientName: "Sam Example" },
    ]);
    expect(r.filed).toBe(1);
  });

  it("a re-run understands nothing again and files nothing new", async () => {
    const { db, run, understand } = setup([gm("m1"), gm("m2", { receivedDateTime: "2026-11-02T14:00:00Z" })]);
    const first = await run();
    expect(first.filed).toBe(2);
    expect(understand).toHaveBeenCalledTimes(2);
    fileDocs.mockClear();
    const second = await run();
    expect(understand).toHaveBeenCalledTimes(2);
    expect(second).toMatchObject({ found: 2, processed: 2, filed: 0, duplicates: 0, partial: false });
    expect(fileDocs).not.toHaveBeenCalled();
    expect(db.messages).toHaveLength(2);
  });

  it("retries a stored message left in error", async () => {
    const { db, run, understand } = setup([gm("m1")]);
    await db.insertMessages([{
      user_id: USER, graph_id: "m1", conversation_id: null, folder: "inbox", from_address: "lawyer@example.test",
      from_name: "Lee Lawyer", to_addresses: [], cc_addresses: [], subject: "Offer on 10 Example Court",
      received_at: "2026-11-01T14:00:00Z", body_text: "Attached.", has_attachments: true, attachments: [ATT],
      status: "error", skip_reason: null, claimed_at: null,
    }]);
    const r = await run();
    expect(understand).toHaveBeenCalledTimes(1);
    expect(db.messages[0]).toMatchObject({ status: "understood" });
    expect(r.filed).toBe(1);
  });

  it("marks a failed understanding as error and carries on", async () => {
    const { db, run, understand } = setup([gm("m1"), gm("m2", { receivedDateTime: "2026-11-02T14:00:00Z" })]);
    understand.mockRejectedValueOnce(new Error("model down"));
    const r = await run();
    expect(db.messages.find((m) => m.graph_id === "m1")).toMatchObject({ status: "error", error: "model down" });
    expect(r.processed).toBe(1);
    expect(r.filed).toBe(1);
  });

  it("stores a newsletter as skipped and does not understand it", async () => {
    const { db, run, understand } = setup([
      gm("news", { from: { emailAddress: { address: "promo@example.test" } }, body: { contentType: "text", content: "10 Example Court listing. Unsubscribe here." } }),
    ]);
    const r = await run();
    expect(r.skipped).toBe(1);
    expect(understand).not.toHaveBeenCalled();
    expect(db.messages[0]).toMatchObject({ status: "skipped", skip_reason: "newsletter" });
  });

  it("stores mail from an own address as sent", async () => {
    const { db, run } = setup([gm("m1", { from: { emailAddress: { address: "Agent@Example.test" } } })]);
    await run();
    expect(db.messages[0]!.folder).toBe("sent");
  });

  it("understands at most 60 messages and sets partial", async () => {
    const msgs = Array.from({ length: 61 }, (_, i) =>
      gm(`m${i}`, { receivedDateTime: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString() }),
    );
    const { run, understand } = setup(msgs);
    const r = await run();
    expect(understand).toHaveBeenCalledTimes(60);
    expect(r.partial).toBe(true);
    expect(r.processed).toBe(60);
  });

  it("understands the oldest first", async () => {
    const { run, understand } = setup([
      gm("late", { subject: "late 10 Example Court", receivedDateTime: "2026-11-05T00:00:00Z" }),
      gm("early", { subject: "early 10 Example Court", receivedDateTime: "2026-11-01T00:00:00Z" }),
    ]);
    await run();
    expect((understand.mock.calls[0][0] as { subject: string }).subject).toMatch(/^early/);
  });

  it("stops starting new work after the deadline and sets partial", async () => {
    let t = NOW.getTime();
    const { run, understand } = setup([gm("m1"), gm("m2", { receivedDateTime: "2026-11-02T14:00:00Z" })], {
      now: () => new Date(t),
    });
    understand.mockImplementation(async () => {
      t += 300_000;
      return { understanding: understanding(), model: "claude-sonnet-5-5" };
    });
    const r = await run();
    expect(understand).toHaveBeenCalledTimes(1);
    expect(r.partial).toBe(true);
  });

  it("raises a discrepancy flag and a signing flag only when nothing was filed", async () => {
    const { run } = setup([gm("m1")], {
      u: () => understanding({
        documents: [],
        facts: [{ kind: "price", value: "$395,000", quote: "price of $395,000", statesChange: false }],
        signingNotice: { documentName: "Amendment", signedBy: ["Sam"] },
      }),
    });
    const r = await run();
    expect(r.flags).toBe(2);
    const input = raise.mock.calls[0][1] as { flags: { kind: string }[]; mailMessageId: string; messageGraphId: string; dealFileId: string };
    expect(input.flags.map((f) => f.kind)).toEqual(["discrepancy", "signing_link"]);
    expect(input).toMatchObject({ mailMessageId: "row-1", messageGraphId: "m1", dealFileId: "file-1" });
  });

  it("raises no signing flag when that document type is already on file", async () => {
    const mk = () => understanding({ documents: [], signingNotice: { documentName: "10 Example - Listing Agreement", signedBy: ["Sam"] } });
    const a = setup([gm("m1")], { u: mk });
    a.db.onFile.add("listing_agreement");
    await a.run();
    const kinds = (raise.mock.calls.at(-1)?.[1] as { flags: { kind: string }[] }).flags.map((f) => f.kind);
    expect(kinds).not.toContain("signing_link");
    raise.mockClear();
    const b = setup([gm("m1")], { u: mk });
    const r = await b.run();
    expect(r.flags).toBe(1);
    expect((raise.mock.calls.at(-1)?.[1] as { flags: { kind: string }[] }).flags.map((f) => f.kind)).toEqual(["signing_link"]);
  });

  it("raises no discrepancy for a co-op agent's offer at another price and date", async () => {
    const { run } = setup([gm("m1", { from: { emailAddress: { address: "coop@example.test", name: "Cory Coop" } } })], {
      u: () => understanding({
        senderRole: "co_op_agent",
        documents: [],
        facts: [
          { kind: "price", value: "$385,000", quote: "offer of $385,000", statesChange: false },
          { kind: "closing_date", value: "2027-02-01", quote: "closing February 1", statesChange: false },
        ],
      }),
    });
    const r = await run();
    expect(r.flags).toBe(0);
    const flags = (raise.mock.calls[0]?.[1] as { flags: unknown[] } | undefined)?.flags ?? [];
    expect(flags).toEqual([]);
  });

  it("raises the closing-date flag for a lawyer's confirmation on another date", async () => {
    const { run } = setup([gm("m1")], {
      u: () => understanding({
        senderRole: "lawyer",
        documents: [],
        facts: [{ kind: "closing_date", value: "2027-01-20", quote: "closing is confirmed for January 20", statesChange: false }],
      }),
    });
    const r = await run();
    expect(r.flags).toBe(1);
    const input = raise.mock.calls[0][1] as { flags: { kind: string; details: { field: string } }[] };
    expect(input.flags).toHaveLength(1);
    expect(input.flags[0]).toMatchObject({ kind: "discrepancy", details: { field: "closing_date" } });
  });

  it("records the deal file in the ledger when it creates it", async () => {
    const { db, run } = setup([gm("m1")]);
    getOrCreate.mockImplementation(async () => {
      db.fileExists = true;
      return { id: "file-1" };
    });
    await run();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][2]).toBe("m1");
    expect(record.mock.calls[0][3]).toBe("documents");
    expect(record.mock.calls[0][4][0]).toMatchObject({ table: "deal_files", rowId: "file-1", action: "insert" });
  });

  it("finds nothing for an address without a number", async () => {
    const { db, run, graph } = setup([gm("m1")]);
    db.deal = { ...PIPE_DEAL, address: "Example Court" };
    const r = await run();
    expect(r.found).toBe(0);
    expect(r.noStreetNumber).toBe(true);
    expect(graph.searchMessages).not.toHaveBeenCalled();
  });

  it("a re-run reaches new mail first and does not redo finished mail", async () => {
    const old = Array.from({ length: 5 }, (_, i) =>
      gm(`old${i}`, { receivedDateTime: new Date(Date.UTC(2026, 9, 1 + i)).toISOString() }),
    );
    const first = setup(old);
    await first.run();
    expect(first.understand).toHaveBeenCalledTimes(5);
    fileDocs.mockClear();
    // The new email sorts last by date, but it still comes first.
    const fresh = gm("new", { receivedDateTime: "2026-11-20T00:00:00Z" });
    const deps2 = setup([...old, fresh]);
    deps2.db.messages = first.db.messages;
    const r = await deps2.run();
    expect(deps2.understand).toHaveBeenCalledTimes(1);
    expect(fileDocs).toHaveBeenCalledTimes(1);
    expect(fileDocs.mock.calls[0][1]).toMatchObject({ message: { graph_id: "new" } });
    expect(deps2.db.alreadyAppliedCalls.sort()).toEqual(["old0", "old1", "old2", "old3", "old4"]);
    expect(r).toMatchObject({ found: 6, processed: 6, filed: 1, partial: false });
  });

  it("does not start the model call with under 15 s left", async () => {
    const { run, understand, db } = setup([gm("m1")]);
    const r = await run({ deadlineMs: NOW.getTime() + 12_000 });
    expect(understand).not.toHaveBeenCalled();
    expect(fileDocs).not.toHaveBeenCalled();
    expect(r.partial).toBe(true);
    expect(db.messages[0]!.status).toBe("processing");
  });

  it("gives the model a timeout inside the time left", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    const { run } = setup([gm("m1")]);
    await run({ deadlineMs: NOW.getTime() + 40_000 });
    expect(spy).toHaveBeenCalledWith(30_000);
    spy.mockRestore();
  });

  it("does not file when the deadline passed during the model call", async () => {
    let t = NOW.getTime();
    const { db, run, understand } = setup([gm("m1")], { now: () => new Date(t) });
    understand.mockImplementation(async () => {
      t += 50_000;
      return { understanding: understanding(), model: "claude-sonnet-5-5" };
    });
    const r = await run({ deadlineMs: NOW.getTime() + 40_000 });
    expect(understand).toHaveBeenCalledTimes(1);
    expect(fileDocs).not.toHaveBeenCalled();
    expect(r.partial).toBe(true);
    expect(db.messages[0]!.status).toBe("understood");
  });

  it("throws when the deal is not found", async () => {
    const { db, run } = setup([gm("m1")]);
    db.deal = null;
    await expect(run()).rejects.toThrow(/deal/i);
  });
});

describe("dealBackfillLine", () => {
  const base = {
    found: 28, processed: 28, filed: 7, duplicates: 2, peopleCreated: 1, peopleLinked: 3,
    flags: 2, otherDeal: 0, skipped: 0, partial: false,
  };
  it("reads like the brief's example", () => {
    expect(dealBackfillLine(base)).toBe(
      "Found 28 emails. Filed 7 documents (2 already on file). Added 3 people. 2 things need your eye on the Assistant page.",
    );
  });
  it("handles one of each, nothing new, and a partial run", () => {
    expect(dealBackfillLine({ ...base, found: 1, filed: 1, duplicates: 0, peopleLinked: 1, flags: 1 })).toBe(
      "Found 1 email. Filed 1 document. Added 1 person. 1 thing needs your eye on the Assistant page.",
    );
    expect(dealBackfillLine({ ...base, filed: 0, duplicates: 4, peopleLinked: 0, flags: 0, partial: true })).toBe(
      "Found 28 emails. No new documents (4 already on file). There is more to read. Run it again to carry on.",
    );
    expect(dealBackfillLine({ ...base, found: 0 })).toBe("No emails about this address turned up.");
  });
  it("says when emails couldn't be read", () => {
    expect(dealBackfillLine({ ...base, found: 26, processed: 0, filed: 0, duplicates: 0, peopleLinked: 0, flags: 0, errors: 26 })).toBe(
      "Found 26 emails. No new documents. 26 emails couldn't be read. Try again in a few minutes.",
    );
    expect(dealBackfillLine({ ...base, errors: 1 })).toContain("1 email couldn't be read.");
  });
});

describe("mentionsDeal", () => {
  it("treats a short form of the same street type as the same street", () => {
    expect(mentionsDeal("Offer on 10 Example Ct today", "10 Example Court")).toBe(true);
    expect(mentionsDeal("Offer on 10 Example Ct. today", "10 Example Court")).toBe(true);
    expect(mentionsDeal("Offer on 10 Example Rd today", "10 Example Court")).toBe(false);
  });
  it("counts a bare number and street name", () => {
    expect(mentionsDeal("About 10 Example, the offer is in", "10 Example Court")).toBe(true);
    expect(mentionsDeal("About 10 Example", "10 Example Court")).toBe(true);
    expect(mentionsDeal("About 110 Example", "10 Example Court")).toBe(false);
  });
  it("counts any mention when the deal's street type is not in the table", () => {
    expect(mentionsDeal("See 10 Example Road", "10 Example Mews")).toBe(true);
  });
});

describe("dealBackfillLine without a street number", () => {
  it("asks for one", () => {
    expect(
      dealBackfillLine({
        found: 0, processed: 0, filed: 0, duplicates: 0, peopleCreated: 0, peopleLinked: 0,
        flags: 0, otherDeal: 0, skipped: 0, partial: false, noStreetNumber: true,
      }),
    ).toBe("This deal's address needs a street number to search your email.");
  });
});

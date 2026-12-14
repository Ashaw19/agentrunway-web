/**
 * Acting on one understood email: the executor for planApply's plan. Reads
 * the deal, its open conditions and the vendor rule, asks the planner what to
 * write, then runs each part in order: client, timeline, memory, deal,
 * documents, people, flags, receipt.
 *
 * A part runs only while the ledger (ai_run_writes) has no row for it, so a
 * retry never repeats a finished part. Documents and the receipt are the
 * exceptions: filing is safe to repeat, and applyReceipt handles its own
 * repeats (it never makes again an expense that was undone).
 *
 * A client created by this email is recorded last, after its timeline and
 * memory, from a fresh read: the timeline's trigger changes the client row, and
 * undo compares the whole row. So the timeline part records no client update
 * for it, and undo runs memory, then timeline, then client. If timeline or
 * memory throws, the client is still recorded (fresh read) before the error
 * goes on, so it is always undoable; when a retry's timeline then changes it,
 * that change is added to the client part as an update (undo nets the two
 * into one created row with the latest image). Every insert here carries an id made
 * from the email's Graph id, the part and a number (deterministicId), so a
 * retry after the row landed but its ledger row did not finds the row and
 * records it rather than writing a second one. A part's ledger rows are
 * written only once the whole part is done.
 *
 * A lead from a lead source (lead-sources.ts) makes or finds its client, and
 * its "Contact <name>" Checklist item is skipped while the client already has
 * an open one with that title from the last 7 days (the same lead often comes
 * twice: a notice and a colleague's forward).
 *
 * A write error throws to the caller after the parts before it were recorded.
 * Documents, people and flags log and swallow their own errors, as in the
 * deal backfill. Logs carry ids and error codes only, never email content.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { DbClient } from "@agent-runway/core/lib/db-client";
import { findDealFile, getOrCreateDealFile } from "@agent-runway/core/lib/deal-documents/deal-files";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import {
  writeClient,
  writeContactActivity,
  writeContactTask,
  writeDealCloseDate,
  writeTransactionCloseDate,
  type WriteOutcome,
} from "@agent-runway/core/lib/record-writers";
import type { MailMessage } from "@agent-runway/core/types/database";
import type { getAttachmentBytes } from "@/lib/microsoft/mail-client";
import { TRUSTED_WORK_ROLES, planApply, statesClosingDateChange, vendorKey, type ApplyPlan, type DealSnapshot } from "./apply-plan";
import { partRecorded, recordAssistantWrites, type AssistantWrite, type AssistantWritePart } from "./assistant-writes";
import { raiseFlags, signingDocType, signingFlag, type RaisableFlag } from "./deal-flags";
import { fileEmailAttachments } from "./file-attachments";
import { isLeadSource, readTrustedForwarders } from "./lead-sources";
import { linkPeopleFromEmail } from "./people-from-email";
import type { DealRef } from "./triage";
import type { MailUnderstanding } from "./understanding";

/** What the receipt step (apply-receipt.ts) is handed. */
export interface ApplyReceiptInput {
  admin: SupabaseClient;
  graph: { getAttachmentBytes: typeof getAttachmentBytes };
  accessToken: string;
  userId: string;
  message: Pick<MailMessage, "id" | "graph_id" | "received_at" | "attachments">;
  receipt: NonNullable<MailUnderstanding["receipt"]>;
  decision: "business" | "personal" | "ask";
  decidedBy: "assistant" | "vendor_rule";
}

export interface ApplyMessageDeps {
  admin: SupabaseClient;
  graph: { getAttachmentBytes: typeof getAttachmentBytes };
  accessToken: string;
  now: () => Date;
  applyReceipt: (input: ApplyReceiptInput) => Promise<void>;
}

export interface ApplyMessageInput {
  userId: string;
  ownAddresses: string[];
  message: Pick<MailMessage, "id" | "graph_id" | "folder" | "from_address" | "from_name" | "subject" | "received_at" | "attachments">;
  understanding: MailUnderstanding;
}

export interface ApplyMessageResult {
  /** The parts that ran on this call (recorded or empty parts are left out). */
  parts: AssistantWritePart[];
  skipped: boolean;
}

type Row = Record<string, unknown>;
type DbError = { code?: string; message?: string } | null;

/**
 * A uuid made from sha256 of `<graphId>:<part>:<n>`, version 5 and variant
 * bits set, so the same email's same write always gets the same row id.
 */
export function deterministicId(graphId: string, part: string, n: number): string {
  const h = createHash("sha256").update(`${graphId}:${part}:${n}`).digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** An error that names the part and the database code, never the email. */
function partError(part: AssistantWritePart, code: string | undefined): Error {
  return new Error(`[apply-message] ${part} failed: ${code || "refused"}`);
}

function check(part: AssistantWritePart, error: DbError): void {
  if (error) throw partError(part, error.code);
}

function must(part: AssistantWritePart, outcome: WriteOutcome): void {
  if (!outcome.ok) throw partError(part, outcome.code);
}

async function readRow(admin: SupabaseClient, part: AssistantWritePart, table: string, userId: string, id: string, columns = "*"): Promise<Row | null> {
  const { data, error } = await admin.from(table).select(columns).eq("id", id).eq("user_id", userId).maybeSingle();
  check(part, error as DbError);
  return (data as Row | null) ?? null;
}

/**
 * The trusted role of a stored work contact this address belongs to (the
 * user's own, email matched ignoring case), or null. Only a person Andrew
 * trusts (confirmed_at set: entered by him, or a Yes on the morning list) may
 * move a closing date; anyone the email assistant saved itself waits for his
 * answer. With several contacts on the address, any trusted one is enough.
 */
async function senderWorkRole(admin: SupabaseClient, userId: string, fromAddress: string | null): Promise<string | null> {
  const from = fromAddress?.trim().toLowerCase();
  if (!from) return null;
  const { data, error } = await admin
    .from("work_contacts")
    .select("id, email, role, confirmed_at")
    .eq("user_id", userId);
  check("deal", error as DbError);
  const trusted = ((data ?? []) as Row[]).find(
    (c) =>
      !!c.confirmed_at &&
      typeof c.email === "string" &&
      c.email.trim().toLowerCase() === from &&
      TRUSTED_WORK_ROLES.has(String(c.role ?? "")),
  );
  return trusted ? String(trusted.role) : null;
}

/** The client's id when the row is there and not archived (in the Hangar), else null. */
async function liveClient(admin: SupabaseClient, userId: string, id: string): Promise<string | null> {
  const row = await readRow(admin, "client", "clients", userId, id, "id, archived_at");
  return row && !row.archived_at ? id : null;
}

function atlanticDayOf(iso: string | null | undefined, fallback: Date): string {
  const t = iso ? Date.parse(iso) : NaN;
  return atlanticISODate(Number.isFinite(t) ? new Date(t) : fallback);
}

// ── Reads for the plan ──────────────────────────────────────────────────────

async function loadDeal(admin: SupabaseClient, userId: string, ref: DealRef): Promise<{ snapshot: DealSnapshot; row: Row } | null> {
  const pipeline = "pipelineDealId" in ref;
  const { data, error } = await admin
    .from(pipeline ? "pipeline_deals" : "transactions")
    .select("*")
    .eq("id", pipeline ? ref.pipelineDealId : ref.transactionId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw partError("deal", (error as DbError)?.code);
  const row = data as Row | null;
  if (!row) return null;
  const num = (v: unknown) => (v == null ? null : Number(v));
  const snapshot: DealSnapshot = pipeline
    ? { kind: "pipeline", id: String(row.id), expectedCloseDate: (row.expected_close_date as string | null) ?? null, estimatedPrice: num(row.estimated_price) }
    : { kind: "transaction", id: String(row.id), date: (row.date as string | null) ?? null, salePrice: num(row.sale_price) };
  return { snapshot, row };
}

async function openConditions(admin: SupabaseClient, userId: string, ref: DealRef): Promise<{ kind: string; label: string }[]> {
  const file = await findDealFile(admin as unknown as DbClient, userId, ref);
  if (!file) return [];
  const { data, error } = await admin
    .from("deal_conditions")
    .select("kind, label")
    .eq("user_id", userId)
    .eq("deal_file_id", file.id)
    .eq("status", "open");
  check("flags", error as DbError);
  return ((data ?? []) as { kind: string; label: string }[]).map((c) => ({ kind: c.kind, label: c.label }));
}

async function vendorRule(admin: SupabaseClient, userId: string, vendor: string): Promise<"business" | "personal" | null> {
  const { data, error } = await admin
    .from("vendor_rules")
    .select("decision")
    .eq("user_id", userId)
    .eq("vendor_key", vendorKey(vendor))
    .maybeSingle();
  check("receipt", error as DbError);
  const d = (data as { decision?: string } | null)?.decision;
  return d === "business" || d === "personal" ? d : null;
}

// ── Run ─────────────────────────────────────────────────────────────────────

export async function applyMessage(deps: ApplyMessageDeps, input: ApplyMessageInput): Promise<ApplyMessageResult> {
  const { admin } = deps;
  const db = admin as unknown as DbClient;
  const { userId, message, understanding: u } = input;
  const graphId = message.graph_id;
  const folder = message.folder === "sent" ? "sent" : "inbox";
  const receivedDay = atlanticDayOf(message.received_at, deps.now());
  const base = { folder, subject: message.subject, fromName: message.from_name, fromAddress: message.from_address, understanding: u, receivedDay } as const;

  // Skipping depends on the understanding alone: ask before reading anything.
  const skipOnly = { ...base, leadSource: false, matchedClientEmail: null, senderWorkRole: null, deal: null, vendorRule: null, openConditions: [] };
  if (planApply(skipOnly).skipAll) return { parts: [], skipped: true };

  // Only an inbox lead looks up who Andrew trusts to forward one. A failed
  // read throws (code only), so the apply is retried rather than the lead
  // treated as untrusted.
  let leadSource = false;
  if (folder === "inbox" && u.lead) {
    let forwarders: Set<string>;
    try {
      forwarders = await readTrustedForwarders(admin, userId);
    } catch (err) {
      throw partError("client", (err as { code?: string }).code);
    }
    leadSource = isLeadSource(message, forwarders);
  }
  // For a lead, the matched client counts only when it is the lead (apply-plan).
  const matchedClientEmail =
    leadSource && u.contact.matchedClientId
      ? ((await readRow(admin, "client", "clients", userId, u.contact.matchedClientId, "id, email"))?.email as string | null | undefined) ?? null
      : null;

  const loaded = u.deal.ref ? await loadDeal(admin, userId, u.deal.ref) : null;
  // A deal that is no longer there gets nothing: no file, no documents.
  const dealRef: DealRef | null = loaded ? u.deal.ref : null;
  const plan: ApplyPlan = planApply({
    ...base,
    leadSource,
    matchedClientEmail,
    deal: loaded?.snapshot ?? null,
    // Only inbox mail on a deal stating a new closing date can move it.
    senderWorkRole:
      loaded && folder === "inbox" && statesClosingDateChange(u) ? await senderWorkRole(admin, userId, message.from_address) : null,
    vendorRule: u.receipt ? await vendorRule(admin, userId, u.receipt.vendor) : null,
    openConditions: dealRef ? await openConditions(admin, userId, dealRef) : [],
  });
  if (plan.skipAll) return { parts: [], skipped: true };

  const parts: AssistantWritePart[] = [];
  const todo = async (part: AssistantWritePart, applies: boolean) => applies && !(await partRecorded(admin, userId, graphId, part));
  const record = (part: AssistantWritePart, writes: AssistantWrite[], firstSeq = 0) =>
    recordAssistantWrites(admin, userId, graphId, part, writes, firstSeq);
  const now = deps.now();

  // Client
  // A matched client deleted or archived since is left alone: no timeline, no memory.
  let clientId: string | null = plan.client?.kind === "existing" ? await liveClient(admin, userId, plan.client.id) : null;
  // The id of a client this email created, still to be recorded (after timeline and memory).
  let createdClientId: string | null = null;
  if (plan.client?.kind === "create") {
    const id = deterministicId(graphId, "client", 0);
    if (!(await todo("client", true))) {
      // Made on an earlier run; undone or archived since, it is left alone.
      clientId = await liveClient(admin, userId, id);
    } else {
      const c = plan.client;
      const outcome = await writeClient(
        db,
        userId,
        {
          name: c.name,
          ...(c.email ? { email: c.email } : {}),
          ...(c.phone ? { phone: c.phone } : {}),
          leadSource: c.leadSource ?? "other",
          ...(c.side ? { side: c.side } : {}),
        },
        { id },
      );
      if (outcome.duplicateOf) {
        // Someone already on file: the same check as a matched client.
        clientId = await liveClient(admin, userId, outcome.duplicateOf.id);
      } else {
        // Made now, or found by its own id on a retry: either way this email made it.
        must("client", outcome);
        createdClientId = id;
        clientId = await liveClient(admin, userId, id);
      }
    }
  }

  // A client this email made (now or on an earlier run): its row, trigger
  // changes included, is recorded under "client", never under "timeline".
  const ownClient = !!clientId && clientId === deterministicId(graphId, "client", 0);
  let clientRecorded = false;
  const recordCreatedClient = async () => {
    if (!createdClientId || clientRecorded) return;
    clientRecorded = true;
    // A fresh read, so the image matches the row after the timeline trigger.
    const row = await readRow(admin, "client", "clients", userId, createdClientId);
    if (row) {
      await record("client", [{ table: "clients", rowId: createdClientId, action: "insert", before: null, after: row }]);
      parts.push("client");
    }
  };

  try {
    // Timeline
    if (plan.timeline && clientId && (await todo("timeline", true))) {
      const id = deterministicId(graphId, "timeline", 0);
      // Full rows, as the Flight Crew ledger records a trigger's parent (undo compares them whole).
      const before = await readRow(admin, "timeline", "clients", userId, clientId);
      must(
        "timeline",
        await writeContactActivity(
          db,
          userId,
          { clientId, clientName: "", type: "email", description: plan.timeline.line, activityDate: atlanticDayOf(message.received_at, now) },
          atlanticISODate(now),
          { id },
        ),
      );
      const activity = await readRow(admin, "timeline", "contact_activities", userId, id);
      const after = await readRow(admin, "timeline", "clients", userId, clientId);
      const writes: AssistantWrite[] = [{ table: "contact_activities", rowId: id, action: "insert", before: null, after: activity ?? { id } }];
      const moved = !!before && !!after && (before.last_contact_at !== after.last_contact_at || before.first_contacted_at !== after.first_contacted_at);
      if (moved && !ownClient) writes.push({ table: "clients", rowId: clientId, action: "update", before: before!, after: after! });
      await record("timeline", writes);
      parts.push("timeline");
      // Our client, recorded on an earlier run before this timeline landed:
      // add the change to the client part, so its net image is the live row.
      if (moved && ownClient && !createdClientId) {
        await record("client", [{ table: "clients", rowId: clientId, action: "update", before: before!, after: after! }], 1);
      }
    }

    // Memory: notes, then follow-ups
    if (clientId && (await todo("memory", plan.notes.length + plan.followUps.length > 0))) {
      const writes: AssistantWrite[] = [];
      let n = 0;
      for (const note of plan.notes) {
        const id = deterministicId(graphId, "memory", n++);
        const { error } = await admin.from("client_notes").insert({ id, user_id: userId, client_id: clientId, content: note.text.trim() });
        const e = error as DbError;
        if (e && e.code !== "23505") throw partError("memory", e.code);
        const row = await readRow(admin, "memory", "client_notes", userId, id);
        if (!row) throw partError("memory", e?.code);
        writes.push({ table: "client_notes", rowId: id, action: "insert", before: null, after: row });
      }
      for (const f of plan.followUps) {
        const id = deterministicId(graphId, "memory", n++);
        // One "Contact <name>" item per lead: a second email for the same lead
        // (a notice and a colleague's forward) adds none while one is open.
        // This email's own row (an earlier run's) is never its duplicate.
        if (f.title.startsWith("Contact ") && !(await readRow(admin, "memory", "contact_tasks", userId, id, "id"))) {
          if (await openContactTask(admin, userId, clientId, f.title, id, now)) continue;
        }
        must("memory", await writeContactTask(db, userId, { clientId, title: f.title, dueDate: f.dueDate, priority: f.priority ?? "normal" }, { id }));
        const row = await readRow(admin, "memory", "contact_tasks", userId, id);
        writes.push({ table: "contact_tasks", rowId: id, action: "insert", before: null, after: row ?? { id } });
      }
      await record("memory", writes);
      if (writes.length > 0) parts.push("memory");
    }
  } catch (err) {
    // The client stays undoable even when every retry fails.
    await recordCreatedClient().catch(() => undefined);
    throw err;
  }
  await recordCreatedClient();

  // Deal: the closing date
  if (plan.closingDate && loaded && (await todo("deal", true))) {
    const s = loaded.snapshot;
    const { date } = plan.closingDate;
    const table = s.kind === "pipeline" ? "pipeline_deals" : "transactions";
    must(
      "deal",
      s.kind === "pipeline"
        ? await writeDealCloseDate(db, userId, { dealId: s.id, dealDescription: "", closeDate: date })
        : await writeTransactionCloseDate(db, userId, { transactionId: s.id, closeDate: date }),
    );
    // Plain full rows: undo compares the live row with the after image key by key.
    // The quote stays in the stored understanding, which the tool_call_id leads back to.
    const after = (await readRow(admin, "deal", table, userId, s.id)) ?? { id: s.id };
    await record("deal", [{ table, rowId: s.id, action: "update", before: loaded.row, after }]);
    parts.push("deal");
  }

  // The deal's file, made on first use, as the backfill does.
  let dealFileId: string | null = null;
  const ensureDealFile = async (ref: DealRef): Promise<string> => {
    if (dealFileId) return dealFileId;
    const existed = !!(await findDealFile(db, userId, ref));
    const file = await getOrCreateDealFile(db, userId, ref);
    dealFileId = file.id;
    if (!existed) {
      await record("documents", [{ table: "deal_files", rowId: file.id, action: "insert", before: null, after: file as unknown as Row }]);
    }
    return dealFileId;
  };

  // Documents
  let filedNow: number | null = null;
  // Not gated by the ledger: a deal file made for people or flags records under
  // "documents" too, and filing again is safe (content hash, names already filed).
  if (dealRef && plan.fileDocuments) {
    const docs = await fileEmailAttachments(
      { admin, graph: { getAttachmentBytes: deps.graph.getAttachmentBytes }, accessToken: deps.accessToken },
      {
        userId,
        dealRef,
        message: { graph_id: graphId, received_at: message.received_at, attachments: message.attachments ?? [] },
        documents: u.documents ?? [],
      },
    );
    filedNow = docs.filed + docs.duplicates;
    parts.push("documents");
  }

  // People
  if (dealRef && (await todo("people", plan.linkPeople))) {
    await linkPeopleFromEmail(
      { admin },
      {
        userId,
        dealFileId: await ensureDealFile(dealRef),
        ownAddresses: input.ownAddresses,
        understanding: u,
        message: { from_address: message.from_address, from_name: message.from_name, graph_id: graphId },
      },
    );
    parts.push("people");
  }

  // Flags
  const flags: RaisableFlag[] = [...plan.flags];
  const wantsSigning = !!dealRef && !!u.signingNotice;
  if ((flags.length > 0 || wantsSigning) && (await todo("flags", true))) {
    const fileId = dealRef ? await ensureDealFile(dealRef) : null;
    if (dealRef && fileId) {
      // A signed copy on file (filed now or on an earlier run) needs no flag.
      let signing = signingFlag(u, filedNow ?? (await filedFromEmail(admin, userId, fileId, graphId)));
      // Nor does a signing link for a document type the file already holds.
      if (signing) {
        const type = signingDocType(signing.details.documentName);
        if (type && (await docTypesOnFile(admin, userId, fileId)).has(type)) signing = null;
      }
      if (signing) flags.push({ kind: "signing_link", title: signing.title, details: signing.details });
    }
    if (flags.length > 0) {
      await raiseFlags({ admin }, { userId, dealFileId: fileId, mailMessageId: message.id, messageGraphId: graphId, flags });
      parts.push("flags");
    }
  }

  // Receipt: not gated by the ledger; applyReceipt handles repeats itself.
  if (plan.receipt && u.receipt) {
    await deps.applyReceipt({
      admin,
      graph: deps.graph,
      accessToken: deps.accessToken,
      userId,
      message: { id: message.id, graph_id: graphId, received_at: message.received_at, attachments: message.attachments ?? [] },
      receipt: u.receipt,
      decision: plan.receipt.decision,
      decidedBy: plan.receipt.decidedBy,
    });
    parts.push("receipt");
  }

  return { parts, skipped: false };
}

const DUPLICATE_TASK_DAYS = 7;

/** Lower case, spaces collapsed: how two Checklist titles are compared. */
const titleKey = (t: string) => t.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * True when the client has an open (not completed) "Contact ..." Checklist
 * item with this title (case and spacing ignored), other than `ownId`,
 * created in the last 7 days.
 */
async function openContactTask(
  admin: SupabaseClient,
  userId: string,
  clientId: string,
  title: string,
  ownId: string,
  now: Date,
): Promise<boolean> {
  const since = new Date(now.getTime() - DUPLICATE_TASK_DAYS * 24 * 60 * 60 * 1000).toISOString();
  // The pattern is fixed text (no wildcards from the email): every open
  // "Contact ..." item, compared in code.
  const { data, error } = await admin
    .from("contact_tasks")
    .select("id, title")
    .eq("user_id", userId)
    .eq("client_id", clientId)
    .ilike("title", "contact %")
    .is("completed_at", null)
    .gte("created_at", since)
    .neq("id", ownId)
    .limit(100);
  check("memory", error as DbError);
  const want = titleKey(title);
  return ((data ?? []) as Array<{ title?: unknown }>).some((r) => typeof r.title === "string" && titleKey(r.title) === want);
}

/** How many documents on the file came from this email (0 or 1 is enough). */
async function filedFromEmail(admin: SupabaseClient, userId: string, dealFileId: string, graphId: string): Promise<number> {
  const { data, error } = await admin
    .from("deal_documents")
    .select("id")
    .eq("user_id", userId)
    .eq("deal_file_id", dealFileId)
    .eq("source_message_id", graphId)
    .limit(1);
  check("flags", error as DbError);
  return (data ?? []).length;
}

async function docTypesOnFile(admin: SupabaseClient, userId: string, dealFileId: string): Promise<Set<string>> {
  const { data, error } = await admin.from("deal_documents").select("doc_type").eq("user_id", userId).eq("deal_file_id", dealFileId);
  check("flags", error as DbError);
  return new Set((data ?? []).map((d) => String((d as { doc_type: string }).doc_type)));
}

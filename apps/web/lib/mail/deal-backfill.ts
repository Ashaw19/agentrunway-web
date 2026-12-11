/**
 * The deal email backfill: search the mailbox for one deal's address, store
 * and understand the matching mail, then file its documents, link the people
 * on it and raise flags, all on that one deal.
 *
 * Writes only what the part 3 constraints allow: mail_messages rows (stored
 * as 'processing' with a claim so the 5-minute cron never understands them
 * too), deal_files, deal_documents and storage objects (fileEmailAttachments),
 * work_contacts and deal_parties (linkPeopleFromEmail), assistant_flags
 * (raiseFlags), each recorded in ai_run_writes. Nothing here sends mail,
 * deletes anything, or changes a deal or transaction field. An understanding
 * that points at another deal writes nothing.
 *
 * Every dependency is injected so the run can be tested with fakes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { MailAttachmentMeta, MailFolder, MailMessage } from "@agent-runway/core/types/database";
import { findDealFile, getOrCreateDealFile } from "@agent-runway/core/lib/deal-documents/deal-files";
import {
  toStoredMessage,
  type GraphMessage,
  type getAttachmentBytes as GetAttachmentBytes,
  type listAttachments as ListAttachments,
  type searchMessages as SearchMessages,
} from "@/lib/microsoft/mail-client";
import { matchCandidates, skipReason, type DealRef, type MailDirectory } from "./triage";
import type { MailUnderstanding, understandMessage } from "./understanding";
import { knownCounterparty, supabaseMailSyncDb } from "./sync";
import { fileEmailAttachments } from "./file-attachments";
import { linkPeopleFromEmail } from "./people-from-email";
import { dealDiscrepancies, raiseFlags, signingDocType, signingFlag, type RaisableFlag } from "./deal-flags";
import { assistantToolCallId, recordAssistantWrites } from "./assistant-writes";
import type { DealBackfillSummary } from "./deal-backfill-summary";

/** Model calls per backfill run. */
export const MAX_UNDERSTAND = 60;
/** One model call may take at most this long. */
const UNDERSTAND_TIMEOUT_MS = 60_000;
/** A model call is not started with less than this left before the deadline. */
const MIN_CALL_WINDOW_MS = 15_000;
/** The model call's timeout leaves this much before the deadline. */
const DEADLINE_MARGIN_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A transaction's window: from 150 days before its date to 90 days after
 * (deposit and commission EFTs arrive weeks after closing).
 */
const TX_DAYS_BEFORE = 150;
const TX_DAYS_AFTER = 90;
/**
 * Search hits read per run. The phrase search has no date bound (Graph's
 * $search does not reliably combine a quoted phrase with a received range),
 * so the window is applied here and the cap is high enough for a busy street.
 */
const SEARCH_MAX_RESULTS = 500;
/** A pipeline deal's window (and a transaction without a date): the last 180 days. */
const RECENT_DAYS = 180;
/** Graph ids per `.in()` lookup, to keep the request URL short. */
const LOOKUP_CHUNK = 20;

// ── Address matching ────────────────────────────────────────────────────────

/** "10 Example Court" -> "10 Example"; null without a leading number. */
export function dealSearchQuery(address: string): string | null {
  const m = address.trim().match(/^(\d+)\s+([^\s,]+)/);
  return m ? `${m[1]} ${m[2]}` : null;
}

/**
 * Street types and their short forms, so "10 Example Rd" is known to be a
 * different street from "10 Example Court". Words that are often plain words
 * after a street name ("close", "park", "way") are left out.
 */
const STREET_TYPES: Record<string, string> = {
  road: "road", rd: "road",
  street: "street", st: "street",
  court: "court", ct: "court",
  avenue: "avenue", ave: "avenue", av: "avenue",
  drive: "drive", dr: "drive",
  lane: "lane", ln: "lane",
  crescent: "crescent", cres: "crescent", cr: "crescent",
  boulevard: "boulevard", blvd: "boulevard",
  place: "place", pl: "place",
  terrace: "terrace", terr: "terrace", ter: "terrace",
  circle: "circle", cir: "circle",
  trail: "trail", trl: "trail",
  highway: "highway", hwy: "highway",
  square: "square", sq: "square",
  parkway: "parkway", pkwy: "parkway",
  heights: "heights", hts: "heights",
};

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function streetType(word: string | undefined): string | null {
  return word ? STREET_TYPES[word.toLowerCase().replace(/\.$/, "")] ?? null : null;
}

/**
 * The same `\bN\s+Word\b` test as matchCandidates, except that a mention
 * followed straight away by a different street type ("10 Example Road" for a
 * "10 Example Court" deal) does not count.
 */
export function mentionsDeal(text: string, address: string): boolean {
  const m = address.trim().match(/^(\d+)\s+([^\s,]+)(?:\s+([^\s,]+))?/);
  if (!m) return false;
  const own = streetType(m[3]);
  const re = new RegExp(`\\b${esc(m[1]!)}\\s+${esc(m[2]!)}\\b(?:[ \\t]+([A-Za-z]+\\.?))?`, "gi");
  for (const hit of text.matchAll(re)) {
    const next = streetType(hit[1]);
    if (!own || !next || next === own) return true;
  }
  return false;
}

// ── Db ──────────────────────────────────────────────────────────────────────

export interface BackfillDeal {
  kind: "transaction" | "pipeline";
  address: string;
  /** transactions.date (YYYY-MM-DD) or pipeline_deals.expected_close_date. */
  closeDate: string | null;
  /** transactions.sale_price or pipeline_deals.estimated_price. */
  price: number | null;
  clientName: string | null;
}

export type BackfillRow = Omit<MailMessage, "id" | "understanding" | "model" | "error" | "understood_at" | "applied_at" | "apply_error" | "apply_attempts" | "draft_state" | "draft_graph_id" | "draft_web_link" | "draft_attempts" | "replied_at" | "created_at">;

export interface DealBackfillDb {
  loadDeal(userId: string, ref: DealRef): Promise<BackfillDeal | null>;
  loadDirectory(userId: string, now: Date): Promise<MailDirectory>;
  storedMessages(userId: string, graphIds: string[]): Promise<MailMessage[]>;
  /** Insert, ignoring rows already stored on (user_id, graph_id). */
  insertMessages(rows: BackfillRow[]): Promise<void>;
  /**
   * Move one row from pending, processing or error to processing with a new
   * claim. Returns the row, or null when it was understood or skipped meanwhile.
   */
  claim(userId: string, id: string, claimedAt: string): Promise<MailMessage | null>;
  markUnderstood(id: string, patch: { understanding: unknown; model: string; understood_at: string; applied_at?: string }): Promise<void>;
  markError(id: string, error: string): Promise<void>;
  /** True when the deal has a file, including one still on its pipeline deal. */
  dealFileExists(userId: string, ref: DealRef): Promise<boolean>;
  /**
   * True when an earlier run already wrote for this message on this deal: the
   * ledger has rows under its tool_call_ids, or the deal's file holds a
   * document from it.
   */
  alreadyApplied(userId: string, ref: DealRef, graphId: string): Promise<boolean>;
  /** The doc_type of every document on the deal file. */
  docTypesOnFile(userId: string, dealFileId: string): Promise<Set<string>>;
}

/** The production db over the service-role client. Every read is filtered by user_id. */
export function supabaseDealBackfillDb(admin: SupabaseClient): DealBackfillDb {
  const sync = supabaseMailSyncDb(admin);
  const fail = (label: string, error: { message: string } | null) => {
    if (error) throw new Error(`${label}: ${error.message}`);
  };
  return {
    async loadDeal(userId, ref) {
      if ("transactionId" in ref) {
        const { data, error } = await admin
          .from("transactions")
          .select("address, date, sale_price, client_name")
          .eq("id", ref.transactionId)
          .eq("user_id", userId)
          .maybeSingle();
        fail("transactions", error);
        const t = data as { address: string | null; date: string | null; sale_price: number | null; client_name: string | null } | null;
        if (!t) return null;
        return {
          kind: "transaction",
          address: t.address ?? "",
          closeDate: t.date ? t.date.slice(0, 10) : null,
          price: t.sale_price,
          clientName: t.client_name,
        };
      }
      const { data, error } = await admin
        .from("pipeline_deals")
        .select("address, expected_close_date, estimated_price, client_name")
        .eq("id", ref.pipelineDealId)
        .eq("user_id", userId)
        .maybeSingle();
      fail("pipeline_deals", error);
      const p = data as { address: string | null; expected_close_date: string | null; estimated_price: number | null; client_name: string | null } | null;
      if (!p) return null;
      return {
        kind: "pipeline",
        address: p.address ?? "",
        closeDate: p.expected_close_date ? p.expected_close_date.slice(0, 10) : null,
        price: p.estimated_price,
        clientName: p.client_name,
      };
    },
    loadDirectory: (userId, now) => sync.loadDirectory(userId, now),
    async storedMessages(userId, graphIds) {
      const out: MailMessage[] = [];
      for (let i = 0; i < graphIds.length; i += LOOKUP_CHUNK) {
        const { data, error } = await admin
          .from("mail_messages")
          .select("*")
          .eq("user_id", userId)
          .in("graph_id", graphIds.slice(i, i + LOOKUP_CHUNK));
        fail("mail_messages lookup", error);
        out.push(...((data ?? []) as MailMessage[]));
      }
      return out;
    },
    async insertMessages(rows) {
      const { error } = await admin
        .from("mail_messages")
        .upsert(rows, { onConflict: "user_id,graph_id", ignoreDuplicates: true });
      fail("mail_messages insert", error);
    },
    async claim(userId, id, claimedAt) {
      const { data, error } = await admin
        .from("mail_messages")
        .update({ status: "processing", claimed_at: claimedAt })
        .eq("id", id)
        .eq("user_id", userId)
        .in("status", ["pending", "processing", "error"])
        .select("*")
        .maybeSingle();
      fail("mail_messages claim", error);
      return (data as MailMessage | null) ?? null;
    },
    markUnderstood: (id, patch) => sync.markUnderstood(id, patch),
    markError: (id, message) => sync.markError(id, message),
    async dealFileExists(userId, ref) {
      return !!(await findDealFile(admin as never, userId, ref));
    },
    async alreadyApplied(userId, ref, graphId) {
      const ids = (["documents", "people", "flags"] as const).map((part) => assistantToolCallId(graphId, part));
      const { data: writes, error: writesError } = await admin
        .from("ai_run_writes")
        .select("id")
        .eq("user_id", userId)
        .eq("tool_name", "emailAssistant")
        .in("tool_call_id", ids)
        .limit(1);
      fail("ai_run_writes", writesError);
      if ((writes ?? []).length > 0) return true;
      // The same lookup getOrCreateDealFile uses, so a closed deal whose
      // file still sits on its pipeline deal finds that file.
      const file = await findDealFile(admin as never, userId, ref);
      if (!file) return false;
      const { data: docs, error: docsError } = await admin
        .from("deal_documents")
        .select("id")
        .eq("user_id", userId)
        .eq("deal_file_id", file.id)
        .eq("source_message_id", graphId)
        .limit(1);
      fail("deal_documents", docsError);
      return (docs ?? []).length > 0;
    },
    async docTypesOnFile(userId, dealFileId) {
      const { data, error } = await admin
        .from("deal_documents")
        .select("doc_type")
        .eq("user_id", userId)
        .eq("deal_file_id", dealFileId);
      fail("deal_documents types", error);
      return new Set((data ?? []).map((d) => String((d as { doc_type: string }).doc_type)));
    },
  };
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface DealBackfillDeps {
  admin: SupabaseClient;
  graph: {
    searchMessages: typeof SearchMessages;
    listAttachments: typeof ListAttachments;
    getAttachmentBytes: typeof GetAttachmentBytes;
  };
  understand: typeof understandMessage;
  now: () => Date;
  /** Defaults to the Supabase db over `admin`; tests pass a fake. */
  db?: DealBackfillDb;
}

export interface DealBackfillInput {
  userId: string;
  accessToken: string;
  dealRef: DealRef;
  ownAddresses: string[];
  deadlineMs: number;
}

/**
 * found: emails that mention the deal in its window. processed: emails with
 * an understanding this run (new or stored). otherDeal: understood to a
 * different deal, nothing written. partial: the 60-call cap or the deadline
 * stopped the run; running again carries on.
 */
export type DealBackfillResult = DealBackfillSummary;

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

function sameRef(a: DealRef, b: DealRef): boolean {
  if ("pipelineDealId" in a) return "pipelineDealId" in b && a.pipelineDealId === b.pipelineDealId;
  return "transactionId" in b && a.transactionId === b.transactionId;
}

function windowFor(deal: BackfillDeal, now: Date): { from: number; to: number } {
  if (deal.kind === "transaction" && deal.closeDate) {
    const day = Date.parse(`${deal.closeDate}T12:00:00Z`);
    if (Number.isFinite(day)) {
      return { from: day - TX_DAYS_BEFORE * DAY_MS, to: day + TX_DAYS_AFTER * DAY_MS };
    }
  }
  return { from: now.getTime() - RECENT_DAYS * DAY_MS, to: now.getTime() };
}

async function attachmentsFor(
  deps: DealBackfillDeps,
  token: string,
  graphId: string,
): Promise<MailAttachmentMeta[]> {
  try {
    return (await deps.graph.listAttachments(token, graphId)).map((a) => ({
      id: a.id,
      name: a.name,
      contentType: a.contentType,
      size: a.size,
      isInline: a.isInline,
    }));
  } catch (err) {
    console.error("[deal-backfill] attachments for a message failed:", messageOf(err));
    return [];
  }
}

export async function runDealBackfill(
  deps: DealBackfillDeps,
  input: DealBackfillInput,
): Promise<DealBackfillResult> {
  const db = deps.db ?? supabaseDealBackfillDb(deps.admin);
  const { userId, accessToken, dealRef, deadlineMs } = input;
  const own = new Set(input.ownAddresses.map((a) => a.trim().toLowerCase()));
  const result: DealBackfillResult = {
    found: 0, processed: 0, filed: 0, duplicates: 0, peopleCreated: 0, peopleLinked: 0,
    flags: 0, otherDeal: 0, skipped: 0, partial: false, errors: 0,
  };
  const pastDeadline = (): boolean => {
    if (deps.now().getTime() < deadlineMs) return false;
    result.partial = true;
    return true;
  };

  const deal = await db.loadDeal(userId, dealRef);
  if (!deal) throw new Error("Deal not found");
  const query = dealSearchQuery(deal.address);
  if (!query) return { ...result, noStreetNumber: true };

  // 1. Search, then keep mail that names this address inside the window.
  const window = windowFor(deal, deps.now());
  const hits = await deps.graph.searchMessages(accessToken, query, { maxResults: SEARCH_MAX_RESULTS });
  const seen = new Set<string>();
  const matches: GraphMessage[] = [];
  for (const m of hits) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const at = Date.parse(m.receivedDateTime);
    if (!Number.isFinite(at) || at < window.from || at > window.to) continue;
    if (!mentionsDeal(`${m.subject ?? ""}\n${m.body?.content ?? ""}`, deal.address)) continue;
    matches.push(m);
  }
  matches.sort((a, b) => a.receivedDateTime.localeCompare(b.receivedDateTime));
  result.found = matches.length;
  if (!matches.length) return result;

  const directory = await db.loadDirectory(userId, deps.now());
  const thisDeal = { ref: dealRef, address: deal.address, clientName: deal.clientName };
  // Only this deal is offered to the model.
  const names: MailDirectory = { ...directory, deals: [thisDeal] };
  // A stored understanding with no deal counts as this deal only when this
  // deal was the only one the email named.
  const allDeals: MailDirectory = {
    ...directory,
    deals: directory.deals.some((d) => sameRef(d.ref, dealRef)) ? directory.deals : [...directory.deals, thisDeal],
  };
  const stored = new Map(
    (await db.storedMessages(userId, matches.map((m) => m.id))).map((r) => [r.graph_id, r]),
  );
  // Mail that still needs the model goes first, so a re-run reaches new mail
  // before it walks back over mail an earlier run finished. Each part oldest first.
  const done = (m: GraphMessage) => stored.get(m.id)?.status === "understood";
  const ordered = [...matches.filter((m) => !done(m)), ...matches.filter(done)];

  let calls = 0;
  let dealFileId: string | null = null;
  const ensureDealFile = async (graphId: string): Promise<string> => {
    if (dealFileId) return dealFileId;
    // dealFileExists looks where getOrCreateDealFile looks (a transaction's
    // file may still sit on its pipeline deal), so a file it did not find was
    // created here.
    const existed = await db.dealFileExists(userId, dealRef);
    const file = await getOrCreateDealFile(deps.admin as never, userId, dealRef);
    dealFileId = file.id;
    if (!existed) {
      await recordAssistantWrites(deps.admin, userId, graphId, "documents", [
        { table: "deal_files", rowId: file.id, action: "insert", before: null, after: file as unknown as Record<string, unknown> },
      ]);
    }
    return dealFileId;
  };
  const dealForCompare =
    deal.kind === "transaction"
      ? { kind: "transaction" as const, date: deal.closeDate, salePrice: deal.price }
      : { kind: "pipeline" as const, expectedCloseDate: deal.closeDate, estimatedPrice: deal.price };

  for (const m of ordered) {
    if (pastDeadline()) break;
    let row = stored.get(m.id) ?? null;
    let claimed = false;
    let reused = false;

    // 2. Store a new message, claimed so the cron leaves it to us.
    if (!row) {
      if (calls >= MAX_UNDERSTAND) {
        result.partial = true;
        continue;
      }
      const from = m.from?.emailAddress?.address?.trim().toLowerCase() ?? "";
      const folder: MailFolder = from && own.has(from) ? "sent" : "inbox";
      const base = toStoredMessage(m, folder);
      const attachments = base.has_attachments ? await attachmentsFor(deps, accessToken, m.id) : [];
      const reason = skipReason(base, input.ownAddresses, knownCounterparty(base, folder, directory));
      const claimedAt = deps.now().toISOString();
      try {
        await db.insertMessages([
          {
            ...base,
            user_id: userId,
            attachments,
            status: reason ? "skipped" : "processing",
            skip_reason: reason,
            claimed_at: reason ? null : claimedAt,
          },
        ]);
        row = (await db.storedMessages(userId, [m.id]))[0] ?? null;
      } catch (err) {
        console.error("[deal-backfill] storing a message failed:", messageOf(err));
        continue;
      }
      if (!row) continue;
      claimed =
        row.status === "processing" && row.claimed_at != null && Date.parse(row.claimed_at) === Date.parse(claimedAt);
    }

    if (row.status === "skipped") {
      result.skipped++;
      continue;
    }

    // 3. Understand it, unless an understanding is already stored.
    let understanding: MailUnderstanding;
    if (row.status === "understood" && row.understanding) {
      understanding = row.understanding as MailUnderstanding;
      reused = true;
    } else {
      if (calls >= MAX_UNDERSTAND) {
        result.partial = true;
        continue;
      }
      const remaining = deadlineMs - deps.now().getTime();
      if (remaining < MIN_CALL_WINDOW_MS) {
        result.partial = true;
        break;
      }
      if (!claimed) {
        const got = await db.claim(userId, row.id, deps.now().toISOString());
        if (!got) continue;
        row = got;
      }
      calls++;
      try {
        const candidates = matchCandidates(row, directory);
        const out = await deps.understand(
          {
            folder: row.folder,
            from_address: row.from_address,
            from_name: row.from_name,
            to_addresses: row.to_addresses,
            cc_addresses: row.cc_addresses,
            subject: row.subject,
            received_at: row.received_at,
            body_text: row.body_text,
            attachments: row.attachments ?? [],
          },
          { clients: candidates.clients, workContacts: candidates.workContacts, deals: [dealRef] },
          names,
          userId,
          { abortSignal: AbortSignal.timeout(Math.min(UNDERSTAND_TIMEOUT_MS, remaining - DEADLINE_MARGIN_MS)) },
        );
        understanding = out.understanding;
        await db.markUnderstood(row.id, {
          understanding,
          model: out.model,
          understood_at: deps.now().toISOString(),
          // The backfill writes only to its own deal; the 5-minute run must never apply these rows.
          applied_at: deps.now().toISOString(),
        });
      } catch (err) {
        console.error("[deal-backfill] understanding a message failed:", messageOf(err));
        await db.markError(row.id, messageOf(err)).catch(() => undefined);
        result.errors = (result.errors ?? 0) + 1;
        continue;
      }
    }
    result.processed++;

    // 4. Write only to this deal.
    const ref = understanding.deal?.ref ?? null;
    const mine = ref
      ? sameRef(ref, dealRef)
      : (() => {
          const named = matchCandidates(row, allDeals).deals;
          return named.length === 1 && sameRef(named[0]!, dealRef);
        })();
    if (!mine) {
      result.otherDeal++;
      continue;
    }

    try {
      // An earlier run already wrote for this message: nothing to do again.
      if (reused && (await db.alreadyApplied(userId, dealRef, row.graph_id))) continue;
      // The understanding is saved; a re-run files it without a model call.
      if (pastDeadline()) break;
      const docs = await fileEmailAttachments(
        { admin: deps.admin, graph: { getAttachmentBytes: deps.graph.getAttachmentBytes }, accessToken },
        {
          userId,
          dealRef,
          message: { graph_id: row.graph_id, received_at: row.received_at, attachments: row.attachments ?? [] },
          documents: understanding.documents ?? [],
        },
      );
      result.filed += docs.filed;
      result.duplicates += docs.duplicates;

      const fileId = await ensureDealFile(row.graph_id);
      const people = await linkPeopleFromEmail(
        { admin: deps.admin },
        {
          userId,
          dealFileId: fileId,
          ownAddresses: input.ownAddresses,
          understanding,
          message: { from_address: row.from_address, from_name: row.from_name, graph_id: row.graph_id },
        },
      );
      result.peopleCreated += people.created;
      result.peopleLinked += people.linked;

      const flags: RaisableFlag[] = dealDiscrepancies(dealForCompare, understanding.facts ?? [], understanding.senderRole).map(
        (f) => ({ kind: "discrepancy", title: f.title, details: f.details }),
      );
      // A signed copy already on file (filed now or on an earlier run) needs no flag.
      let signing = signingFlag(understanding, docs.filed + docs.duplicates);
      // Nor does a signing link for a document type the file already holds.
      if (signing) {
        const type = signingDocType(signing.details.documentName);
        if (type && (await db.docTypesOnFile(userId, fileId)).has(type)) signing = null;
      }
      if (signing) flags.push({ kind: "signing_link", title: signing.title, details: signing.details });
      result.flags += await raiseFlags(
        { admin: deps.admin },
        { userId, dealFileId: fileId, mailMessageId: row.id, messageGraphId: row.graph_id, flags },
      );
    } catch (err) {
      console.error("[deal-backfill] writing a message's results failed:", messageOf(err));
    }
  }

  return result;
}

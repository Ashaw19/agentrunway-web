/**
 * The 5-minute mail sync: pull new Inbox and Sent Items mail from Microsoft
 * Graph for each connected account, store it once, mark the mail to skip,
 * then understand the oldest pending messages.
 *
 * Writes go to mail_messages and mail_sync_state, plus whatever `apply` does
 * for each understood message (the route wires it to applyMessage), plus the
 * token refresh the route persists. Nothing here sends mail or touches drafts
 * or calendars.
 *
 * Every dependency is injected so the run can be tested with fakes.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  MailAttachmentMeta,
  MailFolder,
  MailMessage,
  MailSyncState,
} from "@agent-runway/core/types/database";
import {
  toStoredMessage,
  type deltaPage as DeltaPage,
  type listAttachments as ListAttachments,
} from "@/lib/microsoft/mail-client";
import { isKnownSender, matchCandidates, skipReason, type MailDirectory } from "@/lib/mail/triage";
import type { MailUnderstanding, understandMessage } from "@/lib/mail/understanding";
import { normaliseUnderstanding } from "@/lib/mail/review-display";
import { atlanticDayStart, atlanticISODate } from "@agent-runway/core/lib/local-date";

const FOLDERS: MailFolder[] = ["inbox", "sent"];
/** Pages per folder per run (50 messages a page). The next run resumes. */
const MAX_PAGES = 20;
const DIRECTORY_MONTHS = 18;
/** One model call may take at most this long. */
const UNDERSTAND_TIMEOUT_MS = 60_000;
/** Graph ids per `.in()` lookup, to keep the request URL short. */
const LOOKUP_CHUNK = 20;
/** Directory rows read per request; tables are paged until a short page. */
const DIRECTORY_PAGE = 1000;
/** Model calls per account per Atlantic day. */
export const DAILY_UNDERSTAND_CAP = 300;
/** Understood rows retried per account per run. */
const RETRY_LIMIT = 5;
/** Attempts at acting on one message before the run stops retrying it. */
const MAX_APPLY_ATTEMPTS = 3;
/** The error a message carries while it is being acted on; markApplied clears it. */
const APPLY_INTERRUPTED = "Interrupted before finishing";
/** Longest apply error stored. */
const APPLY_ERROR_MAX = 300;
/** A row still 'processing' this long after its claim belongs to a dead run. */
const STALE_CLAIM_MS = 15 * 60_000;

export interface MailSyncConnection {
  id: string;
  user_id: string;
  email_address: string | null;
  access_token_enc: string;
  refresh_token_enc: string;
  expires_at: string;
}

export type NewMailRow = Omit<
  MailMessage,
  "id" | "understanding" | "model" | "error" | "understood_at" | "claimed_at" | "applied_at" | "apply_error" | "apply_attempts" | "draft_state" | "draft_graph_id" | "draft_web_link" | "draft_attempts" | "replied_at" | "created_at"
> & { error?: string | null };

export interface MailSyncDb {
  listConnections(): Promise<MailSyncConnection[]>;
  userEmail(userId: string): Promise<string | null>;
  getSyncState(userId: string, folder: MailFolder): Promise<MailSyncState | null>;
  createSyncState(userId: string, folder: MailFolder, startedAt: string): Promise<MailSyncState>;
  saveSyncState(
    userId: string,
    folder: MailFolder,
    patch: Partial<Pick<MailSyncState, "delta_link" | "last_run_at">>,
  ): Promise<void>;
  existingGraphIds(userId: string, graphIds: string[]): Promise<Set<string>>;
  /** Insert, ignoring rows already stored on (user_id, graph_id). Returns the graph ids inserted. */
  insertMessages(rows: NewMailRow[]): Promise<string[]>;
  /**
   * Claim up to `limit` pending messages, oldest received_at first: one
   * UPDATE from 'pending' to 'processing' WHERE status = 'pending', returning
   * only the rows this call moved, so overlapping runs never share a row.
   */
  claimPending(userId: string, limit: number, claimedAt: string): Promise<MailMessage[]>;
  /** Put claimed rows this run did not get to back to 'pending'. */
  releaseClaims(ids: string[]): Promise<void>;
  /** Rows 'processing' since before `claimedBefore` go back to 'pending'. Returns how many. */
  releaseStaleClaims(claimedBefore: string): Promise<number>;
  /** Rows of this account claimed at or after `since` (model calls made). */
  countClaimedSince(userId: string, since: string): Promise<number>;
  markUnderstood(
    id: string,
    patch: { understanding: unknown; model: string; understood_at: string; applied_at?: string },
  ): Promise<void>;
  /** The message was acted on. */
  markApplied(id: string, appliedAt: string): Promise<void>;
  /**
   * Count one attempt at acting on the message before it runs: apply_attempts
   * goes from `attempts` to `attempts + 1` only WHERE it is still `attempts`
   * and applied_at is null. True when this call moved it, so of two
   * overlapping runs that read the same count only one acts, and a run killed
   * mid-apply has still used up its attempt. apply_error is set to
   * "Interrupted before finishing" until markApplied clears it or
   * markApplyFailed replaces it.
   */
  claimApplyAttempt(id: string, attempts: number): Promise<boolean>;
  /** Acting on the message failed: store a short error (the attempt is already counted). Status stays 'understood'. */
  markApplyFailed(id: string, error: string): Promise<void>;
  /**
   * Understood rows not yet acted on, oldest first: applied_at null,
   * apply_attempts under 3, and received at or after the sync began for their
   * folder (mail this run pulled itself, never the deal backfill's).
   */
  listUnapplied(userId: string, limit: number): Promise<MailMessage[]>;
  markError(id: string, error: string): Promise<void>;
  loadDirectory(userId: string, now: Date): Promise<MailDirectory>;
}

export interface MailSyncDeps {
  db: MailSyncDb;
  now: () => Date;
  graph: { deltaPage: typeof DeltaPage; listAttachments: typeof ListAttachments };
  understand: typeof understandMessage;
  /** Act on one understood message. Throws when a part fails. */
  apply: (
    row: MailMessage,
    understanding: MailUnderstanding,
    ctx: { userId: string; ownAddresses: string[]; accessToken: string },
  ) => Promise<void>;
  tokenFor: (conn: MailSyncConnection) => Promise<string>;
}

export interface MailSyncResult {
  users: number;
  stored: number;
  skipped: number;
  understood: number;
  errors: number;
  /** Connections whose Outlook token could not be had (also counted in errors). */
  tokenFailures: number;
  /** Messages acted on this run (new and retried). */
  applied: number;
  /** Messages whose apply threw this run. Not counted in errors. */
  applyErrors: number;
  /** Accounts that reached the daily cap of model calls this run. */
  capped: number;
  /** True when the deadline cut the run short; the next run carries on. */
  partial: boolean;
}

/**
 * The heartbeat outcome. "error" when any account's token failed, or when
 * there were errors and the run stored and understood nothing; else "ok".
 */
export function mailSyncOutcome(r: MailSyncResult): "ok" | "error" {
  if (r.tokenFailures > 0) return "error";
  if (r.errors > 0 && r.stored + r.understood === 0) return "error";
  return "ok";
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number } | null)?.status;
}

export async function runMailSync(
  deps: MailSyncDeps,
  opts: { maxUnderstand?: number; deadlineMs?: number; dailyCap?: number } = {},
): Promise<MailSyncResult> {
  const { db } = deps;
  const result: MailSyncResult = {
    users: 0, stored: 0, skipped: 0, understood: 0, errors: 0, tokenFailures: 0, applied: 0, applyErrors: 0, capped: 0, partial: false,
  };
  let budget = opts.maxUnderstand ?? 25;
  const dailyCap = opts.dailyCap ?? DAILY_UNDERSTAND_CAP;
  const pastDeadline = (): boolean => {
    if (opts.deadlineMs == null || deps.now().getTime() < opts.deadlineMs) return false;
    result.partial = true;
    return true;
  };

  try {
    const released = await db.releaseStaleClaims(new Date(deps.now().getTime() - STALE_CLAIM_MS).toISOString());
    if (released > 0) console.warn(`[mail-sync] returned ${released} stale claims to pending`);
  } catch (err) {
    console.error("[mail-sync] releasing stale claims failed:", messageOf(err));
    result.errors++;
  }

  const connections = await db.listConnections();
  for (const conn of connections) {
    result.users++;
    if (pastDeadline()) continue;
    let token: string;
    try {
      token = await deps.tokenFor(conn);
    } catch (err) {
      console.error(`[mail-sync] token for connection ${conn.id} failed:`, statusOf(err) ?? "", messageOf(err));
      result.errors++;
      result.tokenFailures++;
      continue;
    }

    try {
      const authEmail = await db.userEmail(conn.user_id);
      const ownAddresses = [conn.email_address, authEmail]
        .filter((a): a is string => !!a)
        .map((a) => a.trim().toLowerCase());
      const directory = await db.loadDirectory(conn.user_id, deps.now());

      for (const folder of FOLDERS) {
        if (pastDeadline()) break;
        try {
          const counts = await syncFolder(deps, conn.user_id, folder, token, ownAddresses, directory, pastDeadline);
          result.stored += counts.stored;
          result.skipped += counts.skipped;
          result.errors += counts.errors;
        } catch (err) {
          console.error(`[mail-sync] ${folder} for connection ${conn.id} failed:`, statusOf(err) ?? "", messageOf(err));
          result.errors++;
        }
      }

      // Mail pulled by this run's own sync, never the deal backfill's.
      const startedAt = new Map<MailFolder, string>();
      for (const folder of FOLDERS) {
        const st = await db.getSyncState(conn.user_id, folder).catch(() => null);
        if (st) startedAt.set(folder, st.started_at);
      }
      const ctx = { userId: conn.user_id, ownAddresses, accessToken: token };
      /** Counts the attempt first; false when another run has it (or a write failed). */
      const claimAttempt = async (row: MailMessage): Promise<boolean> => {
        const attempts = row.apply_attempts ?? 0;
        if (attempts >= MAX_APPLY_ATTEMPTS) return false;
        try {
          return await db.claimApplyAttempt(row.id, attempts);
        } catch (err) {
          result.applyErrors++;
          console.error("[mail-sync] counting an apply attempt failed:", messageOf(err));
          return false;
        }
      };
      const applyRow = async (row: MailMessage, understanding: MailUnderstanding): Promise<void> => {
        if (!(await claimAttempt(row))) return;
        try {
          await deps.apply(row, understanding, ctx);
          await db.markApplied(row.id, deps.now().toISOString());
          result.applied++;
        } catch (err) {
          result.applyErrors++;
          console.error("[mail-sync] acting on a message failed:", messageOf(err).slice(0, APPLY_ERROR_MAX));
          await db
            .markApplyFailed(row.id, messageOf(err).slice(0, APPLY_ERROR_MAX))
            .catch((e) => console.error("[mail-sync] saving an apply failure failed:", messageOf(e)));
        }
      };

      // Retry understood mail that was not acted on, before taking new mail.
      if (!pastDeadline()) {
        try {
          const unapplied = await db.listUnapplied(conn.user_id, RETRY_LIMIT);
          for (const row of unapplied) {
            if (pastDeadline()) break;
            if ((row.apply_attempts ?? 0) >= MAX_APPLY_ATTEMPTS) continue;
            const understanding = normaliseUnderstanding(row.understanding);
            if (!understanding) {
              if (!(await claimAttempt(row))) continue;
              result.applyErrors++;
              await db.markApplyFailed(row.id, "no understanding stored").catch(() => undefined);
              continue;
            }
            await applyRow(row, understanding);
          }
        } catch (err) {
          console.error("[mail-sync] retrying unapplied mail failed:", messageOf(err));
          result.applyErrors++;
        }
      }

      if (budget > 0 && !pastDeadline()) {
        const now = deps.now();
        const dayStart = atlanticDayStart(atlanticISODate(now)).toISOString();
        const usedToday = await db.countClaimedSince(conn.user_id, dayStart);
        const allowance = Math.min(budget, Math.max(0, dailyCap - usedToday));
        const claimed = allowance > 0 ? await db.claimPending(conn.user_id, allowance, now.toISOString()) : [];
        if (usedToday + claimed.length >= dailyCap) result.capped++;
        let next = 0;
        try {
          for (; next < claimed.length; next++) {
            if (pastDeadline()) break;
            const row = claimed[next]!;
            budget--;
            try {
              const candidates = matchCandidates(row, directory);
              const { understanding, model } = await deps.understand(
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
                candidates,
                directory,
                conn.user_id,
                { abortSignal: AbortSignal.timeout(UNDERSTAND_TIMEOUT_MS) },
              );
              await db.markUnderstood(row.id, {
                understanding,
                model,
                understood_at: deps.now().toISOString(),
              });
              result.understood++;
              const from = startedAt.get(row.folder);
              if (from && Date.parse(row.received_at) >= Date.parse(from)) await applyRow(row, understanding);
            } catch (err) {
              result.errors++;
              await db.markError(row.id, messageOf(err));
            }
          }
        } finally {
          // Claimed but not reached (deadline, or a write failed): hand back.
          const left = claimed.slice(next).map((r) => r.id);
          if (left.length) {
            await db.releaseClaims(left).catch((err) =>
              console.error(`[mail-sync] releasing ${left.length} claims failed:`, messageOf(err)),
            );
          }
        }
      }
    } catch (err) {
      console.error(`[mail-sync] connection ${conn.id} failed:`, messageOf(err));
      result.errors++;
    }
  }

  return result;
}

/** Sent mail is "known" when it goes to a client or work contact. */
export function knownCounterparty(row: Parameters<typeof matchCandidates>[0], folder: MailFolder, directory: MailDirectory): boolean {
  if (folder === "inbox") return isKnownSender(row.from_address, directory);
  const c = matchCandidates(row, directory);
  return c.clients.length > 0 || c.workContacts.length > 0;
}

async function attachmentsFor(deps: MailSyncDeps, token: string, graphId: string): Promise<MailAttachmentMeta[]> {
  try {
    return (await deps.graph.listAttachments(token, graphId)).map((a) => ({
      id: a.id,
      name: a.name,
      contentType: a.contentType,
      size: a.size,
      isInline: a.isInline,
    }));
  } catch (err) {
    console.error(`[mail-sync] attachments for a message failed:`, statusOf(err) ?? "", messageOf(err));
    return [];
  }
}

/**
 * Insert a page's rows. If the batch fails, insert one by one; a row that
 * still fails is stored without its text as status 'error', so one bad
 * message never holds up the page. Throws (so the caller keeps its old
 * delta link and the next run retries the page) when a fallback insert also
 * fails, or when every row of a multi-row page failed: that is the database,
 * not the mail.
 */
async function insertRows(db: MailSyncDb, rows: NewMailRow[]): Promise<{ inserted: Set<string>; errors: number }> {
  try {
    return { inserted: new Set(await db.insertMessages(rows)), errors: 0 };
  } catch (err) {
    console.error(`[mail-sync] batch insert of ${rows.length} failed, retrying one by one:`, messageOf(err));
  }
  const inserted = new Set<string>();
  let errors = 0;
  for (const row of rows) {
    try {
      for (const id of await db.insertMessages([row])) inserted.add(id);
    } catch (err) {
      errors++;
      const message = messageOf(err);
      try {
        await db.insertMessages([
          {
            ...row,
            subject: null,
            from_name: null,
            body_text: null,
            attachments: [],
            status: "error",
            skip_reason: null,
            error: `store failed: ${message}`,
          },
        ]);
      } catch (err2) {
        throw new Error(`mail_messages insert failed: ${message}; fallback: ${messageOf(err2)}`);
      }
    }
  }
  if (rows.length > 1 && errors === rows.length) {
    throw new Error(`mail_messages insert failed for all ${rows.length} rows`);
  }
  return { inserted, errors };
}

async function syncFolder(
  deps: MailSyncDeps,
  userId: string,
  folder: MailFolder,
  token: string,
  ownAddresses: string[],
  directory: MailDirectory,
  pastDeadline: () => boolean,
): Promise<{ stored: number; skipped: number; errors: number }> {
  const { db, graph } = deps;
  let state = await db.getSyncState(userId, folder);
  if (!state) state = await db.createSyncState(userId, folder, deps.now().toISOString());

  const since = new Date(state.started_at);
  let link: string | null = state.delta_link;
  let resetDone = false;
  let stored = 0;
  let skipped = 0;
  let errors = 0;
  const seen = new Set<string>();

  for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
    if (pastDeadline()) break;
    let page: Awaited<ReturnType<typeof DeltaPage>>;
    try {
      page = link
        ? await graph.deltaPage(token, { folder, deltaLink: link })
        : await graph.deltaPage(token, { folder, since });
    } catch (err) {
      // 410 Gone: Graph reset the sync. Start again from when intake began.
      if (statusOf(err) === 410 && link && !resetDone) {
        resetDone = true;
        link = null;
        await db.saveSyncState(userId, folder, { delta_link: null });
        pageNo = -1;
        continue;
      }
      throw err;
    }

    const fresh = page.messages.filter((m) => !seen.has(m.id));
    for (const m of fresh) seen.add(m.id);
    const existing = fresh.length
      ? await db.existingGraphIds(userId, fresh.map((m) => m.id))
      : new Set<string>();

    const rows: NewMailRow[] = [];
    for (const m of fresh) {
      if (existing.has(m.id)) continue;
      const base = toStoredMessage(m, folder);
      const attachments = base.has_attachments ? await attachmentsFor(deps, token, m.id) : [];
      const reason = skipReason(base, ownAddresses, knownCounterparty(base, folder, directory));
      rows.push({
        ...base,
        user_id: userId,
        attachments,
        status: reason ? "skipped" : "pending",
        skip_reason: reason,
      });
    }
    if (rows.length) {
      const { inserted, errors: rowErrors } = await insertRows(db, rows);
      stored += inserted.size;
      skipped += rows.filter((r) => r.status === "skipped" && inserted.has(r.graph_id)).length;
      errors += rowErrors;
    }

    if (page.deltaLink) {
      await db.saveSyncState(userId, folder, {
        delta_link: page.deltaLink,
        last_run_at: deps.now().toISOString(),
      });
      return { stored, skipped, errors };
    }
    if (!page.nextLink) break;
    link = page.nextLink;
  }

  // Out of pages or time (or Graph returned neither link): keep the place so
  // the next run resumes from here.
  if (link && link !== state.delta_link) {
    await db.saveSyncState(userId, folder, { delta_link: link });
  }
  return { stored, skipped, errors };
}

// ── Supabase-backed db ──────────────────────────────────────────────────────

function monthsAgoISODate(now: Date, months: number): string {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
}

/** Read every row of a query, DIRECTORY_PAGE at a time, ordered by id. */
async function selectAll(
  label: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let from = 0; ; from += DIRECTORY_PAGE) {
    const { data, error } = await page(from, from + DIRECTORY_PAGE - 1);
    if (error) throw new Error(`${label}: ${error.message}`);
    rows.push(...(data ?? []));
    if ((data ?? []).length < DIRECTORY_PAGE) return rows;
  }
}

/** The production db over the service-role client. Every read is filtered by user_id. */
export function supabaseMailSyncDb(admin: SupabaseClient): MailSyncDb {
  const fail = (label: string, error: { message: string } | null) => {
    if (error) throw new Error(`${label}: ${error.message}`);
  };
  return {
    async listConnections() {
      const { data, error } = await admin
        .from("email_connections")
        .select("id, user_id, email_address, access_token_enc, refresh_token_enc, expires_at")
        .eq("provider", "microsoft");
      fail("email_connections", error);
      return (data ?? []) as MailSyncConnection[];
    },
    async userEmail(userId) {
      const { data, error } = await admin.auth.admin.getUserById(userId);
      if (error) return null;
      return data.user?.email ?? null;
    },
    async getSyncState(userId, folder) {
      const { data, error } = await admin
        .from("mail_sync_state")
        .select("user_id, folder, delta_link, started_at, last_run_at")
        .eq("user_id", userId)
        .eq("folder", folder)
        .maybeSingle();
      fail("mail_sync_state", error);
      return (data as MailSyncState | null) ?? null;
    },
    async createSyncState(userId, folder, startedAt) {
      const { data, error } = await admin
        .from("mail_sync_state")
        .upsert(
          { user_id: userId, folder, started_at: startedAt },
          { onConflict: "user_id,folder", ignoreDuplicates: true },
        )
        .select("user_id, folder, delta_link, started_at, last_run_at");
      fail("mail_sync_state insert", error);
      const row = (data as MailSyncState[] | null)?.[0];
      if (row) return row;
      // Another run made it first: read it back.
      const existing = await this.getSyncState(userId, folder);
      if (!existing) throw new Error("mail_sync_state: row missing after insert");
      return existing;
    },
    async saveSyncState(userId, folder, patch) {
      const { error } = await admin
        .from("mail_sync_state")
        .update(patch)
        .eq("user_id", userId)
        .eq("folder", folder);
      fail("mail_sync_state update", error);
    },
    async existingGraphIds(userId, graphIds) {
      const found = new Set<string>();
      for (let i = 0; i < graphIds.length; i += LOOKUP_CHUNK) {
        const { data, error } = await admin
          .from("mail_messages")
          .select("graph_id")
          .eq("user_id", userId)
          .in("graph_id", graphIds.slice(i, i + LOOKUP_CHUNK));
        fail("mail_messages lookup", error);
        for (const r of (data ?? []) as { graph_id: string }[]) found.add(r.graph_id);
      }
      return found;
    },
    async insertMessages(rows) {
      const { data, error } = await admin
        .from("mail_messages")
        .upsert(rows, { onConflict: "user_id,graph_id", ignoreDuplicates: true })
        .select("graph_id");
      fail("mail_messages insert", error);
      return ((data ?? []) as { graph_id: string }[]).map((r) => r.graph_id);
    },
    async claimPending(userId, limit, claimedAt) {
      const { data: ids, error: readError } = await admin
        .from("mail_messages")
        .select("id")
        .eq("user_id", userId)
        .eq("status", "pending")
        .in("folder", ["inbox", "sent"])
        .order("received_at", { ascending: true })
        .limit(limit);
      fail("mail_messages pending", readError);
      const wanted = ((ids ?? []) as { id: string }[]).map((r) => r.id);
      if (!wanted.length) return [];
      // The status filter makes the claim atomic per row: a row another run
      // moved first is not updated, so it is not returned here.
      const { data, error } = await admin
        .from("mail_messages")
        .update({ status: "processing", claimed_at: claimedAt })
        .eq("user_id", userId)
        .eq("status", "pending")
        .in("id", wanted)
        .select("*");
      fail("mail_messages claim", error);
      return ((data ?? []) as MailMessage[]).sort((a, b) => a.received_at.localeCompare(b.received_at));
    },
    async releaseClaims(ids) {
      const { error } = await admin
        .from("mail_messages")
        .update({ status: "pending", claimed_at: null })
        .eq("status", "processing")
        .in("id", ids);
      fail("mail_messages release", error);
    },
    async releaseStaleClaims(claimedBefore) {
      const { data, error } = await admin
        .from("mail_messages")
        .update({ status: "pending", claimed_at: null })
        .eq("status", "processing")
        .lt("claimed_at", claimedBefore)
        .select("id");
      fail("mail_messages stale claims", error);
      return (data ?? []).length;
    },
    async countClaimedSince(userId, since) {
      const { count, error } = await admin
        .from("mail_messages")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId)
        .gte("claimed_at", since);
      fail("mail_messages daily count", error);
      return count ?? 0;
    },
    async markUnderstood(id, patch) {
      const { error } = await admin
        .from("mail_messages")
        .update({ status: "understood", error: null, ...patch })
        .eq("id", id);
      fail("mail_messages understood", error);
    },
    async markApplied(id, appliedAt) {
      const { error } = await admin
        .from("mail_messages")
        .update({ applied_at: appliedAt, apply_error: null })
        .eq("id", id);
      fail("mail_messages applied", error);
    },
    async claimApplyAttempt(id, attempts) {
      const { data, error } = await admin
        .from("mail_messages")
        // A placeholder error until it finishes, so a killed run leaves a reason.
        .update({ apply_attempts: attempts + 1, apply_error: APPLY_INTERRUPTED })
        .eq("id", id)
        .eq("apply_attempts", attempts)
        .is("applied_at", null)
        .select("id");
      fail("mail_messages apply attempt", error);
      return (data ?? []).length > 0;
    },
    async markApplyFailed(id, message) {
      const { error } = await admin
        .from("mail_messages")
        .update({ apply_error: message.slice(0, APPLY_ERROR_MAX) })
        .eq("id", id);
      fail("mail_messages apply failed", error);
    },
    async listUnapplied(userId, limit) {
      const rows: MailMessage[] = [];
      for (const folder of FOLDERS) {
        const state = await this.getSyncState(userId, folder);
        if (!state) continue;
        const { data, error } = await admin
          .from("mail_messages")
          .select("*")
          .eq("user_id", userId)
          .eq("folder", folder)
          .eq("status", "understood")
          .is("applied_at", null)
          .lt("apply_attempts", MAX_APPLY_ATTEMPTS)
          .gte("received_at", state.started_at)
          .order("received_at", { ascending: true })
          .limit(limit);
        fail("mail_messages unapplied", error);
        rows.push(...((data ?? []) as MailMessage[]));
      }
      return rows.sort((a, b) => a.received_at.localeCompare(b.received_at)).slice(0, limit);
    },
    async markError(id, message) {
      const { error } = await admin
        .from("mail_messages")
        .update({ status: "error", error: message })
        .eq("id", id);
      fail("mail_messages error", error);
    },
    async loadDirectory(userId, now) {
      const since = monthsAgoISODate(now, DIRECTORY_MONTHS);
      const [clients, contacts, deals, txs] = await Promise.all([
        selectAll("clients", (from, to) =>
          admin
            .from("clients")
            .select("id, name, email")
            .eq("user_id", userId)
            .not("email", "is", null)
            .is("merged_into_client_id", null)
            .order("id")
            .range(from, to),
        ),
        selectAll("work_contacts", (from, to) =>
          admin
            .from("work_contacts")
            .select("id, name, email, role")
            .eq("user_id", userId)
            .order("id")
            .range(from, to),
        ),
        selectAll("pipeline_deals", (from, to) =>
          admin
            .from("pipeline_deals")
            .select("id, address, client_name")
            .eq("user_id", userId)
            .not("stage", "in", "(closed,lost)")
            .order("id")
            .range(from, to),
        ),
        selectAll("transactions", (from, to) =>
          admin
            .from("transactions")
            .select("id, address, client_name")
            .eq("user_id", userId)
            .neq("status", "fallen")
            .gte("date", since)
            .order("id")
            .range(from, to),
        ),
      ]);
      type Named = { id: string; name: string | null; email: string | null };
      type DealRow = { id: string; address: string | null; client_name: string | null };
      return {
        clients: (clients as Named[]).map((c) => ({ id: c.id, name: c.name ?? "", email: c.email })),
        workContacts: (contacts as (Named & { role: string | null })[]).map((c) => ({
          id: c.id,
          name: c.name ?? "",
          email: c.email,
          role: c.role ?? "",
        })),
        deals: [
          ...(deals as DealRow[])
            .filter((d) => d.address)
            .map((d) => ({ ref: { pipelineDealId: d.id }, address: d.address!, clientName: d.client_name })),
          ...(txs as DealRow[])
            .filter((t) => t.address)
            .map((t) => ({ ref: { transactionId: t.id }, address: t.address!, clientName: t.client_name })),
        ],
      };
    },
  };
}

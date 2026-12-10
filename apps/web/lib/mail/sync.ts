/**
 * The 5-minute mail sync: pull new Inbox and Sent Items mail from Microsoft
 * Graph for each connected account, store it once, mark the mail to skip,
 * then understand the oldest pending messages.
 *
 * Writes go to mail_messages and mail_sync_state only (plus the token
 * refresh the route persists). Nothing here sends mail or touches contacts,
 * clients, deals, transactions, tasks, expenses, drafts or calendars.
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
import type { understandMessage } from "@/lib/mail/understanding";

const FOLDERS: MailFolder[] = ["inbox", "sent"];
/** Pages per folder per run (50 messages a page). The next run resumes. */
const MAX_PAGES = 20;
const DIRECTORY_MONTHS = 18;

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
  "id" | "understanding" | "model" | "error" | "understood_at" | "created_at"
>;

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
  /** Pending inbox and sent messages, oldest received_at first. */
  pendingMessages(userId: string, limit: number): Promise<MailMessage[]>;
  markUnderstood(
    id: string,
    patch: { understanding: unknown; model: string; understood_at: string },
  ): Promise<void>;
  markError(id: string, error: string): Promise<void>;
  loadDirectory(userId: string, now: Date): Promise<MailDirectory>;
}

export interface MailSyncDeps {
  db: MailSyncDb;
  now: () => Date;
  graph: { deltaPage: typeof DeltaPage; listAttachments: typeof ListAttachments };
  understand: typeof understandMessage;
  tokenFor: (conn: MailSyncConnection) => Promise<string>;
}

export interface MailSyncResult {
  users: number;
  stored: number;
  skipped: number;
  understood: number;
  errors: number;
}

function messageOf(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number } | null)?.status;
}

export async function runMailSync(
  deps: MailSyncDeps,
  opts: { maxUnderstand?: number } = {},
): Promise<MailSyncResult> {
  const { db } = deps;
  const result: MailSyncResult = { users: 0, stored: 0, skipped: 0, understood: 0, errors: 0 };
  let budget = opts.maxUnderstand ?? 25;

  const connections = await db.listConnections();
  for (const conn of connections) {
    result.users++;
    let token: string;
    try {
      token = await deps.tokenFor(conn);
    } catch (err) {
      console.error(`[mail-sync] token for connection ${conn.id} failed:`, statusOf(err) ?? "", messageOf(err));
      result.errors++;
      continue;
    }

    try {
      const authEmail = await db.userEmail(conn.user_id);
      const ownAddresses = [conn.email_address, authEmail]
        .filter((a): a is string => !!a)
        .map((a) => a.trim().toLowerCase());
      const directory = await db.loadDirectory(conn.user_id, deps.now());

      for (const folder of FOLDERS) {
        try {
          const counts = await syncFolder(deps, conn.user_id, folder, token, ownAddresses, directory);
          result.stored += counts.stored;
          result.skipped += counts.skipped;
        } catch (err) {
          console.error(`[mail-sync] ${folder} for connection ${conn.id} failed:`, statusOf(err) ?? "", messageOf(err));
          result.errors++;
        }
      }

      if (budget > 0) {
        const pending = await db.pendingMessages(conn.user_id, budget);
        for (const row of pending) {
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
            );
            await db.markUnderstood(row.id, {
              understanding,
              model,
              understood_at: deps.now().toISOString(),
            });
            result.understood++;
          } catch (err) {
            result.errors++;
            await db.markError(row.id, messageOf(err));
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

async function syncFolder(
  deps: MailSyncDeps,
  userId: string,
  folder: MailFolder,
  token: string,
  ownAddresses: string[],
  directory: MailDirectory,
): Promise<{ stored: number; skipped: number }> {
  const { db, graph } = deps;
  let state = await db.getSyncState(userId, folder);
  if (!state) state = await db.createSyncState(userId, folder, deps.now().toISOString());

  const since = new Date(state.started_at);
  let link: string | null = state.delta_link;
  let resetDone = false;
  let stored = 0;
  let skipped = 0;
  const seen = new Set<string>();

  for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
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
      const attachments: MailAttachmentMeta[] = base.has_attachments
        ? (await graph.listAttachments(token, m.id)).map((a) => ({
            id: a.id,
            name: a.name,
            contentType: a.contentType,
            size: a.size,
            isInline: a.isInline,
          }))
        : [];
      const reason = skipReason(base, ownAddresses, isKnownSender(base.from_address, directory));
      rows.push({
        ...base,
        user_id: userId,
        attachments,
        status: reason ? "skipped" : "pending",
        skip_reason: reason,
      });
    }
    if (rows.length) {
      const inserted = new Set(await db.insertMessages(rows));
      stored += inserted.size;
      skipped += rows.filter((r) => r.status === "skipped" && inserted.has(r.graph_id)).length;
    }

    if (page.deltaLink) {
      await db.saveSyncState(userId, folder, {
        delta_link: page.deltaLink,
        last_run_at: deps.now().toISOString(),
      });
      return { stored, skipped };
    }
    if (!page.nextLink) break;
    link = page.nextLink;
  }

  // Ran out of pages (or Graph returned neither link): keep the place so the
  // next run resumes from here.
  if (link && link !== state.delta_link) {
    await db.saveSyncState(userId, folder, { delta_link: link });
  }
  return { stored, skipped };
}

// ── Supabase-backed db ──────────────────────────────────────────────────────

function monthsAgoISODate(now: Date, months: number): string {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d.toISOString().slice(0, 10);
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
      const { data, error } = await admin
        .from("mail_messages")
        .select("graph_id")
        .eq("user_id", userId)
        .in("graph_id", graphIds);
      fail("mail_messages lookup", error);
      return new Set(((data ?? []) as { graph_id: string }[]).map((r) => r.graph_id));
    },
    async insertMessages(rows) {
      const { data, error } = await admin
        .from("mail_messages")
        .upsert(rows, { onConflict: "user_id,graph_id", ignoreDuplicates: true })
        .select("graph_id");
      fail("mail_messages insert", error);
      return ((data ?? []) as { graph_id: string }[]).map((r) => r.graph_id);
    },
    async pendingMessages(userId, limit) {
      const { data, error } = await admin
        .from("mail_messages")
        .select("*")
        .eq("user_id", userId)
        .eq("status", "pending")
        .in("folder", ["inbox", "sent"])
        .order("received_at", { ascending: true })
        .limit(limit);
      fail("mail_messages pending", error);
      return (data ?? []) as MailMessage[];
    },
    async markUnderstood(id, patch) {
      const { error } = await admin
        .from("mail_messages")
        .update({ status: "understood", error: null, ...patch })
        .eq("id", id);
      fail("mail_messages understood", error);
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
        admin
          .from("clients")
          .select("id, name, email")
          .eq("user_id", userId)
          .not("email", "is", null)
          .is("merged_into_client_id", null),
        admin.from("work_contacts").select("id, name, email, role").eq("user_id", userId),
        admin
          .from("pipeline_deals")
          .select("id, address, client_name")
          .eq("user_id", userId)
          .not("stage", "in", "(closed,lost)"),
        admin
          .from("transactions")
          .select("id, address, client_name")
          .eq("user_id", userId)
          .neq("status", "fallen")
          .gte("date", since),
      ]);
      fail("clients", clients.error);
      fail("work_contacts", contacts.error);
      fail("pipeline_deals", deals.error);
      fail("transactions", txs.error);
      type Named = { id: string; name: string | null; email: string | null };
      type DealRow = { id: string; address: string | null; client_name: string | null };
      return {
        clients: ((clients.data ?? []) as Named[]).map((c) => ({ id: c.id, name: c.name ?? "", email: c.email })),
        workContacts: ((contacts.data ?? []) as (Named & { role: string | null })[]).map((c) => ({
          id: c.id,
          name: c.name ?? "",
          email: c.email,
          role: c.role ?? "",
        })),
        deals: [
          ...((deals.data ?? []) as DealRow[])
            .filter((d) => d.address)
            .map((d) => ({ ref: { pipelineDealId: d.id }, address: d.address!, clientName: d.client_name })),
          ...((txs.data ?? []) as DealRow[])
            .filter((t) => t.address)
            .map((t) => ({ ref: { transactionId: t.id }, address: t.address!, clientName: t.client_name })),
        ],
      };
    },
  };
}

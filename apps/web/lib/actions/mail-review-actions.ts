"use server";

/**
 * Mail review: a read-only list of what Agent Runway made of recent mail.
 * Runs on the signed-in user's own client, so RLS limits every read to their
 * rows. The only write is dismissing a flag (status, plus clearing its phone alert, via lib/mail/flag-dismiss.ts). Ids inside each understanding (client, work
 * contact, deal) are turned into names with one batched read per table.
 */

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { dismissFlagForUser } from "@/lib/mail/flag-dismiss";
import type { ActionResult } from "@/lib/actions/deal-file-actions";
import {
  normaliseUnderstanding,
  type AssistantFlagItem,
  type MailReviewFilter,
  type MailReviewItem,
} from "@/lib/mail/review-display";

const MAX_LIMIT = 200;

type Row = {
  id: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  received_at: string;
  folder: string;
  status: string;
  skip_reason: string | null;
  error: string | null;
  apply_error: string | null;
  apply_attempts: number;
  draft_state: string;
  draft_web_link: string | null;
  replied_at: string | null;
  understanding: unknown;
};

export async function listMailReview(
  filter: MailReviewFilter,
  limit = 50,
): Promise<ActionResult<{ items: MailReviewItem[] }>> {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { ok: false, error: "Sign in to continue." };

    const n = Math.max(1, Math.min(MAX_LIMIT, Math.floor(Number(limit)) || 50));
    let q = supabase
      .from("mail_messages")
      .select("id, subject, from_name, from_address, received_at, folder, status, skip_reason, error, apply_error, apply_attempts, draft_state, draft_web_link, replied_at, understanding")
      .order("received_at", { ascending: false })
      .limit(n);
    if (filter === "understood" || filter === "skipped" || filter === "error") {
      q = q.eq("status", filter);
    } else if (filter === "all") {
      q = q.not("status", "in", "(pending,processing)");
    } else {
      return { ok: false, error: "Unknown filter." };
    }
    const { data, error } = await q;
    if (error) return { ok: false, error: "Could not load your mail. Try again." };
    const rows = (data ?? []) as Row[];

    const parsed = rows.map((r) => ({ r, u: normaliseUnderstanding(r.understanding) }));
    const clientIds = new Set<string>();
    const workIds = new Set<string>();
    const pipelineIds = new Set<string>();
    const txIds = new Set<string>();
    for (const { u } of parsed) {
      if (!u) continue;
      if (u.contact.matchedClientId) clientIds.add(u.contact.matchedClientId);
      if (u.contact.matchedWorkContactId) workIds.add(u.contact.matchedWorkContactId);
      const ref = u.deal.ref;
      if (ref && "pipelineDealId" in ref) pipelineIds.add(ref.pipelineDealId);
      if (ref && "transactionId" in ref) txIds.add(ref.transactionId);
    }

    const [clients, work, deals, txs] = await Promise.all([
      clientIds.size
        ? supabase.from("clients").select("id, name").in("id", [...clientIds])
        : Promise.resolve({ data: [] as { id: string; name: string }[] }),
      workIds.size
        ? supabase.from("work_contacts").select("id, name, role").in("id", [...workIds])
        : Promise.resolve({ data: [] as { id: string; name: string; role: string }[] }),
      pipelineIds.size
        ? supabase.from("pipeline_deals").select("id, address").in("id", [...pipelineIds])
        : Promise.resolve({ data: [] as { id: string; address: string | null }[] }),
      txIds.size
        ? supabase.from("transactions").select("id, address").in("id", [...txIds])
        : Promise.resolve({ data: [] as { id: string; address: string | null }[] }),
    ]);
    const clientName = new Map((clients.data ?? []).map((c) => [c.id, c.name]));
    const workMap = new Map((work.data ?? []).map((c) => [c.id, { name: c.name, role: c.role }]));
    const dealAddr = new Map((deals.data ?? []).map((d) => [`p:${d.id}`, d.address]));
    for (const t of txs.data ?? []) dealAddr.set(`t:${t.id}`, t.address);

    const items: MailReviewItem[] = parsed.map(({ r, u }) => {
      const ref = u?.deal.ref ?? null;
      const key = ref ? ("pipelineDealId" in ref ? `p:${ref.pipelineDealId}` : `t:${ref.transactionId}`) : null;
      return {
        id: r.id,
        subject: r.subject,
        fromName: r.from_name,
        fromAddress: r.from_address,
        receivedAt: r.received_at,
        folder: r.folder,
        status: r.status,
        skipReason: r.skip_reason,
        error: r.error,
        applyFailed: r.status === "understood" && r.apply_attempts >= 3 && !!r.apply_error,
        draftState: r.draft_state,
        draftWebLink: r.draft_web_link,
        repliedAt: r.replied_at,
        understanding: u,
        names: {
          client: u?.contact.matchedClientId ? (clientName.get(u.contact.matchedClientId) ?? null) : null,
          workContact: u?.contact.matchedWorkContactId ? (workMap.get(u.contact.matchedWorkContactId) ?? null) : null,
          deal: key ? (dealAddr.get(key) ?? null) : null,
        },
      };
    });
    return { ok: true, items };
  } catch {
    return { ok: false, error: "Could not load your mail. Try again." };
  }
}

const MAX_FLAGS = 100;

/** Open "needs your eye" flags, newest first, each with its deal's address. */
export async function listOpenFlags(): Promise<ActionResult<{ flags: AssistantFlagItem[] }>> {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { ok: false, error: "Sign in to continue." };

    const { data, error } = await supabase
      .from("assistant_flags")
      .select("id, kind, title, details, deal_file_id, created_at")
      .eq("status", "open")
      .order("created_at", { ascending: false })
      .limit(MAX_FLAGS);
    if (error) return { ok: false, error: "Could not load your flags. Try again." };
    const rows = (data ?? []) as {
      id: string;
      kind: string;
      title: string;
      details: unknown;
      deal_file_id: string | null;
      created_at: string;
    }[];

    const fileIds = [...new Set(rows.map((r) => r.deal_file_id).filter((x): x is string => !!x))];
    const addrByFile = new Map<string, string | null>();
    if (fileIds.length > 0) {
      const { data: files } = await supabase
        .from("deal_files")
        .select("id, pipeline_deal_id, transaction_id")
        .in("id", fileIds);
      const fileRows = (files ?? []) as { id: string; pipeline_deal_id: string | null; transaction_id: string | null }[];
      const pIds = [...new Set(fileRows.map((f) => f.pipeline_deal_id).filter((x): x is string => !!x))];
      const tIds = [...new Set(fileRows.map((f) => f.transaction_id).filter((x): x is string => !!x))];
      const [deals, txs] = await Promise.all([
        pIds.length
          ? supabase.from("pipeline_deals").select("id, address").in("id", pIds)
          : Promise.resolve({ data: [] as { id: string; address: string | null }[] }),
        tIds.length
          ? supabase.from("transactions").select("id, address").in("id", tIds)
          : Promise.resolve({ data: [] as { id: string; address: string | null }[] }),
      ]);
      const pAddr = new Map((deals.data ?? []).map((d) => [d.id, d.address]));
      const tAddr = new Map((txs.data ?? []).map((t) => [t.id, t.address]));
      for (const f of fileRows) {
        const a = (f.pipeline_deal_id && pAddr.get(f.pipeline_deal_id)) || (f.transaction_id && tAddr.get(f.transaction_id)) || null;
        addrByFile.set(f.id, a || null);
      }
    }

    return {
      ok: true,
      flags: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        title: r.title,
        details: r.details && typeof r.details === "object" && !Array.isArray(r.details) ? (r.details as Record<string, unknown>) : {},
        dealAddress: r.deal_file_id ? (addrByFile.get(r.deal_file_id) ?? null) : null,
        createdAt: r.created_at,
      })),
    };
  } catch {
    return { ok: false, error: "Could not load your flags. Try again." };
  }
}

/** Mark one flag done. Changes only its status, on the user's own client. */
export async function dismissFlag(id: string): Promise<ActionResult> {
  try {
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return { ok: false, error: "Could not mark that done. Try again." };
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { ok: false, error: "Sign in to continue." };
    // The shared writer also removes the flag's phone alert; it is scoped by the signed-in user's id.
    const found = await dismissFlagForUser(createAdminClient(), user.id, id);
    if (!found) return { ok: false, error: "Could not mark that done. Try again." };
    return { ok: true };
  } catch {
    return { ok: false, error: "Could not mark that done. Try again." };
  }
}

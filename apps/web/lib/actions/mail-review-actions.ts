"use server";

/**
 * Mail review: a read-only list of what Agent Runway made of recent mail.
 * Runs on the signed-in user's own client, so RLS limits every read to their
 * rows. Nothing here writes. Ids inside each understanding (client, work
 * contact, deal) are turned into names with one batched read per table.
 */

import { createClient } from "@/lib/supabase/server";
import type { ActionResult } from "@/lib/actions/deal-file-actions";
import type { MailUnderstanding } from "@/lib/mail/understanding";
import type { MailReviewFilter, MailReviewItem } from "@/lib/mail/review-display";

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
  understanding: unknown;
};

function asUnderstanding(v: unknown): MailUnderstanding | null {
  if (!v || typeof v !== "object") return null;
  const u = v as Partial<MailUnderstanding>;
  if (!u.contact || !u.deal || !Array.isArray(u.facts)) return null;
  return {
    ...(u as MailUnderstanding),
    personalDetails: u.personalDetails ?? [],
    documents: u.documents ?? [],
  };
}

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
      .select("id, subject, from_name, from_address, received_at, folder, status, skip_reason, error, understanding")
      .order("received_at", { ascending: false })
      .limit(n);
    if (filter === "understood" || filter === "skipped" || filter === "error") {
      q = q.eq("status", filter);
    } else if (filter === "all") {
      q = q.neq("status", "pending");
    } else {
      return { ok: false, error: "Unknown filter." };
    }
    const { data, error } = await q;
    if (error) return { ok: false, error: "Could not load your mail. Try again." };
    const rows = (data ?? []) as Row[];

    const parsed = rows.map((r) => ({ r, u: asUnderstanding(r.understanding) }));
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

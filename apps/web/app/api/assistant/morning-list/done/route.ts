/**
 * POST /api/assistant/morning-list/done
 *
 * Andrew pressed "Done" on the morning list: user_settings.assistant_list_done_at
 * becomes now, so the next list starts from the later of that and 24 hours
 * back (see morning-list.ts). The user id comes from the session only.
 * Returns 200 { ok: true }; 401 signed out.
 */
import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/supabase/request-user";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

export async function POST(req: Request): Promise<NextResponse> {
  const auth = await getRequestUser(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = auth.user.id;
  const doneAt = new Date().toISOString();

  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("user_settings")
      .update({ assistant_list_done_at: doneAt })
      .eq("user_id", userId)
      .select("user_id");
    if (error) throw new Error(`user_settings update failed: ${error.code ?? "refused"}`);
    if (!data || data.length === 0) {
      const { error: insertError } = await admin
        .from("user_settings")
        .upsert({ user_id: userId, assistant_list_done_at: doneAt }, { onConflict: "user_id" });
      if (insertError) throw new Error(`user_settings insert failed: ${insertError.code ?? "refused"}`);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[morning-list/done] failed for", userId, err instanceof Error ? err.message : "unknown");
    return NextResponse.json({ ok: false, error: "Couldn't save that. Try again." }, { status: 500 });
  }
}

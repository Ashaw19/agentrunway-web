/**
 * POST /api/crm/people-groups: sort people as family, friends and clients
 * (lib/crm/people-groups.ts). One request does one thing:
 *
 *   { client_ids, personal_circle?, is_client? }  label these people
 *   { family_last_names }                         save the last names that mean family
 */

import { NextResponse } from "next/server";
import { z } from "zod";
import { PERSONAL_CIRCLES } from "@agent-runway/core/lib/people-groups";
import { apiError, authenticateRequest } from "@/lib/api-helpers";
import { MAX_PEOPLE_PER_SORT, labelPeople, saveFamilyLastNames } from "@/lib/crm/people-groups";

const LabelBody = z.object({
  client_ids:      z.array(z.string().uuid()).min(1).max(MAX_PEOPLE_PER_SORT),
  personal_circle: z.enum(PERSONAL_CIRCLES).nullable().optional(),
  is_client:       z.boolean().optional(),
}).strict().refine((b) => b.personal_circle !== undefined || b.is_client !== undefined);

const NamesBody = z.object({ family_last_names: z.array(z.string().max(60)).max(50) }).strict();

export async function POST(req: Request) {
  const auth = await authenticateRequest();
  if (auth.error) return auth.error;
  const { supabase, userId } = auth;

  const body: unknown = await req.json().catch(() => null);

  const names = NamesBody.safeParse(body);
  if (names.success) {
    const res = await saveFamilyLastNames(supabase, userId, names.data.family_last_names);
    return res.ok ? NextResponse.json({ family_last_names: res.names, client_ids: res.ids }) : apiError(res.message);
  }

  const label = LabelBody.safeParse(body);
  if (!label.success) return apiError("Pick at least one person and a group.", 400);
  const { client_ids, ...patch } = label.data;
  const res = await labelPeople(supabase, userId, client_ids, patch);
  return res.ok ? NextResponse.json({ client_ids: res.ids }) : apiError(res.message);
}

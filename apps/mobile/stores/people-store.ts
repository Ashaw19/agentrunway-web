/**
 * People I work with (realtors, lawyers, lenders...) on the phone, and who is
 * on which deal. Every write goes through core's writers
 * (core/lib/work-contact-writers.ts), the same ones web's People page and
 * deal documents panel use, on the signed-in user's own client (RLS).
 *
 * Online only: a person or a link to a deal that fails says so and is not
 * queued. Adding realtors from a list and deleting a person stay on web.
 */

import { create } from "zustand";
import type { AgentSide, WorkContact, WorkContactRole } from "@agent-runway/core/types/database";
import type { DealRef } from "@agent-runway/core/lib/deal-documents/deal-files";
import {
  addPersonToDeal,
  dealsForWorkContact,
  peopleOnDeal,
  removeDealParty,
  saveWorkContact,
  updateDealPartySide,
  type DealPartyWithPerson,
  type WorkContactDeal,
  type WorkContactError,
  type WorkContactInput,
} from "@agent-runway/core/lib/work-contact-writers";
import { supabase } from "@/lib/supabase";
import { signedInUserId } from "@/lib/signed-in-user";
import i18n from "@/lib/i18n";
import { useToastStore } from "./toast-store";

function sayError(code: WorkContactError) {
  useToastStore.getState().show(i18n.t(`clients:people.errors.${code}`), "error");
}

interface PeopleState {
  people: WorkContact[];
  loaded: boolean;
  loading: boolean;
  load: () => Promise<void>;
  /** Saves a new or changed person; null when it did not save (a toast says why). */
  save: (input: WorkContactInput) => Promise<WorkContact | null>;
  dealsFor: (personId: string) => Promise<WorkContactDeal[] | null>;
  onDeal: (ref: DealRef) => Promise<DealPartyWithPerson[] | null>;
  addToDeal: (ref: DealRef, personId: string, role: WorkContactRole, side: AgentSide | null) => Promise<boolean>;
  setSide: (partyId: string, side: AgentSide | null) => Promise<boolean>;
  removeFromDeal: (partyId: string) => Promise<boolean>;
}

export const usePeopleStore = create<PeopleState>((set, get) => ({
  people: [],
  loaded: false,
  loading: false,

  load: async () => {
    if (get().loading) return;
    set({ loading: true });
    try {
      const userId = await signedInUserId();
      if (!userId) return;
      const { data, error } = await supabase
        .from("work_contacts")
        .select("*")
        .eq("user_id", userId)
        .order("name", { ascending: true });
      if (error) {
        sayError("failed");
        return;
      }
      set({ people: (data ?? []) as WorkContact[], loaded: true });
    } finally {
      set({ loading: false });
    }
  },

  save: async (input) => {
    const userId = await signedInUserId();
    if (!userId) {
      sayError("failed");
      return null;
    }
    const res = await saveWorkContact(supabase, userId, input);
    if (!res.ok) {
      sayError(res.error);
      return null;
    }
    const saved = res.contact;
    const others = get().people.filter((p) => p.id !== saved.id);
    set({ people: [...others, saved].sort((a, b) => a.name.localeCompare(b.name)) });
    return saved;
  },

  dealsFor: async (personId) => {
    const userId = await signedInUserId();
    if (!userId) return null;
    const res = await dealsForWorkContact(supabase, userId, personId);
    if (!res.ok) {
      sayError(res.error);
      return null;
    }
    return res.deals;
  },

  onDeal: async (ref) => {
    const userId = await signedInUserId();
    if (!userId) return null;
    const res = await peopleOnDeal(supabase, userId, ref);
    return res.ok ? res.parties : null;
  },

  addToDeal: async (ref, personId, role, side) => {
    const userId = await signedInUserId();
    if (!userId) {
      sayError("failed");
      return false;
    }
    const res = await addPersonToDeal(supabase, userId, ref, personId, role, side);
    if (!res.ok) sayError(res.error);
    return res.ok;
  },

  setSide: async (partyId, side) => {
    const userId = await signedInUserId();
    if (!userId) {
      sayError("failed");
      return false;
    }
    const res = await updateDealPartySide(supabase, userId, partyId, side);
    if (!res.ok) sayError(res.error);
    return res.ok;
  },

  removeFromDeal: async (partyId) => {
    const userId = await signedInUserId();
    if (!userId) {
      sayError("failed");
      return false;
    }
    const res = await removeDealParty(supabase, userId, partyId);
    if (!res.ok) sayError(res.error);
    return res.ok;
  },
}));

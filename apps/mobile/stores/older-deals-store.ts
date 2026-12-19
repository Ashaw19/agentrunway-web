/**
 * Deals dated before this year, for Search and for opening one it finds. Kept
 * out of the data store on purpose: its `transactions` are this year's, and
 * GCI, deal counts and the forecast all add that list up. Read when Search
 * opens; not saved on the phone.
 */
import { create } from "zustand";
import { supabase } from "../lib/supabase";
import { signedInUserId } from "../lib/signed-in-user";
import type { Transaction } from "./data-store";

interface OlderDealsState {
  deals: Transaction[];
  /** The last read failed: what Search shows may be missing earlier years. */
  failed: boolean;
  /** Null when they couldn't be read. */
  load: () => Promise<Transaction[] | null>;
}

const PAGE = 1000;

export const useOlderDealsStore = create<OlderDealsState>((set) => ({
  deals: [],
  failed: false,
  load: async () => {
    try {
      const userId = await signedInUserId();
      if (!userId) throw new Error("not signed in");
      const deals: Transaction[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("transactions")
          .select("*")
          .eq("user_id", userId)
          .lt("date", `${new Date().getFullYear()}-01-01`)
          .order("date", { ascending: false })
          .order("id")
          .range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        deals.push(...((data ?? []) as Transaction[]));
        if ((data ?? []).length < PAGE) break;
      }
      set({ deals, failed: false });
      return deals;
    } catch (err) {
      console.warn("older deals not read:", err instanceof Error ? err.message : err);
      set({ failed: true });
      return null;
    }
  },
}));

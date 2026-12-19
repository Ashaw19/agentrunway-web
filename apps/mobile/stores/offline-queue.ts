/**
 * Offline mutation queue store.
 *
 * Saves made with no connection are kept on the phone and sent when it is
 * back: hooks/useNetworkStatus tries at launch, when the app comes to the
 * front, and every 30 seconds while something waits. Each row carries its id,
 * so one that did land before the connection dropped is not saved twice.
 * Having no connection is never counted against a save. One the database
 * refuses goes to `failed` after MAX_RETRIES, shown on Today.
 */

import { create } from "zustand";
import { storage } from "../lib/mmkv";
import { supabase } from "../lib/supabase";
import { useToastStore } from "./toast-store";
import { whoIsWriting } from "../lib/signed-in-user";
import { tCommon } from "../lib/say";
import { activityRow, clientRow, contactTaskRow, pipelineDealRow, transactionRow } from "@agent-runway/core/lib/write-rows";
import { applyCaptureWrite, insertOnce, isOfflineError, newRecordId, type CaptureWriteCall } from "@agent-runway/core/lib/record-writers";
import { localISODate } from "@agent-runway/core/lib/local-date";

// ── Types ────────────────────────────────────────────────────────────────────

/** The saves that add one row, and the table each goes in. */
export const ADD_TABLE = {
  addClient: "clients",
  addTransaction: "transactions",
  addActivity: "contact_activities",
  addReceipt: "receipt_expenses",
  addTask: "contact_tasks",
  // A potential deal is one of three kinds (core lib/potential-deal).
  addBuyer: "pipeline_deals",
  addListing: "listing_appointments",
  addReferral: "referral_opportunities",
} as const;
export type QueuedAdd = keyof typeof ADD_TABLE;

export interface QueuedMutation {
  id: string;
  /** captureWrite: one confirmed voice-capture write ({ tool, args, id? }), replayed by its Flight Crew writer. */
  type: QueuedAdd | "advanceStage" | "captureWrite";
  payload: any;
  /** Who saved it: never sent as someone else who signs in on this phone. */
  userId?: string | null;
  createdAt: number;
  retryCount: number;
}

interface OfflineQueueStore {
  /**
   * Restores the saved queue and failed list once storage has loaded (app
   * startup). Anything queued this session before then is kept too.
   */
  hydrate: () => void;
  queue: QueuedMutation[];
  failed: QueuedMutation[]; // Mutations that exhausted retries — kept for user review
  isOnline: boolean;
  pendingCount: number;
  failedCount: number;
  _processing: boolean;

  enqueue: (type: QueuedMutation["type"], payload: any, userId?: string | null) => void;
  dequeue: (id: string) => void;
  setOnline: (online: boolean) => void;
  /** Sends what is waiting, in order. Resolves to how many were saved. */
  processQueue: () => Promise<number>;
  /** A client added on this phone that hasn't reached the database yet. */
  isClientWaiting: (clientId: string) => boolean;
  /** Anything added on this phone that isn't in the database yet (waiting, or refused). */
  isRowWaiting: (rowId: string) => boolean;
  /** Lets a potential deal's waiting stage moves go: it was moved, closed or lost since. */
  dropStageMoves: (dealId: string) => void;
  /** Puts every refused save back in the queue and sends it. */
  retryAllFailed: () => Promise<number>;
  /** Lets every refused save go. */
  dismissAllFailed: () => void;
}

// ── MMKV Persistence Helpers ─────────────────────────────────────────────────

const QUEUE_KEY = "offline_queue";
const FAILED_KEY = "offline_failed"; // Permanently failed mutations kept for user review
const MAX_RETRIES = 10;

function loadQueue(): QueuedMutation[] {
  try {
    const raw = storage.getString(QUEUE_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return [];
}

function saveQueue(queue: QueuedMutation[]) {
  try {
    storage.set(QUEUE_KEY, JSON.stringify(queue));
  } catch {
    // ignore
  }
}

function loadFailed(): QueuedMutation[] {
  try {
    const raw = storage.getString(FAILED_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return [];
}

function saveFailed(failed: QueuedMutation[]) {
  try {
    storage.set(FAILED_KEY, JSON.stringify(failed));
  } catch {
    // ignore
  }
}

// ── Mutation Executors ───────────────────────────────────────────────────────
// Rows go through core lib/write-rows, as the store's own writes do: a payload
// queued before 2026-10-14 can carry a null in a NOT NULL text column, or a
// client without name_search, which failed on every replay.

/** Longest one replay waits for an answer before counting as no connection. */
const SEND_TIMEOUT_MS = 15_000;

interface ExecResult {
  ok: boolean;
  /** No connection: the save stays as it is and the rest wait behind it. */
  offline?: boolean;
  /**
   * A queued new client turned out to match a client already on file (same
   * name, added meanwhile, or archived in the Hangar): the writes queued for
   * the new one go on that client.
   */
  remap?: { from: string; to: { id: string; name: string; archived?: boolean } };
}

type DbError = { code?: string; message?: string } | null;
const result = (error: DbError): ExecResult => ({ ok: !error, offline: isOfflineError(error) });

/** The client already on file under a queued client's name, if that's why it was refused. */
async function clientOnFile(userId: string, nameSearch: unknown): Promise<{ id: string; name: string; archived?: boolean } | null> {
  if (typeof nameSearch !== "string" || !nameSearch) return null;
  const { data } = await supabase
    .from("clients")
    .select("id, name, archived_at")
    .eq("user_id", userId)
    .eq("name_search", nameSearch)
    .maybeSingle();
  const row = data as { id: string; name: string; archived_at: string | null } | null;
  return row ? { id: row.id, name: row.name, ...(row.archived_at ? { archived: true } : {}) } : null;
}

async function executeMutation(mutation: QueuedMutation, userId: string): Promise<ExecResult> {
  switch (mutation.type) {
    case "addTransaction": {
      const { error } = await insertOnce(supabase, "transactions", transactionRow({ ...mutation.payload, user_id: userId }, { insert: true }), userId);
      return result(error);
    }
    case "addClient": {
      const row = clientRow({ ...mutation.payload, user_id: userId }) as Record<string, unknown>;
      const { error } = await insertOnce(supabase, "clients", row, userId);
      if (error?.code === "23505" && typeof row.id === "string") {
        const to = await clientOnFile(userId, row.name_search);
        if (to) return { ok: true, remap: { from: row.id, to } };
      }
      return result(error);
    }
    case "addActivity": {
      const { error } = await insertOnce(supabase, "contact_activities", activityRow({ ...mutation.payload, user_id: userId }), userId);
      return result(error);
    }
    case "addReceipt": {
      const { error } = await insertOnce(supabase, "receipt_expenses", { ...mutation.payload, user_id: userId }, userId);
      return result(error);
    }
    case "addTask": {
      const { error } = await insertOnce(supabase, ADD_TABLE.addTask, contactTaskRow({ ...mutation.payload, user_id: userId }), userId);
      return result(error);
    }
    case "addBuyer": {
      const { error } = await insertOnce(supabase, ADD_TABLE.addBuyer, pipelineDealRow({ ...mutation.payload, user_id: userId }), userId);
      return result(error);
    }
    case "addListing":
    case "addReferral": {
      const { error } = await insertOnce(supabase, ADD_TABLE[mutation.type], { ...mutation.payload, user_id: userId }, userId);
      return result(error);
    }
    case "captureWrite": {
      // The same writer the confirm card used (core record-writers), with
      // the row id the card gave it: if the database saved it before the
      // reply was lost, this counts as saved instead of saving it twice. A
      // new client queued here carries its id, so the writes queued after it
      // (FIFO) land on it.
      const call = mutation.payload as CaptureWriteCall;
      const out = await applyCaptureWrite(supabase, userId, call, localISODate());
      if (out.ok) return { ok: true };
      const dup = (out as { duplicateOf?: { id: string; name: string; archived?: boolean } }).duplicateOf;
      if (call.tool === "createClient" && dup && call.id) return { ok: true, remap: { from: call.id, to: dup } };
      return { ok: false, offline: out.offline };
    }
    case "advanceStage": {
      // Only from the stage it was moved from: if it has been moved, closed
      // or lost since (here or on the web), that stands and this is let go.
      const { dealId, newStage, fromStage } = mutation.payload;
      const move = supabase
        .from("pipeline_deals")
        .update({ stage: newStage })
        .eq("id", dealId)
        .eq("user_id", userId);
      const { error } = await (fromStage ? move.eq("stage", fromStage) : move);
      return result(error);
    }
    default:
      return { ok: false };
  }
}

/** One replay, with an end: a request left hanging on a weak signal counts as no connection. */
async function send(mutation: QueuedMutation, userId: string): Promise<ExecResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<ExecResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, offline: true }), SEND_TIMEOUT_MS);
  });
  try {
    return await Promise.race([executeMutation(mutation, userId), late]);
  } catch (err) {
    return { ok: false, offline: isOfflineError({ message: err instanceof Error ? err.message : String(err) }) };
  } finally {
    clearTimeout(timer);
  }
}

/** Saves that add a row need an id to be sent safely twice; ones queued before 2026-12-19 have none. */
const ADDS = new Set<string>(Object.keys(ADD_TABLE));
const withRowId = (m: QueuedMutation): QueuedMutation =>
  ADDS.has(m.type) && !m.payload?.id ? { ...m, payload: { ...m.payload, id: newRecordId() } } : m;

/** A save waiting for client `from`, moved to client `to`. */
function moveToClient(m: QueuedMutation, from: string, to: { id: string; name: string }): QueuedMutation {
  if (m.type !== "addClient" && ADDS.has(m.type)) {
    const p = m.payload ?? {};
    const moved = {
      ...(p.client_id === from ? { client_id: to.id, ...("client_name" in p ? { client_name: to.name } : {}) } : {}),
      ...(p.referrer_client_id === from ? { referrer_client_id: to.id, referrer_name: to.name } : {}),
    };
    return Object.keys(moved).length > 0 ? { ...m, payload: { ...p, ...moved } } : m;
  }
  const call = m.payload as CaptureWriteCall | undefined;
  if (m.type !== "captureWrite" || !call || (call.tool !== "logContactActivity" && call.tool !== "createContactTask")) return m;
  if (call.args.clientId !== from) return m;
  return { ...m, payload: { ...call, args: { ...call.args, clientId: to.id, clientName: to.name } } };
}

/** What a save was, for the list of ones that didn't go through. */
export function describeSave(m: QueuedMutation): string {
  const p = (m.payload ?? {}) as Record<string, any>;
  const detail =
    m.type === "addActivity" ? p.description || p.type
    : m.type === "addClient" ? p.name
    : m.type === "addTransaction" ? p.address || p.client_name
    : m.type === "addReceipt" ? p.vendor
    : m.type === "addTask" ? p.title
    : m.type === "addBuyer" ? p.client_name
    : m.type === "addListing" ? p.property_address
    : m.type === "addReferral" ? p.referred_person_name
    : m.type === "captureWrite" ? p.args?.description || p.args?.title || p.args?.name || p.args?.vendor || p.args?.address
    : p.newStage;
  const kind = tCommon(`saves.kind.${m.type}`);
  return detail ? `${kind}: ${String(detail).slice(0, 80)}` : kind;
}

// ── Store ────────────────────────────────────────────────────────────────────

const initialQueue = loadQueue();
const initialFailed = loadFailed();

export const useOfflineQueueStore = create<OfflineQueueStore>((set, get) => ({
  queue: initialQueue,
  failed: initialFailed,
  isOnline: true,
  pendingCount: initialQueue.length,
  failedCount: initialFailed.length,
  _processing: false,

  hydrate: () => {
    const mergeById = (saved: QueuedMutation[], current: QueuedMutation[]) => {
      const ids = new Set(saved.map((m) => m.id));
      return [...saved, ...current.filter((m) => !ids.has(m.id))];
    };
    const savedQueue = loadQueue();
    const savedFailed = loadFailed();
    const queue = mergeById(savedQueue, get().queue).map(withRowId);
    const failed = mergeById(savedFailed, get().failed);
    set({ queue, failed, pendingCount: queue.length, failedCount: failed.length });
    if (queue.length > 0) saveQueue(queue);
    if (failed.length !== savedFailed.length) saveFailed(failed);
  },

  enqueue: (type, payload, userId) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const mutation: QueuedMutation = withRowId({
      id,
      type,
      payload,
      userId: userId ?? null,
      createdAt: Date.now(),
      retryCount: 0,
    });
    const newQueue = [...get().queue, mutation];
    set({ queue: newQueue, pendingCount: newQueue.length });
    saveQueue(newQueue);
  },

  dequeue: (id) => {
    const newQueue = get().queue.filter((m) => m.id !== id);
    set({ queue: newQueue, pendingCount: newQueue.length });
    saveQueue(newQueue);
  },

  setOnline: (online) => {
    set({ isOnline: online });
  },

  isClientWaiting: (clientId) =>
    get().queue.some((m) =>
      m.type === "addClient"
        ? m.payload?.id === clientId
        : m.type === "captureWrite" && m.payload?.tool === "createClient" && m.payload?.id === clientId),

  isRowWaiting: (rowId) =>
    [...get().queue, ...get().failed].some((m) => ADDS.has(m.type) && m.payload?.id === rowId),

  dropStageMoves: (dealId) => {
    const queue = get().queue.filter((m) => !(m.type === "advanceStage" && m.payload?.dealId === dealId));
    if (queue.length === get().queue.length) return;
    set({ queue, pendingCount: queue.length });
    saveQueue(queue);
  },

  processQueue: async () => {
    if (get()._processing || get().queue.length === 0) return 0;
    set({ _processing: true });
    const toast = useToastStore.getState();
    /** Said when the sync ends (a toast shown mid-way would be replaced by "synced"). */
    const notices: string[] = [];
    let saved = 0;
    let refused = 0;

    try {
      const { userId, offline } = await whoIsWriting();
      // No connection, or nobody signed in: everything waits as it is.
      if (!userId || offline) return 0;

      for (const queued of [...get().queue]) {
        // Read it again: an earlier replay may have moved it to another client.
        const mutation = get().queue.find((m) => m.id === queued.id);
        if (!mutation) continue;
        if (mutation.userId && mutation.userId !== userId) continue;
        const sent = await send(mutation, userId);

        if (sent.ok) {
          saved += 1;
          get().dequeue(mutation.id);
          if (sent.remap) {
            const { from, to } = sent.remap;
            const moved = get().queue.map((m) => moveToClient(m, from, to));
            set({ queue: moved, pendingCount: moved.length });
            saveQueue(moved);
            notices.push(
              mutation.type === "addClient"
                ? tCommon(to.archived ? "saves.clientInHangar" : "saves.clientOnFile", { name: to.name })
                : to.archived
                  ? `${to.name} is in the Hangar (archived), so your voice note went on them instead of a new client. Restore them on the web if they're active again.`
                  : `${to.name} was already a client, so your voice note went on them instead of a new client.`,
            );
          }
          continue;
        }
        // The connection went: stop here, in order, with nothing counted.
        if (sent.offline) break;

        const tried = { ...mutation, retryCount: mutation.retryCount + 1 };
        if (tried.retryCount >= MAX_RETRIES) {
          refused += 1;
          get().dequeue(mutation.id);
          const failed = [...get().failed, tried];
          set({ failed, failedCount: failed.length });
          saveFailed(failed);
        } else {
          const queue = get().queue.map((m) => (m.id === mutation.id ? tried : m));
          set({ queue, pendingCount: queue.length });
          saveQueue(queue);
        }
      }
    } finally {
      set({ _processing: false });
    }

    if (refused > 0) {
      toast.show(tCommon("saves.refused", { count: refused }), "error");
    } else if (notices.length > 0) {
      toast.show(notices.join(" "), "info");
    } else if (saved > 0 && get().queue.length === 0) {
      toast.show(tCommon("saves.synced"), "success");
    }
    return saved;
  },

  retryAllFailed: async () => {
    const queue = [...get().queue, ...get().failed.map((m) => ({ ...withRowId(m), retryCount: 0 }))];
    set({ failed: [], failedCount: 0, queue, pendingCount: queue.length });
    saveFailed([]);
    saveQueue(queue);
    return get().processQueue();
  },

  dismissAllFailed: () => {
    set({ failed: [], failedCount: 0 });
    saveFailed([]);
  },
}));

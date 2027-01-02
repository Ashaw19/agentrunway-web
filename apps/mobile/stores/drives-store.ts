/**
 * Drives the phone noticed, for Today and the Mileage screen: whether tracking
 * is on, what it still needs, and the drives waiting for an answer. The
 * recorder is modules/drive-tracker; lib/drive-sync.ts does the sending.
 *
 * An answer is held for a few seconds so Undo can take it back: a personal
 * drive's places are gone for good once it is saved. If the app closes in
 * those seconds the drive simply waits again.
 */
import { create } from "zustand";
import { answerDrive, type DetectedDrive } from "@agent-runway/core/lib/drive-writers";
import tracker, { type DriveAnswerKind, type DriveStatus, type PhoneDrive } from "../modules/drive-tracker";
import { driveRows, lastPurposes, syncPhoneDrives, whatFor, type DriveRow } from "../lib/drive-sync";
import { notificationsAllowed } from "../lib/notifications";
import { signedInUserId } from "../lib/signed-in-user";
import { supabase } from "../lib/supabase";
import { useMileageStore } from "./mileage-store";

/** A little longer than the toast that carries Undo. */
export const UNDO_MS = 6_500;

interface Held {
  ids: string[];
  kind: DriveAnswerKind;
  text: string | null;
}

interface DrivesStore {
  /** Null until read, and always null off the iPhone. */
  status: DriveStatus | null;
  notifications: boolean;
  /** Everything to show, newest first; an answer inside its Undo is left out. */
  rows: DriveRow[];
  server: DetectedDrive[];
  /** What the last trip to a place was for, by place. */
  lastFor: Record<string, string>;
  held: Held | null;
  /** An answer is on the phone but not sent yet. */
  unsent: boolean;
  refresh: () => Promise<void>;
  setEnabled: (on: boolean) => Promise<void>;
  /** Hold an answer; `commit` saves it when the Undo has passed. */
  answer: (ids: string[], kind: DriveAnswerKind, text: string | null) => void;
  undo: () => void;
  commit: () => Promise<void>;
  notShowing: (id: string) => Promise<void>;
}

let timer: ReturnType<typeof setTimeout> | undefined;

export const useDrivesStore = create<DrivesStore>((set, get) => ({
  status: null,
  notifications: true,
  rows: [],
  server: [],
  lastFor: {},
  held: null,
  unsent: false,

  refresh: async () => {
    if (!tracker) return;
    const [status, phone, notifications] = await Promise.all([
      tracker.getStatus(),
      tracker.getDrives(),
      notificationsAllowed().catch(() => true),
    ]);
    set((s) => ({
      status,
      notifications,
      rows: driveRows(phone, s.server).filter((r) => !s.held?.ids.includes(r.id)),
      unsent: phone.some((d: PhoneDrive) => d.answer !== null),
    }));
  },

  setEnabled: async (on) => {
    await tracker?.setEnabled(on);
    await get().refresh();
    if (on) void syncDrives();
  },

  answer: (ids, kind, text) => {
    void get().commit();
    set((s) => ({ held: { ids, kind, text }, rows: s.rows.filter((r) => !ids.includes(r.id)) }));
    timer = setTimeout(() => void get().commit(), UNDO_MS);
  },

  undo: () => {
    clearTimeout(timer);
    set({ held: null });
    void get().refresh();
  },

  commit: async () => {
    const { held } = get();
    if (!held) return;
    clearTimeout(timer);
    set({ held: null });
    for (const id of held.ids) {
      if (await tracker?.answer(id, held.kind, held.text)) continue;
      // A drive only the server has (the app was installed again since).
      const userId = await signedInUserId();
      const out = userId
        ? await answerDrive(supabase, userId, { driveId: id, answer: held.kind, ...whatFor(held.text) })
        : null;
      if (out?.ok || out?.missing) set((s) => ({ server: s.server.filter((d) => d.id !== id) }));
    }
    await syncDrives();
    if (held.kind === "business") void useMileageStore.getState().fetch();
  },

  notShowing: async (id) => {
    await tracker?.notShowing(id);
    await get().refresh();
    await syncDrives();
  },
}));

let running: Promise<void> | null = null;
let again = false;

/** One at a time; a call during a run makes it go round once more. Never throws. */
export function syncDrives(): Promise<void> {
  if (!tracker) return Promise.resolve();
  if (running) {
    again = true;
    return running;
  }
  const phone = tracker;
  running = (async () => {
    do {
      again = false;
      try {
        const userId = await signedInUserId();
        if (userId) {
          const out = await syncPhoneDrives(supabase, userId, phone);
          if (out.serverWaiting) useDrivesStore.setState({ server: out.serverWaiting });
          if (out.logged) void useMileageStore.getState().fetch();
        }
        await useDrivesStore.getState().refresh();
        if (userId) {
          const lastFor = await lastPurposes(supabase, userId, useDrivesStore.getState().rows.map((r) => r.toPlace));
          useDrivesStore.setState({ lastFor });
        }
      } catch (err) {
        console.warn("[drives] sync:", err instanceof Error ? err.message : String(err));
      }
    } while (again);
    running = null;
  })();
  return running;
}

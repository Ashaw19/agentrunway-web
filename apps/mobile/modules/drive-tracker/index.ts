/**
 * The iPhone's drive recorder (ios/DriveRecorder.swift). It works with the app
 * closed, so it keeps its own files; stores/drives-store.ts sends what it found
 * to the server and tells it about booked showings. Null off the iPhone.
 */
import { requireOptionalNativeModule, type NativeModule } from "expo";

export type DriveAnswerKind = "business" | "personal" | "not_my_car";

/** A drive on the phone. Times are milliseconds. */
export interface PhoneDrive {
  id: string;
  startedAt: number;
  endedAt: number;
  km: number;
  fromPlace: string | null;
  toPlace: string | null;
  /** The addresses were looked up (or given up on after two days). */
  placesDone: boolean;
  /** The emailed showing it ended at. */
  bookingId: string | null;
  bookingAddress: string | null;
  answer: DriveAnswerKind | null;
  answerText: string | null;
  /** What the server has for it. */
  synced: "none" | "waiting" | "business";
}

export interface DriveStatus {
  enabled: boolean;
  access: "always" | "whenInUse" | "notAsked" | "denied" | "unknown";
  precise: boolean;
  backgroundRefresh: boolean;
  driving: boolean;
}

declare class DriveTracker extends NativeModule<{ onChange: () => void }> {
  getStatus(): Promise<DriveStatus>;
  setEnabled(on: boolean): Promise<void>;
  askPermission(): Promise<void>;
  setWords(words: Record<string, string>): Promise<void>;
  getDrives(): Promise<PhoneDrive[]>;
  setBookings(list: Array<{ id: string; address: string; startsAt: string; endsAt: string }>): Promise<void>;
  /** False when it isn't on the phone, or business came with no words. */
  answer(id: string, kind: DriveAnswerKind, text: string | null): Promise<boolean>;
  notShowing(id: string): Promise<void>;
  setSynced(id: string, state: "waiting" | "business"): Promise<void>;
  remove(id: string): Promise<void>;
  clear(): Promise<void>;
}

export default requireOptionalNativeModule<DriveTracker>("DriveTracker");

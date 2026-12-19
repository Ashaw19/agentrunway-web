/**
 * Lists read from the database, with the saves still waiting on this phone
 * put back in. Without this a refresh drops a deal or client that hasn't
 * been sent yet, and adding it again saves it twice.
 */

/** The parts of a queued save these read (stores/offline-queue QueuedMutation). */
export interface WaitingSave {
  type: string;
  payload: any;
  userId?: string | null;
  createdAt: number;
}

type Row = { id: string };

const mine = (m: WaitingSave, userId: string) => !m.userId || m.userId === userId;

/** The rows read, with each waiting one of this kind that isn't among them first, newest first. */
export function withWaitingRows<T extends Row>(
  rows: T[],
  queue: WaitingSave[],
  userId: string,
  type: "addClient" | "addTransaction" | "addActivity" | "addReceipt" | "addTask" | "addBuyer" | "addListing" | "addReferral",
  keep: (payload: any) => boolean = () => true,
): T[] {
  const read = new Set(rows.map((r) => r.id));
  const waiting = queue
    .filter((m) => m.type === type && mine(m, userId) && m.payload?.id && !read.has(m.payload.id) && keep(m.payload))
    .map((m) => {
      const { ocr_raw: _raw, ...row } = m.payload;
      return { created_at: new Date(m.createdAt).toISOString(), ...row } as T;
    })
    .reverse();
  return waiting.length > 0 ? [...waiting, ...rows] : rows;
}

/** Clients, with waiting ones added and a waiting call or text counted as their last contact. */
export function withWaitingClients<T extends Row & { last_contact_at: string | null }>(rows: T[], queue: WaitingSave[], userId: string): T[] {
  const last = new Map<string, string>();
  for (const m of queue) {
    if (m.type !== "addActivity" || !mine(m, userId) || m.payload?.type === "note") continue;
    const { client_id: id, activity_date: at } = m.payload ?? {};
    if (id && at && !(Date.parse(last.get(id) ?? "") >= Date.parse(at))) last.set(id, at);
  }
  return withWaitingRows(rows, queue, userId, "addClient").map((c) => {
    const at = last.get(c.id);
    return at && !(Date.parse(c.last_contact_at ?? "") >= Date.parse(at)) ? { ...c, last_contact_at: at } : c;
  });
}

/** Potential deals, each at the stage it was moved to on this phone, unless it has moved on since. */
export function withWaitingStages<T extends Row & { stage: string }>(rows: T[], queue: WaitingSave[], userId: string): T[] {
  const moves = queue.filter((m) => m.type === "advanceStage" && mine(m, userId));
  if (moves.length === 0) return rows;
  return rows.map((d) => {
    let stage: string = d.stage;
    for (const { payload: p } of moves) {
      if (p.dealId === d.id && (!p.fromStage || p.fromStage === stage)) stage = p.newStage;
    }
    return stage === d.stage ? d : { ...d, stage };
  });
}

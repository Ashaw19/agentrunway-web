/**
 * The morning list's lines: what the email assistant did with one email, in
 * plain words, built from its own ledger writes part by part (the table, the
 * action and the row images), never from the email. Pure.
 *
 *   client     Added client "Pat Example"
 *   timeline   Logged the email on the timeline
 *   memory     Noted "Prefers calls after 5" / Follow-up: Call back, due Fri 11 Dec
 *   deal       Closing date changed to Tue 22 Dec
 *   people     Linked Lee Lawyer (Lawyer) / Added Ida Inspector (Inspector) to your contacts
 *   documents  Filed 2 documents / Opened a file for the deal
 *   flags      Flagged: "Not sure this is Pat Example"
 *   expense    Expense added: Northwind Paper $1,234.50
 *   receipt    Receipt from Contoso Coffee $4.50 saved (only when no expense stands; neutral, so an answer never makes it stale)
 *              Receipt from Intuit $25.30 filed: already counted in your recurring expenses (a filed receipt)
 *
 * A note's or follow-up's text is what the assistant wrote for the client
 * record (a short detail, not the email), trimmed to 80 characters. Only
 * writes that landed and are not undone count. Days print in Atlantic time.
 *
 * Each line also says where it opens (MorningLink): the client for client,
 * timeline and memory lines; the pipeline or closed deals for a closing date
 * or filed documents; the people you work with for people lines; expenses
 * for receipts; nowhere for a flag (it is a question on the list).
 */
import type { AIAction } from "@agent-runway/core/lib/ai-activity";
import type { AiRunWrite } from "@agent-runway/core/types/database";
import type { MorningLine, MorningLink } from "@agent-runway/core/lib/morning-list-types";
import { workContactRoleLabel } from "@agent-runway/core/lib/work-contacts";
import { money, shortDay } from "./plain-format";

export { money, shortDay };

type Image = Record<string, unknown>;

const QUOTE_MAX = 80;

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.replace(/\s+/g, " ").trim();
  return t || null;
}

/** At most 80 characters, cut with an ellipsis. */
function trimmed(value: string): string {
  return value.length <= QUOTE_MAX ? value : `${value.slice(0, QUOTE_MAX - 1).trimEnd()}…`;
}

function amountOf(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "Northwind Paper $45.20", or the vendor alone with no readable total. */
function vendorAmount(vendor: unknown, total: unknown): string {
  const name = text(vendor) ?? "a vendor";
  const amount = amountOf(total);
  return amount === null ? name : `${name} ${money(amount)}`;
}

function standing(action: AIAction): AiRunWrite[] {
  return action.writes.filter((w) => w.outcome === "ok" && w.undone_at === null);
}

function partOf(toolCallId: string): string {
  return toolCallId.slice(toolCallId.lastIndexOf(":") + 1);
}

function afterOf(w: AiRunWrite): Image {
  return (w.after_image ?? {}) as Image;
}

function clientOf(w: AiRunWrite, fallback: string | null): MorningLink | null {
  const id = w.table_name === "clients" ? w.row_id : afterOf(w).client_id;
  const client = typeof id === "string" && id ? id : fallback;
  return client ? { kind: "client", id: client } : null;
}

const line = (text: string, link: MorningLink | null): MorningLine => ({ text, link });

function clientLines(writes: AiRunWrite[], fallback: string | null): MorningLine[] {
  return writes
    .filter((w) => w.table_name === "clients" && w.action === "insert")
    .map((w) => {
      const name = text(afterOf(w).name);
      return line(name ? `Added client "${name}"` : "Added a client", clientOf(w, fallback));
    });
}

function timelineLines(writes: AiRunWrite[], fallback: string | null): MorningLine[] {
  const w = writes.find((x) => x.table_name === "contact_activities" && x.action === "insert");
  return w ? [line("Logged the email on the timeline", clientOf(w, fallback))] : [];
}

function memoryLines(writes: AiRunWrite[], fallback: string | null): MorningLine[] {
  const out: MorningLine[] = [];
  for (const w of writes) {
    if (w.action !== "insert") continue;
    const img = afterOf(w);
    if (w.table_name === "client_notes") {
      const note = text(img.content);
      out.push(line(note ? `Noted "${trimmed(note)}"` : "Added a note", clientOf(w, fallback)));
    } else if (w.table_name === "contact_tasks") {
      const title = text(img.title);
      const due = shortDay(typeof img.due_date === "string" ? img.due_date : null);
      const what = title ? `Follow-up: ${trimmed(title)}` : "Added a follow-up";
      out.push(line(due ? `${what}, due ${due}` : what, clientOf(w, fallback)));
    }
  }
  return out;
}

const PIPELINE: MorningLink = { kind: "pipeline" };
const DEALS: MorningLink = { kind: "deals" };
const PEOPLE: MorningLink = { kind: "people" };
const EXPENSES: MorningLink = { kind: "expenses" };

function dealLines(writes: AiRunWrite[]): MorningLine[] {
  const out: MorningLine[] = [];
  for (const w of writes) {
    if (w.action !== "update") continue;
    const column = w.table_name === "pipeline_deals" ? "expected_close_date" : w.table_name === "transactions" ? "date" : null;
    if (!column) continue;
    const day = shortDay(String(afterOf(w)[column] ?? "").slice(0, 10));
    out.push(line(day ? `Closing date changed to ${day}` : "Changed the closing date", w.table_name === "pipeline_deals" ? PIPELINE : DEALS));
  }
  return out;
}

function peopleLines(writes: AiRunWrite[], contactNames: ReadonlyMap<string, string>): MorningLine[] {
  const names = new Map(contactNames);
  for (const w of writes) {
    const name = w.table_name === "work_contacts" ? text(afterOf(w).name) : null;
    if (name && w.row_id) names.set(w.row_id, name);
  }
  const linked = new Set<string>();
  const out: MorningLine[] = [];
  for (const w of writes) {
    if (w.table_name !== "deal_parties" || w.action !== "insert") continue;
    const img = afterOf(w);
    const id = typeof img.work_contact_id === "string" ? img.work_contact_id : "";
    linked.add(id);
    out.push(line(`Linked ${names.get(id) ?? "someone"} (${workContactRoleLabel(String(img.role ?? ""))})`, PEOPLE));
  }
  for (const w of writes) {
    if (w.table_name !== "work_contacts" || !w.row_id || linked.has(w.row_id)) continue;
    const img = afterOf(w);
    const name = text(img.name) ?? "someone";
    out.push(
      line(
        w.action === "insert" ? `Added ${name} (${workContactRoleLabel(String(img.role ?? ""))}) to your contacts` : `Updated ${name}'s contact details`,
        PEOPLE,
      ),
    );
  }
  return out;
}

/** The deals list a deal file belongs to, from its image, or null. */
function dealListOf(writes: AiRunWrite[]): MorningLink | null {
  const file = writes.find((w) => w.table_name === "deal_files");
  const img = file ? afterOf(file) : {};
  if (typeof img.transaction_id === "string" && img.transaction_id) return DEALS;
  if (typeof img.pipeline_deal_id === "string" && img.pipeline_deal_id) return PIPELINE;
  return null;
}

function documentLines(writes: AiRunWrite[]): MorningLine[] {
  const filed = writes.filter((w) => w.table_name === "deal_documents" && w.action === "insert").length;
  if (filed > 0) return [line(`Filed ${filed} ${filed === 1 ? "document" : "documents"}`, dealListOf(writes))];
  return writes.some((w) => w.table_name === "deal_files" && w.action === "insert") ? [line("Opened a file for the deal", dealListOf(writes))] : [];
}

function flagLines(writes: AiRunWrite[]): MorningLine[] {
  return writes
    .filter((w) => w.table_name === "assistant_flags" && w.action === "insert")
    .map((w) => {
      const title = text(afterOf(w).title);
      return line(title ? `Flagged: "${trimmed(title)}"` : "Flagged something for you", null);
    });
}

function expenseLines(writes: AiRunWrite[]): MorningLine[] {
  return writes
    .filter((w) => w.table_name === "receipt_expenses" && w.action === "insert")
    .map((w) => line(`Expense added: ${vendorAmount(afterOf(w).vendor, afterOf(w).total_amount)}`, EXPENSES));
}

/** Why a filed receipt is not an expense, in plain words. */
const FILED_BECAUSE: Record<string, string> = {
  recurring: "already counted in your recurring expenses",
  already_in_ar: "already in Agent Runway",
  not_added: "no expense added",
};

function receiptLines(writes: AiRunWrite[]): MorningLine[] {
  const filed = writes
    .filter((w) => w.table_name === "filed_receipts" && w.action === "insert")
    .map((w) => {
      const img = afterOf(w);
      const why = FILED_BECAUSE[String(img.counted_in ?? "")] ?? FILED_BECAUSE.not_added;
      return line(`Receipt from ${vendorAmount(img.vendor, img.total)} filed: ${why}`, EXPENSES);
    });
  if (filed.length > 0) return filed;
  return writes
    .filter((w) => w.table_name === "mail_receipts" && w.action === "insert")
    .map((w) => line(`Receipt from ${vendorAmount(afterOf(w).vendor, afterOf(w).total)} saved`, EXPENSES));
}

/**
 * One email's lines with where each opens, in the order of its actions
 * (oldest first). `contactNames` gives the names of work contacts a link
 * names only by id; `clientId` is the email's client, for a client line whose
 * write does not carry one.
 */
export function emailLineItems(
  actions: readonly AIAction[],
  contactNames: ReadonlyMap<string, string>,
  clientId: string | null = null,
): MorningLine[] {
  const expenseStands = actions.some((a) => partOf(a.toolCallId) === "expense" && expenseLines(standing(a)).length > 0);
  const out: MorningLine[] = [];
  for (const a of actions) {
    const writes = standing(a);
    switch (partOf(a.toolCallId)) {
      case "client":
        out.push(...clientLines(writes, clientId));
        break;
      case "timeline":
        out.push(...timelineLines(writes, clientId));
        break;
      case "memory":
        out.push(...memoryLines(writes, clientId));
        break;
      case "deal":
        out.push(...dealLines(writes));
        break;
      case "people":
        out.push(...peopleLines(writes, contactNames));
        break;
      case "documents":
        out.push(...documentLines(writes));
        break;
      case "flags":
        out.push(...flagLines(writes));
        break;
      case "expense":
        out.push(...expenseLines(writes));
        break;
      case "receipt":
        if (!expenseStands) out.push(...receiptLines(writes));
        break;
      default:
        break;
    }
  }
  return out;
}

/** One email's lines as text only. */
export function emailLines(actions: readonly AIAction[], contactNames: ReadonlyMap<string, string>): string[] {
  return emailLineItems(actions, contactNames).map((l) => l.text);
}

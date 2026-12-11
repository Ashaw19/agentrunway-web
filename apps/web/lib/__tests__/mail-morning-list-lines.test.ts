/** The morning list's plain-words lines, one kind of part at a time. Made-up data only. */
import { describe, expect, it } from "vitest";
import { groupWritesIntoActions, type AIAction } from "@agent-runway/core/lib/ai-activity";
import type { AiRunWrite } from "@agent-runway/core/types/database";
import { emailLineItems, emailLines, money, shortDay } from "../mail/morning-list-lines";

type Row = Record<string, unknown>;

let n = 0;
function w(tool_call_id: string, table_name: string, over: Partial<AiRunWrite> = {}): AiRunWrite {
  n += 1;
  return {
    id: `w-${n}`,
    user_id: "user-1",
    ai_run_id: null,
    request_id: null,
    tool_call_id,
    tool_name: "emailAssistant",
    source: "other",
    seq: n,
    table_name,
    row_id: `row-${n}`,
    action: "insert",
    before_image: null,
    after_image: { id: `row-${n}` },
    outcome: "ok",
    error_class: null,
    irreversible_reason: null,
    undone_at: null,
    created_at: "2026-12-11T10:00:00.000Z",
    ...over,
  };
}

const after = (img: Row) => ({ after_image: img });
const actions = (...writes: AiRunWrite[]): AIAction[] => groupWritesIntoActions(writes);
const none = new Map<string, string>();

describe("shortDay and money", () => {
  it("prints a day as Fri 11 Dec, in Atlantic time", () => {
    expect(shortDay("2026-12-11")).toBe("Fri 11 Dec");
    // 01:30 UTC on the 12th is still the 11th in Atlantic time.
    expect(shortDay("2026-12-12T01:30:00.000Z")).toBe("Fri 11 Dec");
    expect(shortDay("not a day")).toBeNull();
    expect(shortDay(null)).toBeNull();
  });

  it("prints money as $1,234.50", () => {
    expect(money(1234.5)).toBe("$1,234.50");
    expect(money(45.2)).toBe("$45.20");
    expect(money(7)).toBe("$7.00");
  });
});

describe("emailLines", () => {
  it("client: says which client was added", () => {
    expect(emailLines(actions(w("g:client", "clients", after({ id: "c1", name: "Pat Example" }))), none)).toEqual([
      'Added client "Pat Example"',
    ]);
    // A client part holding only a later update adds no line of its own.
    expect(emailLines(actions(w("g:client", "clients", { action: "update", before_image: { id: "c1" }, ...after({ id: "c1", name: "Pat" }) })), none)).toEqual([]);
  });

  it("timeline: one line for the logged email, not for the client's last contact moving", () => {
    const lines = emailLines(
      actions(
        w("g:timeline", "contact_activities", after({ id: "a1", client_id: "c1", description: "Sent the offer" })),
        w("g:timeline", "clients", { action: "update", before_image: { id: "c1" }, ...after({ id: "c1" }) }),
      ),
      none,
    );
    expect(lines).toEqual(["Logged the email on the timeline"]);
  });

  it("memory: quotes the note the assistant wrote, trimmed to 80 characters, and gives each follow-up with its due day", () => {
    const long = `Wants a bigger yard ${"and a quiet street ".repeat(6)}`.trim();
    const lines = emailLines(
      actions(
        w("g:memory", "client_notes", after({ id: "n1", client_id: "c1", content: "Prefers calls after 5" })),
        w("g:memory", "client_notes", after({ id: "n2", client_id: "c1", content: long })),
        w("g:memory", "contact_tasks", after({ id: "t1", client_id: "c1", title: "Send the counter offer", due_date: "2026-12-14" })),
        w("g:memory", "contact_tasks", after({ id: "t2", client_id: "c1", title: "Call back", due_date: null })),
      ),
      none,
    );
    expect(lines[0]).toBe('Noted "Prefers calls after 5"');
    expect(lines[1]!.startsWith('Noted "Wants a bigger yard')).toBe(true);
    expect(lines[1]!.length).toBeLessThanOrEqual('Noted ""'.length + 80);
    expect(lines[1]!.endsWith('…"')).toBe(true);
    expect(lines.slice(2)).toEqual(["Follow-up: Send the counter offer, due Mon 14 Dec", "Follow-up: Call back"]);
  });

  it("deal: gives the new closing date, for a pipeline deal or a closed one", () => {
    expect(
      emailLines(
        actions(w("g:deal", "pipeline_deals", { action: "update", before_image: { id: "d1", expected_close_date: "2026-12-20" }, ...after({ id: "d1", expected_close_date: "2026-12-22" }) })),
        none,
      ),
    ).toEqual(["Closing date changed to Tue 22 Dec"]);
    expect(
      emailLines(
        actions(w("g:deal", "transactions", { action: "update", before_image: { id: "t1", date: "2026-12-20" }, ...after({ id: "t1", date: "2026-12-23" }) })),
        none,
      ),
    ).toEqual(["Closing date changed to Wed 23 Dec"]);
  });

  it("people: names who was linked and as what, from the write or the contact names", () => {
    const lines = emailLines(
      actions(
        w("g:people", "work_contacts", { row_id: "wc1", ...after({ id: "wc1", name: "Lee Lawyer", role: "lawyer" }) }),
        w("g:people", "deal_parties", after({ id: "p1", work_contact_id: "wc1", role: "lawyer" })),
      ),
      none,
    );
    expect(lines).toEqual(["Linked Lee Lawyer (Lawyer)"]);
    expect(emailLines(actions(w("g2:people", "deal_parties", after({ id: "p2", work_contact_id: "wc2", role: "lender" }))), new Map([["wc2", "Lou Lender"]]))).toEqual([
      "Linked Lou Lender (Lender)",
    ]);
    // A contact saved but not linked (already on the file), and a name nowhere on record.
    expect(emailLines(actions(w("g3:people", "work_contacts", { row_id: "wc3", ...after({ id: "wc3", name: "Ida Inspector", role: "inspector" }) })), none)).toEqual([
      "Added Ida Inspector (Inspector) to your contacts",
    ]);
    expect(emailLines(actions(w("g4:people", "deal_parties", after({ id: "p4", work_contact_id: "wc4", role: "co_op_agent" }))), none)).toEqual([
      "Linked someone (Other agent)",
    ]);
  });

  it("documents: counts the documents filed; a deal file alone is opened", () => {
    expect(
      emailLines(
        actions(
          w("g:documents", "deal_files", after({ id: "df1" })),
          w("g:documents", "deal_documents", after({ id: "dd1" })),
          w("g:documents", "deal_documents", after({ id: "dd2" })),
        ),
        none,
      ),
    ).toEqual(["Filed 2 documents"]);
    expect(emailLines(actions(w("g2:documents", "deal_documents", after({ id: "dd3" }))), none)).toEqual(["Filed 1 document"]);
    expect(emailLines(actions(w("g3:documents", "deal_files", after({ id: "df3" }))), none)).toEqual(["Opened a file for the deal"]);
  });

  it("flags: one line per note raised, by its title", () => {
    expect(emailLines(actions(w("g:flags", "assistant_flags", after({ id: "f1", title: "Not sure this is Pat Example", details: { quote: "Hi it's Pat" } }))), none)).toEqual([
      'Flagged: "Not sure this is Pat Example"',
    ]);
  });

  it("expense and receipt: the expense with vendor and amount; the receipt only when no expense stands", () => {
    const both = emailLines(
      actions(
        w("m:abc:receipt", "mail_receipts", after({ id: "r1", vendor: "Northwind Paper", total: 1234.5, decision: "business" })),
        w("m:abc:expense", "receipt_expenses", after({ id: "e1", vendor: "Northwind Paper", total_amount: 1234.5 })),
      ),
      none,
    );
    expect(both).toEqual(["Expense added: Northwind Paper $1,234.50"]);
    expect(emailLines(actions(w("g:receipt", "mail_receipts", after({ id: "r2", vendor: "Contoso Coffee", total: "4.5", decision: "ask" }))), none)).toEqual([
      "Receipt from Contoso Coffee $4.50 saved",
    ]);
    expect(emailLines(actions(w("g:receipt", "mail_receipts", after({ id: "r3", vendor: "Contoso Coffee", total: 4.5, decision: "personal" }))), none)).toEqual([
      "Receipt from Contoso Coffee $4.50 saved",
    ]);
    expect(emailLines(actions(w("g:receipt", "mail_receipts", after({ id: "r4", vendor: "Fabrikam", total: 0, decision: "ask" }))), none)).toEqual([
      "Receipt from Fabrikam saved",
    ]);
  });

  it("leaves out undone and failed writes, and never shows the email's own text", () => {
    const lines = emailLines(
      actions(
        w("g:memory", "client_notes", { ...after({ id: "n1", content: "Kept note" }) }),
        w("g:memory", "client_notes", { undone_at: "2026-12-11T11:00:00.000Z", ...after({ id: "n2", content: "Undone note" }) }),
        w("g:memory", "client_notes", { outcome: "error", ...after({ id: "n3", content: "Failed note" }) }),
        w("g:timeline", "contact_activities", after({ id: "a1", description: "Private body text" })),
      ),
      none,
    );
    expect(lines).toEqual(['Noted "Kept note"', "Logged the email on the timeline"]);
    expect(JSON.stringify(lines)).not.toContain("Private body text");
  });

  it("has no dashes in any line", () => {
    const lines = emailLines(
      actions(
        w("g:client", "clients", after({ id: "c1", name: "Pat Example" })),
        w("g:memory", "contact_tasks", after({ id: "t1", title: "Call", due_date: "2026-12-14" })),
        w("g:documents", "deal_documents", after({ id: "dd1" })),
      ),
      none,
    );
    for (const line of lines) expect(line).not.toMatch(/[–—]/);
  });
});

describe("emailLineItems: where each line opens", () => {
  it("a closing date opens the pipeline or the closed deals, by the table changed", () => {
    const pipe = emailLineItems(actions(w("g:deal", "pipeline_deals", { action: "update", after_image: { expected_close_date: "2026-12-22" } })), none);
    expect(pipe).toEqual([{ text: "Closing date changed to Tue 22 Dec", link: { kind: "pipeline" } }]);
    const tx = emailLineItems(actions(w("g:deal", "transactions", { action: "update", after_image: { date: "2026-12-22" } })), none);
    expect(tx[0]!.link).toEqual({ kind: "deals" });
  });

  it("filed documents open the deals list their deal file belongs to", () => {
    const onTx = emailLineItems(
      actions(w("g:documents", "deal_files", after({ id: "df", transaction_id: "tx-1", pipeline_deal_id: null })), w("g:documents", "deal_documents", after({ id: "d1" }))),
      none,
    );
    expect(onTx).toEqual([{ text: "Filed 1 document", link: { kind: "deals" } }]);
    const onPipe = emailLineItems(actions(w("g:documents", "deal_files", after({ id: "df", transaction_id: null, pipeline_deal_id: "pd-1" }))), none);
    expect(onPipe).toEqual([{ text: "Opened a file for the deal", link: { kind: "pipeline" } }]);
  });

  it("client lines open the client the write names, else the email's client; none without either", () => {
    const named = emailLineItems(actions(w("g:timeline", "contact_activities", after({ client_id: "client-1" }))), none, "client-2");
    expect(named[0]!.link).toEqual({ kind: "client", id: "client-1" });
    const fallback = emailLineItems(actions(w("g:memory", "contact_tasks", after({ title: "Call back" }))), none, "client-2");
    expect(fallback[0]!.link).toEqual({ kind: "client", id: "client-2" });
    const nowhere = emailLineItems(actions(w("g:memory", "client_notes", after({ content: "Likes tea" }))), none);
    expect(nowhere[0]!.link).toBeNull();
  });

  it("people open your people; receipts and expenses open expenses; a flag opens nothing", () => {
    expect(emailLineItems(actions(w("g:people", "work_contacts", after({ name: "Ida", role: "inspector" }))), none)[0]!.link).toEqual({ kind: "people" });
    expect(emailLineItems(actions(w("g:receipt", "mail_receipts", after({ vendor: "Contoso", total: 4.5 }))), none)[0]!.link).toEqual({ kind: "expenses" });
    expect(emailLineItems(actions(w("g:expense", "receipt_expenses", after({ vendor: "Contoso", total_amount: 4.5 }))), none)[0]!.link).toEqual({ kind: "expenses" });
    expect(emailLineItems(actions(w("g:flags", "assistant_flags", after({ title: "Check this" }))), none)[0]!.link).toBeNull();
  });
});

describe("filed receipts", () => {
  it("says a filed receipt was filed and why, in place of the saved line", () => {
    const lines = emailLineItems(
      actions(
        w("g:receipt", "mail_receipts", after({ vendor: "Intuit", total: 25.3 })),
        w("g:receipt", "filed_receipts", after({ vendor: "Intuit", total: 25.3, counted_in: "recurring" })),
      ),
      none,
    );
    expect(lines).toEqual([{ text: "Receipt from Intuit $25.30 filed: already counted in your recurring expenses", link: { kind: "expenses" } }]);
  });
});

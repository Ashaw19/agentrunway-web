"use client";

/**
 * "What I did since yesterday": what the email assistant did since Andrew last
 * pressed Done, with the questions it needs answered first. Thin: the wording,
 * ordering and enablement live in lib/assistant/morning-list-view.ts.
 */

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { RECEIPT_CATEGORY_GROUPS } from "@/lib/types/receipt";
import type {
  MorningEmailEntry, MorningList, MorningQuestion,
} from "@agent-runway/core/lib/morning-list-types";
import { runUndoSequence, undoSequence } from "@agent-runway/core/lib/morning-list-undo";
import {
  EMPTY_TEXT, TRUNCATED_TEXT, businessEnabled, isListEmpty, needsCategoryPicker,
  orderedQuestions, receiptAnswerBody, receiptToastText, sinceLabel, type ReceiptDecision,
} from "@/lib/assistant/morning-list-view";

async function postJson(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const UNDO_FAILED = "Couldn't undo that. Try again.";

async function errorText(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    return data.error ?? fallback;
  } catch {
    return fallback;
  }
}

function ReceiptQuestion({ q, onChanged }: { q: MorningQuestion; onChanged: () => void }) {
  const [always, setAlways] = useState(true);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = `always-${q.id}`;

  async function answer(decision: ReceiptDecision) {
    setBusy(true);
    try {
      const res = await postJson("/api/assistant/receipt-answer", receiptAnswerBody(q, decision, always, picked));
      if (!res.ok) {
        toast.error(await errorText(res, "Couldn't save that answer. Try again."));
        if (res.status === 404) onChanged();
        return;
      }
      const data = (await res.json()) as { expenseMade?: boolean };
      toast.success(receiptToastText(decision, Boolean(data.expenseMade)));
      onChanged();
    } catch {
      toast.error("Couldn't save that answer. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-lg border border-border p-3 space-y-2">
      <p className="text-sm font-medium">{q.title}</p>
      {q.detail && <p className="text-xs text-muted-foreground">{q.detail}</p>}
      {needsCategoryPicker(q) && (
        <Select value={picked ?? ""} onValueChange={setPicked}>
          <SelectTrigger className="h-8 text-sm" aria-label="Expense category">
            <SelectValue placeholder="Select a category" />
          </SelectTrigger>
          <SelectContent>
            {RECEIPT_CATEGORY_GROUPS.map((group) => (
              <SelectGroup key={group.group}>
                <SelectLabel className="text-[11px] font-bold uppercase tracking-wide text-muted-foreground">
                  {group.group}
                </SelectLabel>
                {group.items.map((item) => (
                  <SelectItem key={item.key} value={item.key} className="text-sm">
                    {item.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" disabled={busy || !businessEnabled(q, picked)} onClick={() => answer("business")}>
          Business
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => answer("personal")}>
          Personal
        </Button>
        <label htmlFor={inputId} className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            id={inputId}
            type="checkbox"
            checked={always}
            onChange={(e) => setAlways(e.target.checked)}
            className="h-4 w-4"
          />
          Always for this vendor
        </label>
      </div>
    </li>
  );
}

function FlagQuestion({ q, onChanged }: { q: MorningQuestion; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);

  async function dismiss() {
    setBusy(true);
    try {
      const res = await postJson("/api/assistant/flags/dismiss", { flagId: q.id });
      if (!res.ok && res.status !== 404) {
        toast.error(await errorText(res, "Couldn't dismiss that. Try again."));
        return;
      }
      onChanged();
    } catch {
      toast.error("Couldn't dismiss that. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-lg border border-border p-3 space-y-2">
      <p className="text-sm font-medium">{q.title}</p>
      {q.detail && <p className="text-xs text-muted-foreground">{q.detail}</p>}
      <Button size="sm" variant="outline" disabled={busy} onClick={dismiss}>
        Dismiss
      </Button>
    </li>
  );
}

function EmailEntry({ entry, onChanged }: { entry: MorningEmailEntry; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);

  async function undo() {
    if (!window.confirm("Undo everything from this email?")) return;
    setBusy(true);
    try {
      const result = await runUndoSequence(undoSequence(entry), async (toolCallId) => {
        const res = await postJson("/api/ai-activity/undo", { toolCallId });
        let data: { ok?: boolean; status?: string; message?: string; error?: string } = {};
        try {
          data = (await res.json()) as typeof data;
        } catch {
          // Not JSON: fall through to the generic message.
        }
        return {
          ok: res.ok && data.ok === true,
          status: data.status ?? (res.ok ? "undone" : "failed"),
          message: data.message ?? data.error ?? UNDO_FAILED,
        };
      });
      if (!result.ok) toast.error(result.message ?? UNDO_FAILED);
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-lg border border-border p-3 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-medium">{entry.who}</p>
        {entry.replyDrafted && <Badge variant="secondary">Reply drafted</Badge>}
        {entry.taxRelated && <Badge variant="outline">Tax related</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">{entry.subject}</p>
      <ul className="list-disc pl-5 text-sm space-y-0.5">
        {entry.lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      {entry.undoParts.length > 0 && (
        <Button size="sm" variant="outline" disabled={busy} onClick={undo}>
          Undo
        </Button>
      )}
    </li>
  );
}

export function MorningListCard() {
  const [list, setList] = useState<MorningList | null>(null);
  const [failed, setFailed] = useState(false);
  const [doneBusy, setDoneBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/assistant/morning-list", { cache: "no-store" });
      if (!res.ok) throw new Error("bad status");
      setList((await res.json()) as MorningList);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function markDone() {
    setDoneBusy(true);
    try {
      const res = await postJson("/api/assistant/morning-list/done", {});
      if (!res.ok) {
        toast.error(await errorText(res, "Couldn't save that. Try again."));
        return;
      }
      await load();
    } catch {
      toast.error("Couldn't save that. Try again.");
    } finally {
      setDoneBusy(false);
    }
  }

  if (!list) {
    return failed ? null : (
      <Card aria-busy="true">
        <CardContent className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Loading
        </CardContent>
      </Card>
    );
  }

  const questions = orderedQuestions(list.questions);

  return (
    <Card aria-label="What I did since yesterday">
      <CardHeader>
        <CardTitle>What I did since yesterday</CardTitle>
        <CardDescription>{sinceLabel(list.since)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isListEmpty(list) && <p className="text-sm text-muted-foreground">{EMPTY_TEXT}</p>}
        {questions.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Needs your answer</h3>
            <ul className="space-y-2">
              {questions.map((q) =>
                q.kind === "receipt" ? (
                  <ReceiptQuestion key={`${q.kind}-${q.id}`} q={q} onChanged={load} />
                ) : (
                  <FlagQuestion key={`${q.kind}-${q.id}`} q={q} onChanged={load} />
                ),
              )}
            </ul>
          </section>
        )}
        {list.emails.length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">What I did</h3>
            <ul className="space-y-2">
              {list.emails.map((e) => (
                <EmailEntry key={e.graphId} entry={e} onChanged={load} />
              ))}
            </ul>
          </section>
        )}
        {list.truncated && <p className="text-xs text-muted-foreground">{TRUNCATED_TEXT}</p>}
        <Button size="sm" disabled={doneBusy} onClick={markDone}>
          Done
        </Button>
      </CardContent>
    </Card>
  );
}

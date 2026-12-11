"use client";

/**
 * "Kept for your records": receipts from email that are already counted (a
 * recurring expense, an expense already in Agent Runway), so they are never
 * expenses here, each with a link to its file. Reads GET /api/receipts/filed.
 * Shows nothing while loading, on a failed read, or when there are none.
 * Totals never include these.
 */
import { useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtCurrency } from "@/lib/formatters";
import { FILED_DESCRIPTION, FILED_TITLE, countedInText, type FiledReceiptView } from "@/lib/receipts/filed-receipts";

function dayLabel(date: string | null): string {
  if (!date) return "No date";
  return new Date(`${date}T12:00:00`).toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" });
}

export function FiledReceiptsCard() {
  const [rows, setRows] = useState<FiledReceiptView[] | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/receipts/filed", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { receipts?: FiledReceiptView[] } | null) => {
        if (live) setRows(data?.receipts ?? []);
      })
      .catch(() => {
        if (live) setRows([]);
      });
    return () => {
      live = false;
    };
  }, []);

  if (!rows || rows.length === 0) return null;

  return (
    <Card aria-label={FILED_TITLE}>
      <CardHeader>
        <CardTitle className="text-base">{FILED_TITLE}</CardTitle>
        <CardDescription>{FILED_DESCRIPTION}</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
              <div className="min-w-0">
                <p className="font-medium">{r.vendor || "Unknown vendor"}</p>
                <p className="text-xs text-muted-foreground">
                  {dayLabel(r.receiptDate)} · {countedInText(r.countedIn, r.recurringName)}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="tabular-nums text-muted-foreground">{r.total != null ? fmtCurrency(r.total) : "No total"}</span>
                {r.fileUrl ? (
                  <a
                    href={r.fileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline"
                  >
                    <FileText className="h-3.5 w-3.5" aria-hidden />
                    View
                  </a>
                ) : (
                  <span className="text-xs text-muted-foreground">No file</span>
                )}
              </div>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

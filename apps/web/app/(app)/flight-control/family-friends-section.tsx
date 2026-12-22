"use client";

/**
 * Family and friends due their quarterly check-in: a short list of its own
 * under the opportunities, never scored and never mixed in with them. Logging
 * a contact is what marks one done.
 */

import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, ChevronDown, Heart } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { CHECK_IN_TYPE } from "@agent-runway/core/lib/personal-check-ins";
import type { ActivityType } from "@/lib/types/database";
import { LATER_LABELS, STOP_LABELS, dismissMenuFor, type DismissPick } from "@/lib/crm/dismiss-menu";
import type { CheckInCard } from "@/lib/crm/personal-check-ins";

/** A check-in in the shape the dismiss and log-contact handlers take. */
export interface CheckInTarget {
  client_id: string; client_name: string; opportunity_type: typeof CHECK_IN_TYPE; trigger_date: string;
}
const targetOf = (c: CheckInCard): CheckInTarget => ({
  client_id: c.client_id, client_name: c.client_name, opportunity_type: CHECK_IN_TYPE, trigger_date: c.trigger_date,
});

const LOG_CHOICES: { type: ActivityType; label: string }[] = [
  { type: "call", label: "We talked on the phone" },
  { type: "text", label: "We texted" },
  { type: "meeting", label: "I saw them in person" },
];

export function FamilyFriendsSection({ checkIns, onLog, onDismiss }: {
  checkIns:  CheckInCard[];
  onLog:     (target: CheckInTarget, type: ActivityType) => Promise<unknown>;
  onDismiss: (target: CheckInTarget, pick: DismissPick) => void;
}) {
  const [now, setNow] = useState(() => new Date());
  const [savingId, setSavingId] = useState<string | null>(null);
  if (checkIns.length === 0) return null;

  return (
    <section className="space-y-3 pt-6">
      <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Heart className="h-3 w-3 text-rose-400" />
        Family and friends: time to say hello
      </p>
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        {checkIns.map((c) => {
          const target = targetOf(c);
          return (
            <div key={c.client_id} className="space-y-2 rounded-xl border bg-card/80 p-4">
              <div className="flex items-center justify-between gap-2">
                <Link href={`/crm?client=${c.client_id}`} className="truncate text-[15px] font-bold hover:underline">{c.client_name}</Link>
                <span className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">{c.label}</span>
              </div>
              <p className="text-[13px] text-foreground/80">{c.why_now}</p>
              <div className="flex flex-wrap items-center gap-1">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" disabled={savingId === c.client_id}>
                      <CheckCircle2 className="h-3.5 w-3.5" /> Log contact
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    {LOG_CHOICES.map((o) => (
                      <DropdownMenuItem
                        key={o.type}
                        onSelect={() => { setSavingId(c.client_id); void onLog(target, o.type).finally(() => setSavingId(null)); }}
                      >
                        {o.label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
                <DropdownMenu onOpenChange={(open) => { if (open) setNow(new Date()); }}>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" className="h-7 gap-1 text-xs text-muted-foreground">
                      Not now <ChevronDown className="h-3 w-3" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem onSelect={() => onDismiss(target, { choice: "skip" })}>Skip this one</DropdownMenuItem>
                    {dismissMenuFor(CHECK_IN_TYPE, now).map((entry) => (
                      entry.choice === "later" ? entry.options.map((option) => (
                        <DropdownMenuItem key={option} onSelect={() => onDismiss(target, { choice: "later", option })}>{LATER_LABELS[option]}</DropdownMenuItem>
                      )) : entry.choice === "stop" ? [
                        <DropdownMenuSeparator key="stop" />,
                        ...entry.options.filter((o) => o !== "hangar").map((option) => (
                          <DropdownMenuItem key={option} onSelect={() => onDismiss(target, { choice: "stop", option })}>
                            Stop suggesting: {STOP_LABELS[option].toLowerCase()}
                          </DropdownMenuItem>
                        )),
                      ] : null
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

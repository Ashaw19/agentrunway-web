"use client";

/** Family, friend, client or just someone the agent knows, on a profile. Someone can be family and a client. */

import { useState } from "react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { ACQUAINTANCE, CIRCLE_LABELS, PERSONAL_CIRCLES, type SavedCircle } from "@agent-runway/core/lib/people-groups";

export interface GroupLabels { personal_circle?: SavedCircle | null; is_client?: boolean }

export function PersonGroupPicker({ clientId, circle, isClient, onSaved }: {
  clientId: string;
  circle:   string | null | undefined;
  isClient: boolean;
  onSaved:  (labels: GroupLabels) => void;
}) {
  const [saving, setSaving] = useState(false);

  async function save(labels: GroupLabels) {
    setSaving(true);
    try {
      const res = await fetch("/api/crm/people-groups", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_ids: [clientId], ...labels }),
      });
      if (!res.ok) throw new Error(String(res.status));
      onSaved(labels);
    } catch (err) {
      console.error("[crm] group not saved:", err);
      toast.error("Not saved. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const justKnown = circle === ACQUAINTANCE && !isClient;

  const pill = (on: boolean) => cn(
    "rounded-full border px-2.5 py-0.5 text-[10px] font-semibold transition-colors",
    on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-card text-muted-foreground hover:border-primary/40",
  );

  return (
    <div>
      <span className="mb-1 block text-[10px] text-muted-foreground">They are (tap to change; can be both family and a client)</span>
      <div className="flex flex-wrap gap-1">
        {PERSONAL_CIRCLES.map((c) => (
          <button
            key={c} type="button" disabled={saving} aria-pressed={circle === c} className={pill(circle === c)}
            onClick={() => void save({ personal_circle: circle === c ? null : c })}
          >
            {CIRCLE_LABELS[c]}
          </button>
        ))}
        <button type="button" disabled={saving} aria-pressed={isClient} className={pill(isClient)} onClick={() => void save({ is_client: !isClient })}>
          Client
        </button>
        <button
          type="button" disabled={saving} aria-pressed={justKnown} className={pill(justKnown)}
          onClick={() => void save(justKnown ? { personal_circle: null } : { personal_circle: ACQUAINTANCE, is_client: false })}
        >
          Someone I know
        </button>
      </div>
    </div>
  );
}

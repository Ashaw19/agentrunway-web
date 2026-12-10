"use client";

import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { WORK_CONTACT_ROLES } from "@/lib/work-contacts";
import type { WorkContactRole } from "@agent-runway/core/types/database";

export type PersonDraft = {
  name: string;
  role: WorkContactRole;
  company: string;
  email: string;
  phone: string;
  notes: string;
};

export const EMPTY_PERSON: PersonDraft = {
  name: "",
  role: "inspector",
  company: "",
  email: "",
  phone: "",
  notes: "",
};

export const SELECT_CLASS =
  "h-9 w-full rounded-md border border-input bg-background px-2 text-sm text-foreground";

export function PersonFields({
  value,
  onChange,
  withNotes = false,
  disabled,
}: {
  value: PersonDraft;
  onChange: (next: PersonDraft) => void;
  withNotes?: boolean;
  disabled?: boolean;
}) {
  const set = <K extends keyof PersonDraft>(k: K, v: PersonDraft[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <label className="text-xs text-muted-foreground">
        Name
        <Input className="mt-1" value={value.name} disabled={disabled} maxLength={200} onChange={(e) => set("name", e.target.value)} />
      </label>
      <label className="text-xs text-muted-foreground">
        Role
        <select
          className={cn(SELECT_CLASS, "mt-1")}
          value={value.role}
          disabled={disabled}
          onChange={(e) => set("role", e.target.value as WorkContactRole)}
        >
          {WORK_CONTACT_ROLES.map((r) => (
            <option key={r.id} value={r.id}>{r.label}</option>
          ))}
        </select>
      </label>
      <label className="text-xs text-muted-foreground">
        Company
        <Input className="mt-1" value={value.company} disabled={disabled} maxLength={200} onChange={(e) => set("company", e.target.value)} />
      </label>
      <label className="text-xs text-muted-foreground">
        Email
        <Input className="mt-1" type="email" value={value.email} disabled={disabled} maxLength={200} onChange={(e) => set("email", e.target.value)} />
      </label>
      <label className="text-xs text-muted-foreground">
        Phone
        <Input className="mt-1" type="tel" value={value.phone} disabled={disabled} maxLength={60} onChange={(e) => set("phone", e.target.value)} />
      </label>
      {withNotes && (
        <label className="text-xs text-muted-foreground sm:col-span-2">
          Notes
          <textarea
            className="mt-1 min-h-20 w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm text-foreground"
            value={value.notes}
            disabled={disabled}
            maxLength={2000}
            onChange={(e) => set("notes", e.target.value)}
          />
        </label>
      )}
    </div>
  );
}

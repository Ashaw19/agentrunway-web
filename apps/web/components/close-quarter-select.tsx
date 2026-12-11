"use client";

/**
 * Expected close as a quarter (Andrew 2026-12-11): before a deal is firm
 * nobody knows the day it closes, so the form asks for the quarter. The
 * value in and out is still an ISO date (the quarter's last day), so the
 * forms and the `expected_close_date` column don't change.
 */

import { useMemo } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  quarterOptions,
  quarterValueOf,
  quarterValueToDate,
} from "@agent-runway/core/lib/close-quarter";
import { atlanticISODate } from "@agent-runway/core/lib/local-date";

const NOT_SURE = "not-sure";

export function CloseQuarterSelect({
  value,
  onChange,
  id,
}: {
  /** Stored ISO date ("" or null for none). */
  value: string | null | undefined;
  /** The quarter's last day, or "" for "Not sure yet". */
  onChange: (iso: string) => void;
  id?: string;
}) {
  const options = useMemo(
    () => quarterOptions(atlanticISODate(), 8, value),
    [value],
  );
  const current = quarterValueOf(value) || NOT_SURE;

  return (
    <Select
      value={current}
      onValueChange={(v) => onChange(v === NOT_SURE ? "" : quarterValueToDate(v) ?? "")}
    >
      <SelectTrigger id={id} aria-label="Expected close quarter">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NOT_SURE}>Not sure yet</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label} <span className="text-muted-foreground">({o.months})</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

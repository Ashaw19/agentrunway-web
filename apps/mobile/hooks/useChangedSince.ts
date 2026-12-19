import { useState } from "react";

/**
 * True once `values` differ from what they were when `opened` last changed
 * (a form opened, or moved to another step). For a sheet's `dirty`.
 */
export function useChangedSince(opened: unknown, values: unknown): boolean {
  const now = JSON.stringify(values);
  const [start, setStart] = useState({ opened, values: now });
  if (start.opened !== opened) {
    setStart({ opened, values: now });
    return false;
  }
  return start.values !== now;
}

/** The connector's copy of the tax engine gives the core engine's figures, for each year (2026-12-30). */
import { expect, it } from "vitest";
import { calculate as core } from "@agent-runway/core/engines/canadian-tax-engine";
import { PROVINCE_LABELS, type Province } from "@agent-runway/core/types/database";
import { calculate as connector } from "../../../supabase/functions/mcp-server/lib/canadian-tax-engine";

it.each([2025, 2026, 2027, 2028])("%i", (year) => {
  for (const province of Object.keys(PROVINCE_LABELS) as Province[]) {
    for (const income of [0, 3_000, 58_600, 75_500, 86_000, 119_000, 200_000, 262_000, 400_000]) {
      expect(connector(income, province, 5, year)).toEqual(core(income, province, 5, year));
    }
  }
});

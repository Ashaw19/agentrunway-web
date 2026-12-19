import { beforeEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => ({ pages: [] as unknown[][], error: null as null | { message: string }, before: "", ranges: [] as number[][] }));
vi.mock("../signed-in-user", () => ({ signedInUserId: async () => "u1" }));
vi.mock("../supabase", () => {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "order"]) q[m] = () => q;
  q.lt = (_: string, v: string) => { read.before = v; return q; };
  q.range = async (a: number, b: number) => { read.ranges.push([a, b]); return { data: read.error ? null : read.pages.shift() ?? [], error: read.error }; };
  return { supabase: { from: () => q } };
});

import { useOlderDealsStore } from "../../stores/older-deals-store";

describe("older deals", () => {
  beforeEach(() => { read.pages = []; read.error = null; read.ranges = []; useOlderDealsStore.setState({ deals: [], failed: false }); });

  it("reads everything dated before this year, past the 1,000-row page", async () => {
    read.pages = [Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}` })), [{ id: "last" }]];
    expect(await useOlderDealsStore.getState().load()).toHaveLength(1001);
    expect(read.before).toBe(`${new Date().getFullYear()}-01-01`);
    expect(read.ranges).toEqual([[0, 999], [1000, 1999]]);
  });

  it("keeps what it had when a later read fails, and says so", async () => {
    useOlderDealsStore.setState({ deals: [{ id: "kept" } as never] });
    read.error = { message: "offline" };
    expect(await useOlderDealsStore.getState().load()).toBeNull();
    expect(useOlderDealsStore.getState()).toMatchObject({ deals: [{ id: "kept" }], failed: true });
  });
});

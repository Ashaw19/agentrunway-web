/**
 * Flight Crew's offer tools (lib/ai/offer-tools.ts), on the Dispatcher and
 * through the connector bridge:
 *   - the five writes are behind the approval card, the three reads are not;
 *   - logOffer links the client's open potential deal (buyer) or latest
 *     listing (listing) and moves the buyer's stage forward, never to lost;
 *   - updateOffer records how an offer came out, why it lost and a collapse;
 *   - a refusal comes back in the writer's words, an unknown outcome through
 *     unsureWrite;
 *   - the reads return the engine's figures and nothing else;
 *   - no schema comes near Claude's union limit.
 * Made-up clients and addresses only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asSchema } from "ai";
import { DEAL_CONDITION_KINDS, OFFER_LOST_REASONS, OFFER_RESULTS, OFFER_SIDES, LISTING_INTERESTS } from "@agent-runway/core/lib/offers";
import { undoTableBlocker, tableLabel, toolLabel } from "@agent-runway/core/lib/ai-activity";
import { UNSURE_WRITE_PHRASE } from "@agent-runway/core/lib/unsure-write";
import { APPROVAL_DESCRIPTIONS, NEEDS_APPROVAL_TOOLS, createAgentTools, createPersonaAgentTools, describeApproval } from "../tools";
import { CONDITIONS, INTERESTS, LOST_REASONS, OFFER_TOOL_NAMES, OFFER_WRITE_TOOL_NAMES, RESULTS, SIDES, createOfferTools } from "../offer-tools";
import { fakeSupabase, type Row } from "./helpers/fake-supabase";

/** Nodes typed as a union, counted as structured-output-union-limit.test.ts counts them. */
function countUnionParameters(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((n: number, v) => n + countUnionParameters(v), 0);
  if (!node || typeof node !== "object") return 0;
  const o = node as Record<string, unknown>;
  const self = Array.isArray(o.type) || Array.isArray(o.anyOf) || Array.isArray(o.oneOf) ? 1 : 0;
  return self + Object.values(o).reduce((n: number, v) => n + countUnionParameters(v), 0);
}

const USER = "user-1";
const SAM = "00000000-0000-4000-8000-000000000001";
const PAT = "00000000-0000-4000-8000-000000000002";
const DEAL = "00000000-0000-4000-8000-0000000000d1";
const OLD_DEAL = "00000000-0000-4000-8000-0000000000d2";
const LOST_DEAL = "00000000-0000-4000-8000-0000000000d3";
const LISTING = "00000000-0000-4000-8000-0000000000a1";
const OLD_LISTING = "00000000-0000-4000-8000-0000000000a2";
const OFFER = "00000000-0000-4000-8000-0000000000f1";

const base = (): Record<string, Row[]> => ({
  clients: [
    { id: SAM, user_id: USER, name: "Sam Lee", created_at: "2026-01-05T15:00:00Z", first_contacted_at: "2026-01-06T15:00:00Z" },
    { id: PAT, user_id: USER, name: "Pat Kim", created_at: "2025-06-01T15:00:00Z", first_contacted_at: null },
  ],
  pipeline_deals: [
    { id: OLD_DEAL, user_id: USER, client_id: SAM, side: "buyer", stage: "lead", created_at: "2026-01-10T00:00:00Z" },
    { id: DEAL, user_id: USER, client_id: SAM, side: "buyer", stage: "showing", created_at: "2026-03-10T00:00:00Z" },
    { id: LOST_DEAL, user_id: USER, client_id: SAM, side: "buyer", stage: "lost", created_at: "2026-06-10T00:00:00Z" },
  ],
  listing_appointments: [
    { id: OLD_LISTING, user_id: USER, client_id: PAT, property_address: "3 Old Rd", appointment_date: "2025-06-10", status: "sold", actual_list_price: 300000 },
    { id: LISTING, user_id: USER, client_id: PAT, property_address: "9 Demo Rd", appointment_date: "2026-09-10", status: "listed", actual_list_price: 450000 },
  ],
  offers: [],
  listing_showings: [],
  listing_price_changes: [],
  property_showings: [],
  client_records: [],
  contact_activities: [],
  transactions: [],
});

function setup(over: Record<string, Row[]> = {}, options?: Parameters<typeof fakeSupabase>[1]) {
  const { client, writes, queries } = fakeSupabase({ ...base(), ...over }, options);
  return { t: createOfferTools(client, USER), writes, queries, client };
}

type Execute = (input: Record<string, unknown>, opts: unknown) => Promise<string>;
const run = (t: ReturnType<typeof setup>["t"], tool: string, input: Record<string, unknown>) =>
  (t[tool].execute as Execute)(input, { toolCallId: "t", messages: [] });

async function accepts(tool: string, input: Record<string, unknown>): Promise<boolean> {
  const validate = asSchema(setup().t[tool].inputSchema).validate;
  if (!validate) throw new Error(`${tool} has no validator`);
  return (await validate(input)).success;
}

beforeAll(() => {
  vi.stubEnv("TZ", "UTC");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-20T15:00:00Z")); // 11 am Atlantic
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const buyerOffer = { clientId: SAM, side: "buyer", propertyAddress: "12 King St", offerPrice: 350000, listPrice: 360000 };

describe("registration", () => {
  it("the five writes wait behind the approval card and the reads do not", () => {
    for (const n of OFFER_WRITE_TOOL_NAMES) {
      expect(NEEDS_APPROVAL_TOOLS.has(n), n).toBe(true);
      expect(typeof APPROVAL_DESCRIPTIONS[n], n).toBe("function");
    }
    for (const n of ["searchOffers", "getClientLookback", "getOfferStats"]) expect(NEEDS_APPROVAL_TOOLS.has(n), n).toBe(false);
  });

  it("is in createAgentTools and the Dispatcher's set only", () => {
    const { client } = fakeSupabase({});
    expect(Object.keys(createAgentTools(client, USER))).toEqual(expect.arrayContaining([...OFFER_TOOL_NAMES]));
    expect(Object.keys(createPersonaAgentTools(client, USER, "dispatcher"))).toEqual(expect.arrayContaining([...OFFER_TOOL_NAMES]));
    for (const persona of ["captain", "navigator"] as const) {
      const keys = Object.keys(createPersonaAgentTools(client, USER, persona));
      for (const n of OFFER_TOOL_NAMES) expect(keys, `${persona} ${n}`).not.toContain(n);
    }
  });

  it("the enums match the core lists", () => {
    expect([...SIDES]).toEqual([...OFFER_SIDES]);
    expect([...RESULTS]).toEqual([...OFFER_RESULTS]);
    expect([...LOST_REASONS]).toEqual([...OFFER_LOST_REASONS]);
    expect([...INTERESTS]).toEqual([...LISTING_INTERESTS]);
    expect([...CONDITIONS].sort()).toEqual([...DEAL_CONDITION_KINDS].sort());
  });

  it("descriptions say potential deal, never pipeline deal", () => {
    for (const [name, t] of Object.entries(setup().t)) expect(t.description ?? "", name).not.toMatch(/pipeline deal/i);
  });

  it("no schema comes near Claude's union limit", () => {
    for (const [name, t] of Object.entries(setup().t)) {
      const json = asSchema(t.inputSchema).jsonSchema;
      expect(countUnionParameters(json), name).toBeLessThanOrEqual(4);
    }
  });

  it("each write has a label and a row name for AI activity, and every table can be undone", () => {
    for (const n of OFFER_WRITE_TOOL_NAMES) expect(toolLabel(n), n).not.toBe(n.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase());
    for (const table of ["offers", "listing_showings", "listing_price_changes"]) {
      expect(undoTableBlocker(table), table).toBeNull();
      expect(tableLabel(table), table).not.toBe(table.replace(/_/g, " "));
    }
  });
});

describe("approval cards", () => {
  it("name the offer from the database, and the client for a new one", async () => {
    const { client } = fakeSupabase({
      clients: [{ id: SAM, user_id: USER, name: "Sam Lee" }],
      offers: [{ id: OFFER, user_id: USER, property_address: "12 King St" }],
    });
    expect(await describeApproval("logOffer", { ...buyerOffer }, client, USER)).toBe("Record a buyer's offer on 12 King St at $350,000 for Sam Lee");
    expect(await describeApproval("updateOffer", { offerId: OFFER, result: "lost", lostReason: "competing_offer" }, client, USER))
      .toBe("Update the offer on 12 King St: result → lost, reason it lost → competing offer");
    expect(await describeApproval("deleteOffer", { offerId: OFFER }, client, USER)).toBe("Delete the offer on 12 King St");
    expect(await describeApproval("deleteOffer", { offerId: "nope" }, client, USER)).toMatch(/isn't in your records/);
  });
});

describe("logOffer", () => {
  it("accepts a buyer's offer and refuses a bad enum or date", async () => {
    expect(await accepts("logOffer", buyerOffer)).toBe(true);
    expect(await accepts("logOffer", { ...buyerOffer, side: "seller" })).toBe(false);
    expect(await accepts("logOffer", { ...buyerOffer, result: "won" })).toBe(false);
    expect(await accepts("logOffer", { ...buyerOffer, offerDate: "Dec 1" })).toBe(false);
    expect(await accepts("logOffer", { ...buyerOffer, conditions: ["vibes"] })).toBe(false);
    expect(await accepts("logOffer", { ...buyerOffer, clientId: "Sam" })).toBe(false);
  });

  it("saves a buyer's offer on the client's newest open potential deal, dated today, and moves it to offer", async () => {
    const { t, writes } = setup();
    const out = await run(t, "logOffer", buyerOffer);
    expect(out).toContain("Offer on 12 King St saved.");
    expect(out).toContain("The potential deal moved to offer.");
    expect(out).toContain("Linked to the client's potential deal");
    const offer = writes.find((w) => w.table === "offers" && w.op === "insert")!.payload as Row;
    expect(offer).toMatchObject({
      user_id: USER, side: "buyer", client_id: SAM, pipeline_deal_id: DEAL, listing_appointment_id: null,
      offer_price: 350000, list_price: 360000, offer_date: "2026-12-20", result: "pending",
    });
    const stage = writes.find((w) => w.table === "pipeline_deals" && w.op === "update")!.payload as Row;
    expect(stage.stage).toBe("offer");
  });

  it("uses the potential deal it is given", async () => {
    const { t, writes } = setup();
    await run(t, "logOffer", { ...buyerOffer, pipelineDealId: OLD_DEAL });
    expect((writes.find((w) => w.table === "offers")!.payload as Row).pipeline_deal_id).toBe(OLD_DEAL);
  });

  it("says so when the client has no open potential deal, and still saves", async () => {
    const { t, writes } = setup({ pipeline_deals: [{ id: LOST_DEAL, user_id: USER, client_id: SAM, side: "buyer", stage: "lost", created_at: "2026-06-10T00:00:00Z" }] });
    const out = await run(t, "logOffer", buyerOffer);
    expect(out).toContain("Not linked to a potential deal");
    expect((writes.find((w) => w.table === "offers")!.payload as Row).pipeline_deal_id).toBeNull();
    expect(writes.some((w) => w.table === "pipeline_deals")).toBe(false);
  });

  it("an accepted offer with conditions moves the potential deal to conditional", async () => {
    const { t, writes } = setup();
    const out = await run(t, "logOffer", { ...buyerOffer, result: "accepted", resultDate: "2026-12-20", conditions: ["inspection", "financing"] });
    expect(out).toContain("moved to conditional");
    expect((writes.find((w) => w.table === "pipeline_deals")!.payload as Row).stage).toBe("conditional");
  });

  it("a lost buyer's offer never marks the potential deal lost", async () => {
    const { t, writes } = setup();
    await run(t, "logOffer", { ...buyerOffer, result: "lost", lostReason: "competing_offer", winningPrice: 365000, competingOffers: 3 });
    const offer = writes.find((w) => w.table === "offers")!.payload as Row;
    expect(offer).toMatchObject({ result: "lost", lost_reason: "competing_offer", winning_price: 365000, competing_offers: 3 });
    expect((writes.find((w) => w.table === "pipeline_deals")!.payload as Row).stage).toBe("offer");
    expect(writes.filter((w) => w.table === "pipeline_deals").every((w) => (w.payload as Row).stage !== "lost")).toBe(true);
  });

  it("an offer on the listing goes on the client's latest listing and moves no stage", async () => {
    const { t, writes } = setup();
    const out = await run(t, "logOffer", { clientId: PAT, side: "listing", propertyAddress: "9 Demo Rd", offerPrice: 440000, listPrice: 450000 });
    expect(out).toContain("Linked to the client's listing");
    const offer = writes.find((w) => w.table === "offers")!.payload as Row;
    expect(offer).toMatchObject({ side: "listing", listing_appointment_id: LISTING, pipeline_deal_id: null });
    expect(writes.some((w) => w.table === "pipeline_deals")).toBe(false);
  });

  it("warns when the address has no civic number", async () => {
    const { t } = setup();
    const out = await run(t, "logOffer", { ...buyerOffer, propertyAddress: "King Street" });
    expect(out).toContain("Offer on King Street saved.");
    expect(out).toContain("civic number");
  });

  it("returns the writer's own words for a check that fails, and saves nothing", async () => {
    const { t, writes } = setup();
    const out = await run(t, "logOffer", { ...buyerOffer, lostReason: "price" });
    expect(out).toBe("A reason it lost only goes on a lost offer.");
    expect(writes).toEqual([]);
  });

  it("says a client who isn't the agent's wasn't found", async () => {
    const { t, writes } = setup({ clients: [] });
    expect(await run(t, "logOffer", buyerOffer)).toBe("That client wasn't found in your clients.");
    expect(writes).toEqual([]);
  });

  it("a database refusal comes back in the database's words", async () => {
    const { t } = setup({}, { writeError: (w) => (w.table === "offers" ? { code: "23514", message: "check" } : null) });
    const out = await run(t, "logOffer", buyerOffer);
    expect(out).toBe("Couldn't save the offer: a value is out of the allowed range.");
  });

  it("a dropped connection says the offer may still have been saved", async () => {
    const { t } = setup({}, { writeError: (w) => (w.table === "offers" ? { message: "fetch failed" } : null) });
    const out = await run(t, "logOffer", buyerOffer);
    expect(out).toContain(UNSURE_WRITE_PHRASE);
    expect(out).not.toMatch(/try again/i);
  });

  it("an unreachable table says it may still have been saved", async () => {
    const { t } = setup({}, { unreachable: ["pipeline_deals"] });
    expect(await run(t, "logOffer", buyerOffer)).toContain(UNSURE_WRITE_PHRASE);
  });
});

// The in-memory client replaces a table's rows with the written patch, named
// "<table>-new" (helpers/fake-supabase.ts), and the writer's patch has no
// user_id (Postgres keeps it). So an update test uses that id, and the client
// below puts the user back on an update's patch, as the database would.
const UPDATE_ID = "offers-new";
function setupForUpdate(over: Record<string, Row[]>) {
  const s = setup(over);
  const from = s.client.from.bind(s.client);
  Object.assign(s.client, {
    from: (table: string) => {
      const b = from(table);
      const update = b.update.bind(b);
      return Object.assign(b, { update: (patch: Row) => update({ user_id: USER, ...patch }) });
    },
  });
  return s;
}

describe("updateOffer", () => {
  const saved = (over: Row = {}): Row => ({
    id: UPDATE_ID, user_id: USER, side: "buyer", client_id: SAM, pipeline_deal_id: DEAL, listing_appointment_id: null,
    transaction_id: null, property_address: "12 King St", list_price: 360000, offer_price: 350000, escalation_cap: null,
    offer_date: "2026-12-01", competing_offers: 2, conditions: ["inspection"], other_party: null, result: "pending",
    result_date: null, lost_reason: null, winning_price: null, collapsed_on: null, collapse_condition: null, notes: "", ...over,
  });

  it("records that it lost, why, and what it sold for", async () => {
    const { t, writes } = setupForUpdate({ offers: [saved()] });
    const out = await run(t, "updateOffer", { offerId: UPDATE_ID, result: "lost", resultDate: "2026-12-03", lostReason: "price", winningPrice: 370000 });
    expect(out).toContain("Offer on 12 King St updated.");
    const row = writes.find((w) => w.table === "offers" && w.op === "update")!.payload as Row;
    expect(row).toMatchObject({ result: "lost", result_date: "2026-12-03", lost_reason: "price", winning_price: 370000, offer_price: 350000 });
  });

  it("records an accepted offer that fell through on a condition", async () => {
    const { t, writes } = setupForUpdate({ offers: [saved({ result: "accepted" })] });
    const out = await run(t, "updateOffer", { offerId: UPDATE_ID, collapsedOn: "2026-12-15", collapseCondition: "financing" });
    expect(out).toContain("updated");
    expect(writes.find((w) => w.table === "offers" && w.op === "update")!.payload).toMatchObject({ collapsed_on: "2026-12-15", collapse_condition: "financing" });
    expect(await run(setupForUpdate({ offers: [saved({ result: "pending" })] }).t, "updateOffer", { offerId: UPDATE_ID, collapsedOn: "2026-12-15", collapseCondition: "financing" }))
      .toBe("Only an accepted offer can fall through. Set the result to accepted first.");
  });

  it("changes nothing without a field, and says an unknown offer wasn't found", async () => {
    const { t, writes } = setupForUpdate({ offers: [saved()] });
    expect(await run(t, "updateOffer", { offerId: UPDATE_ID })).toMatch(/Nothing to change/);
    expect(await run(t, "updateOffer", { offerId: PAT, result: "lost" })).toBe("That offer wasn't found.");
    expect(writes).toEqual([]);
  });

  it("an accepted buyer's offer moves its potential deal forward", async () => {
    const { t, writes } = setupForUpdate({ offers: [saved()] });
    const out = await run(t, "updateOffer", { offerId: UPDATE_ID, result: "accepted", resultDate: "2026-12-04" });
    expect(out).toContain("moved to conditional");
    expect((writes.find((w) => w.table === "pipeline_deals")!.payload as Row).stage).toBe("conditional");
  });
});

describe("deleteOffer", () => {
  it("deletes the agent's own offer and says when it isn't found", async () => {
    const { t, writes, queries } = setup({ offers: [{ id: OFFER, user_id: USER }] });
    expect(await run(t, "deleteOffer", { offerId: OFFER })).toBe("The offer was deleted.");
    expect(writes[0]).toMatchObject({ table: "offers", op: "delete" });
    const filters = queries.find((q) => q.op === "delete")!.filters;
    expect(filters).toEqual(expect.arrayContaining([{ op: "eq", column: "user_id", value: USER }]));
  });
});

describe("logListingShowing and logListingPriceChange", () => {
  it("saves a showing on the client's latest listing", async () => {
    const { t, writes } = setup();
    const out = await run(t, "logListingShowing", { clientId: PAT, showingDate: "2026-12-12", showingAgent: "Jo Example", interest: "strong", feedback: "Loved the kitchen" });
    expect(out).toContain("Showing on 2026-12-12 saved.");
    expect(writes[0].payload).toMatchObject({ client_id: PAT, listing_appointment_id: LISTING, interest: "strong", showing_agent: "Jo Example" });
    expect(await accepts("logListingShowing", { clientId: PAT, showingDate: "2026-12-12", interest: "loved" })).toBe(false);
  });

  it("saves a price change, keeps the old price, and changes the listing's price", async () => {
    const { t, writes } = setup();
    const out = await run(t, "logListingPriceChange", { clientId: PAT, changedOn: "2026-12-18", newPrice: 429000 });
    expect(out).toContain("Price change saved.");
    expect(out).toContain("$429,000");
    expect(writes.find((w) => w.table === "listing_price_changes")!.payload).toMatchObject({ new_price: 429000, old_price: 450000, listing_appointment_id: LISTING });
    expect(writes.find((w) => w.table === "listing_appointments")!.payload).toMatchObject({ actual_list_price: 429000 });
  });

  it("refuses a showing with a made-up date or a price of nothing, in the writer's words", async () => {
    const { t } = setup();
    expect(await run(t, "logListingShowing", { clientId: PAT, showingDate: "2026-02-31" })).toBe("The showing date isn't a real date.");
    expect(await run(t, "logListingPriceChange", { clientId: PAT, changedOn: "2026-12-18", newPrice: 0 })).toBe("Add the new price.");
  });
});

describe("searchOffers", () => {
  const rows = (): Row[] => [
    { id: "o1", user_id: USER, side: "buyer", client_id: SAM, property_address: "12 King St", offer_price: 350000, list_price: 360000, offer_date: "2026-12-01", result: "lost", lost_reason: "price", winning_price: 370000, conditions: [], competing_offers: 2, collapsed_on: null, collapse_condition: null },
    { id: "o2", user_id: USER, side: "listing", client_id: PAT, property_address: "9 Demo Rd", offer_price: 440000, list_price: 450000, offer_date: "2026-12-10", result: "accepted", lost_reason: null, winning_price: null, conditions: ["inspection"], competing_offers: null, collapsed_on: "2026-12-15", collapse_condition: "inspection" },
    { id: "o3", user_id: USER, side: "buyer", client_id: SAM, property_address: "5 Elm St", offer_price: 280000, list_price: null, offer_date: "2025-11-01", result: "pending", lost_reason: null, winning_price: null, conditions: [], competing_offers: null, collapsed_on: null, collapse_condition: null },
    { id: "x", user_id: "someone-else", side: "buyer", client_id: SAM, property_address: "1 Other St", offer_price: 1, offer_date: "2026-12-01", result: "lost", conditions: [] },
  ];

  it("lists the agent's offers newest first, in plain words, with ids", async () => {
    const out = await run(setup({ offers: rows() }).t, "searchOffers", {});
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("9 Demo Rd");
    expect(lines[0]).toContain("fell through 2026-12-15 on Home inspection");
    expect(lines[0]).toContain("[offer id o2]");
    expect(lines[1]).toContain("Sam Lee");
    expect(lines[1]).toContain("Lost (Price)");
    expect(lines[1]).toContain("winning price $370,000");
    expect(out).not.toContain("1 Other St");
  });

  it("filters by client, result, side and year", async () => {
    const t = setup({ offers: rows() }).t;
    expect((await run(t, "searchOffers", { clientId: SAM })).split("\n")).toHaveLength(2);
    expect(await run(t, "searchOffers", { result: "lost" })).toContain("12 King St");
    expect((await run(t, "searchOffers", { side: "listing" })).split("\n")).toHaveLength(1);
    expect(await run(t, "searchOffers", { year: 2025 })).toContain("5 Elm St");
    expect(await run(t, "searchOffers", { year: 2024 })).toBe("No offers match.");
  });

  it("says so when the read fails", async () => {
    expect(await run(setup({}, { readError: ["offers"] }).t, "searchOffers", {})).toMatch(/Couldn't load your offers/);
  });
});

describe("getClientLookback and getOfferStats", () => {
  const offers = (): Row[] => [
    { id: "o1", user_id: USER, side: "buyer", client_id: SAM, property_address: "12 King St", offer_price: 350000, list_price: 360000, offer_date: "2026-03-01", result: "lost", lost_reason: "price", winning_price: 370000, conditions: [], competing_offers: 2, collapsed_on: null, collapse_condition: null },
    { id: "o2", user_id: USER, side: "buyer", client_id: SAM, property_address: "5 Elm St", offer_price: 380000, list_price: 385000, offer_date: "2026-03-20", result: "accepted", lost_reason: null, winning_price: null, conditions: [], competing_offers: null, collapsed_on: null, collapse_condition: null },
  ];

  it("returns the engine's buyer figures for the client", async () => {
    const t = setup({ offers: offers() }).t;
    const look = JSON.parse(await run(t, "getClientLookback", { clientId: SAM }));
    expect(look.buyer.offers).toMatchObject({ written: 2, accepted: 1, lost: 1, winRatePct: 50 });
    expect(look.buyer.offers.lostReasons).toEqual([{ reason: "price", count: 1 }]);
    expect(look.offersSaved).toBe(2);
    expect(look.sellers).toEqual([]);
  });

  it("returns the totals by year, one year or all", async () => {
    const t = setup({ offers: offers() }).t;
    const all = JSON.parse(await run(t, "getOfferStats", {}));
    const y2026 = all.years.find((y: { year: number }) => y.year === 2026);
    expect(y2026.buyerOffers).toMatchObject({ written: 2, accepted: 1, lost: 1, winRatePct: 50 });
    const one = JSON.parse(await run(t, "getOfferStats", { year: 2026 }));
    expect(one.years).toHaveLength(1);
    expect(await run(t, "getOfferStats", { year: 2019 })).toBe("Nothing is recorded for 2019.");
  });

  it("says so when a read fails", async () => {
    const t = setup({}, { readError: ["offers"] }).t;
    expect(await run(t, "getClientLookback", { clientId: SAM })).toMatch(/Couldn't load the look-back/);
    expect(await run(t, "getOfferStats", {})).toMatch(/Couldn't load the offer totals/);
  });
});

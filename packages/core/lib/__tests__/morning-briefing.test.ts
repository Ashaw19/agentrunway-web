/**
 * The morning briefing (2026-12-22). An AI wrote it from names, activity
 * scores and a count, and told Andrew to re-engage a neighbour and a friend
 * and to close first-stage buyers in nine days. It is now built from records:
 * every line a fact, every person with a reason, and nothing when there's
 * nothing. Names and addresses here are made up.
 */
import { describe, expect, it } from "vitest";
import { buildMorningBriefing, hasRealReason, reachOutReason, type MorningBriefingInput, type ReachOutCandidate } from "../morning-briefing";

const TODAY = "2026-12-22";
const client = (id: string, name: string, over: Partial<MorningBriefingInput["clients"][number]> = {}) =>
  ({ id, name, status: "cruising", last_contact_at: "2026-12-10T15:00:00Z", archived_at: null, imported_at: null, ...over });
const input = (over: Partial<MorningBriefingInput> = {}): MorningBriefingInput => ({
  today: TODAY, hour: 9, displayName: "Sam Example", clients: [], tasks: [], potentialDeals: [], pendingDeals: [],
  conditions: [], showings: [], appointments: [], reachOut: [], receivablesLine: null, ...over,
});
const candidate = (opportunity_type: string, context: Record<string, unknown> = {}, over: Partial<ReachOutCandidate> = {}): ReachOutCandidate =>
  ({ client_name: "Pat Lee", opportunity_type, trigger_date: TODAY, contact_channel: "call", context, ...over });

describe("nothing on record", () => {
  it("says so, and lists nothing", () => {
    expect(buildMorningBriefing(input())).toEqual({
      greeting: "Good morning, Sam. Nothing needs you today.", priorities: [], alerts: [], encouragement: "",
    });
  });

  it("the day that went wrong: contacts with recent activity and first-stage buyers give no lines", () => {
    const b = buildMorningBriefing(input({
      clients: [client("n", "Neighbour"), client("f", "Friend"), client("b", "Buyer", { status: "boarding" })],
      potentialDeals: [
        { address: "", client_name: "Buyer", stage: "lead", expected_close_date: "2026-12-28" },
        { address: "1 Oak St", client_name: "Buyer", stage: "conditional", expected_close_date: "2026-12-28" },
        { address: "", client_name: "Buyer", stage: "lead", expected_close_date: null },
      ],
      reachOut: [candidate("sphere_check_in", { days_since_contact: 200 }), candidate("idle_client", { months_idle: "20 months" })],
    }));
    expect(b.priorities).toEqual([]);
    expect(b.greeting).toContain("Nothing needs you today.");
  });
});

describe("reasons to reach out", () => {
  it("only a listed event is a reason; time passing or being in the database isn't", () => {
    for (const type of ["sphere_check_in", "idle_client", "past_client_check_in", "seasonal_yearend", "buyer_inventory_match",
      "educational_value_inactive", "pain_point_inactive", "contact_anniversary", "new_client_welcome", "constructor", "toString"]) {
      expect(reachOutReason(candidate(type, { days_quiet: 40, months_idle: "20 months" }), TODAY)).toBeNull();
    }
  });

  it("gives each person's reason from the record", () => {
    expect(reachOutReason(candidate("lead_going_quiet", { days_quiet: 16 }), TODAY))
      .toBe("you have them as an active client, and your last logged contact was 16 days ago.");
    expect(reachOutReason(candidate("scheduled_date_approaching", { scheduled_for: "2027-01-05", scheduled_phrase: "after the holidays" }), TODAY))
      .toBe('the date they gave you ("after the holidays") is Jan 5, 2027.');
    expect(reachOutReason(candidate("closing_anniversary", { anniversary_year: 1, address: "9 Elm St" }, { trigger_date: "2026-12-26" }), TODAY))
      .toBe("1 year since their deal closed at 9 Elm St, on Dec 26.");
    expect(reachOutReason(candidate("birthday", {}, { trigger_date: "2026-12-23" }), TODAY)).toBe("their birthday is tomorrow.");
    expect(reachOutReason(candidate("consent_lapsing", { lapses_on: "2026-12-30" }), TODAY)).toBe("your permission to email them ends Dec 30.");
    expect(reachOutReason(candidate("post_close_14", { close_date: "2026-12-08", address: "9 Elm St" }), TODAY))
      .toBe("their deal at 9 Elm St closed 14 days ago.");
  });

  it("leaves a person out when the fact behind the reason is missing, or the date is over a week away", () => {
    expect(reachOutReason(candidate("lead_going_quiet"), TODAY)).toBeNull();
    expect(reachOutReason(candidate("scheduled_date_approaching"), TODAY)).toBeNull();
    expect(reachOutReason(candidate("post_close_3"), TODAY)).toBeNull();
    expect(reachOutReason(candidate("birthday", {}, { trigger_date: "2026-12-30" }), TODAY)).toBeNull();
  });

  it("at most three people, after what's due, and never a filler", () => {
    const b = buildMorningBriefing(input({ reachOut: Array.from({ length: 5 }, () => candidate("lead_going_quiet", { days_quiet: 20 })) }));
    expect(b.priorities).toHaveLength(3);
    expect(b.greeting).toBe("Good morning, Sam. Nothing is due today. 3 people have a reason to hear from you.");
    expect(b.priorities[0]).toMatch(/^Call Pat Lee: you have them as an active client/);
  });

  it("says when the reasons couldn't be checked, rather than that there are none", () => {
    const b = buildMorningBriefing(input({ reachOut: null }));
    expect(b.greeting).toBe("Good morning, Sam. Nothing is due today.");
    expect(b.alerts).toHaveLength(1);
  });
});

describe("hasRealReason: who today's handful may list", () => {
  const listed = (type: string, context: Record<string, unknown> = {}, trigger_date = TODAY) =>
    hasRealReason({ opportunity_type: type, trigger_date, context }, TODAY);

  it("is the briefing's test, plus a condition date on their deal", () => {
    expect(listed("birthday", {}, "2026-12-23")).toBe(true);
    expect(listed("consent_lapsing", { lapses_on: "2026-12-30" })).toBe(true);
    expect(listed("lead_going_quiet", { days_quiet: 16 })).toBe(true);
    expect(listed("condition_firming", { condition_date: "2026-12-29" })).toBe(true);
    expect(listed("condition_firming")).toBe(false);
  });

  it("refuses time passing, a new contact's welcome and AI-read topics", () => {
    for (const type of ["idle_client", "past_client_check_in", "contact_anniversary", "multi_deal_milestone", "new_client_welcome",
      "pain_point_inactive", "seller_timing_hesitation", "seasonal_yearend", "sphere_check_in"]) {
      expect(listed(type, { months_idle: "45 months", last_deal: "2023-01-01", deal_count: 3 })).toBe(false);
    }
  });
});

describe("what's due", () => {
  it("lists closings, conditions, appointments, new leads and tasks as recorded", () => {
    const b = buildMorningBriefing(input({
      hour: 14,
      clients: [client("l", "New Lead", { status: "boarding", last_contact_at: null }), client("s", "Shown Buyer", { status: "boarding" })],
      tasks: [
        { title: "Send comps", due_date: TODAY, completed_at: null, client_id: null },
        { title: "Call lender", due_date: "2026-12-19", completed_at: null, client_id: null },
        { title: "Done one", due_date: TODAY, completed_at: "2026-12-22T12:00:00Z", client_id: null },
      ],
      potentialDeals: [{ address: "4 Firm Rd", client_name: "X", stage: "firm", expected_close_date: "2026-12-29" }],
      pendingDeals: [{ address: "4 Firm Rd", date: "2026-12-29" }],
      conditions: [{ address: "7 Bay St", condition_date: "2026-12-23", condition_status: null }, { address: "8 Bay St", condition_date: "2026-12-23", condition_status: "waived" }],
      showings: [{ client_id: "s", property_address: "12 King St", showing_date: TODAY }],
      appointments: [{ property_address: "3 Hill Rd", appointment_date: TODAY, status: "scheduled" }],
    }));
    expect(b.greeting).toBe("Good afternoon, Sam. Here's what's on record for today.");
    expect(b.priorities).toEqual([
      "Condition date tomorrow: 7 Bay St.",
      "Closing on Dec 29: 4 Firm Rd.",
      "Listing appointment today: 3 Hill Rd.",
      "Showing today with Shown Buyer: 12 King St.",
      "New lead, no contact logged yet: New Lead.",
      "Overdue since Dec 19: Call lender",
      "Due today: Send comps",
    ]);
  });

  it("a listing appointment that passed and still says scheduled is listed, from 3 days on", () => {
    const at = (appointment_date: string, status = "scheduled") => ({ property_address: "3 Hill Rd", appointment_date, status });
    expect(buildMorningBriefing(input({ appointments: [at("2026-12-01"), at("2026-12-20"), at("2026-12-01", "active")] })).priorities)
      .toEqual(["Listing appointment from Dec 1 still says scheduled: 3 Hill Rd."]);
  });

  it("a listing he's getting stays quiet until its go-live date passes", () => {
    const at = (go_live_date: string | null) => ({ property_address: "3 Hill Rd", appointment_date: "2026-11-20", status: "scheduled", go_live_date });
    expect(buildMorningBriefing(input({ appointments: [at("2027-01-31"), at(TODAY)] })).priorities).toEqual([]);
    expect(buildMorningBriefing(input({ appointments: [at("2026-12-21")] })).priorities)
      .toEqual(["Listing expected on the market by Dec 21, not marked active: 3 Hill Rd."]);
  });

  it("a lead with a Checklist item due isn't listed twice, and imported contacts aren't new leads", () => {
    const b = buildMorningBriefing(input({
      clients: [
        client("l", "New Lead", { status: "boarding", last_contact_at: null }),
        client("i", "Imported", { status: "boarding", last_contact_at: null, imported_at: "2026-01-01T00:00:00Z" }),
      ],
      tasks: [{ title: "Contact New Lead", due_date: TODAY, completed_at: null, client_id: "l" }],
    }));
    expect(b.priorities).toEqual(["Due today: Contact New Lead"]);
  });

  it("never words a potential deal as a deal, a score or a push", () => {
    const b = buildMorningBriefing(input({ reachOut: [candidate("lead_going_quiet", { days_quiet: 20, score: 45.88 })] }));
    expect(JSON.stringify(b)).not.toMatch(/score|hot contact|re-engage|momentum|pipeline|before December 31/i);
  });
});

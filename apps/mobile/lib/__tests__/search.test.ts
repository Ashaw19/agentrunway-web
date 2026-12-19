import { describe, expect, it } from "vitest";
import { SEARCH_LIMIT, searchAll, type SearchInput } from "../search";

const none: SearchInput = { clients: [], people: [], pipeline: [], opportunities: [], deals: [] };
const client = (id: string, name: string, phone = "") => ({ id, name, phone, email: "" }) as never;
const person = (id: string, name: string, phone = "") => ({ id, name, phone, role: "lawyer", company: null, email: null }) as never;
const deal = (id: string, date: string, address: string, client_name = "") => ({ id, date, address, client_name }) as never;

describe("searchAll", () => {
  it("finds nothing until something is typed", () => {
    expect(searchAll(none, "   ")).toBeNull();
  });

  it("finds people, listing appointments and referrals as well as clients and deals", () => {
    const r = searchAll({
      clients: [client("c", "Robin Sample")],
      people: [person("p", "Robin Lawyer")],
      pipeline: [{ id: "d", address: "1 Robin Way", client_name: "" } as never],
      opportunities: [{ id: "o", kind: "listing", title: "Robin Seller", address: "", referrer: "" } as never],
      deals: [deal("t", "2024-05-01", "9 Robin Lane")],
    }, "robin")!;
    expect([r.clients.total, r.people.total, r.potential.total, r.deals.total]).toEqual([1, 1, 2, 1]);
  });

  it("puts the newest deal first and lists a deal once", () => {
    const r = searchAll({ ...none, deals: [deal("old", "2023-01-02", "5 Elm St"), deal("new", "2026-03-04", "7 Elm St"), deal("old", "2023-01-02", "5 Elm St")] }, "elm")!;
    expect(r.deals.rows.map((d) => d.id)).toEqual(["new", "old"]);
  });

  it("reads a phone number however it is typed, and an address number is not a phone number", () => {
    const input = { ...none, clients: [client("c", "A", "(506) 555-0101")], people: [person("p", "B", "506.555.0101")] };
    for (const q of ["5065550101", "506 555 0101", "555-0101"]) {
      const r = searchAll(input, q)!;
      expect([r.clients.total, r.people.total]).toEqual([1, 1]);
    }
    expect(searchAll(input, "101 Main")!.clients.total).toBe(0);
  });

  it("puts a client whose name matches before one whose email does", () => {
    const r = searchAll({ ...none, clients: [{ id: "mail", name: "Jo", email: "ann@example.ca", phone: "" } as never, client("name", "Ann Sample")] }, "ann")!;
    expect(r.clients.rows.map((c) => c.id)).toEqual(["name", "mail"]);
  });

  it("says how many there are when it shows only the first ones", () => {
    const r = searchAll({ ...none, clients: Array.from({ length: SEARCH_LIMIT + 4 }, (_, i) => client(`c${i}`, `Sam ${i}`)) }, "sam")!;
    expect([r.clients.rows.length, r.clients.total]).toEqual([SEARCH_LIMIT, SEARCH_LIMIT + 4]);
  });
});

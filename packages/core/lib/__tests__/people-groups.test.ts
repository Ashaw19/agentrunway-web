import { describe, expect, it } from "vitest";
import { cleanLastNames, groupsOf, hasFamilyLastName, isClientPerson, lastNameOf, matchNames, outreachFits } from "../people-groups";

const family = { personal_circle: "family", status: "cruising" };
const friend = { personal_circle: "friend", status: "cruising" };
const both = { personal_circle: "family", is_client: true, status: "cruising" };
const unsorted = { personal_circle: null, is_client: false, status: "cruising" };

describe("groupsOf", () => {
  it("puts a relative who is a client on both lists", () => {
    expect(groupsOf(both, false)).toEqual(["family", "client"]);
    expect(groupsOf(family, true)).toEqual(["family", "client"]);
  });

  it("knows a client by the mark, a deal or an active stage", () => {
    expect(isClientPerson({ is_client: true }, false)).toBe(true);
    expect(isClientPerson(unsorted, true)).toBe(true);
    for (const status of ["boarding", "scheduled", "in_flight"]) expect(isClientPerson({ status }, false)).toBe(true);
    expect(isClientPerson(unsorted, false)).toBe(false);
  });

  it("leaves everyone else unsorted, a label it doesn't know included", () => {
    expect(groupsOf(unsorted, false)).toEqual(["unsorted"]);
    expect(groupsOf({ personal_circle: "neighbour" }, false)).toEqual(["unsorted"]);
  });
});

describe("outreachFits", () => {
  it("never welcomes anyone who isn't a client", () => {
    for (const type of ["new_client_welcome", "contact_anniversary"]) {
      expect(outreachFits(type, unsorted, false)).toBe(false);
      expect(outreachFits(type, friend, false)).toBe(false);
      expect(outreachFits(type, both, true)).toBe(false);
      expect(outreachFits(type, unsorted, true)).toBe(true);
    }
  });

  it("keeps real estate outreach away from family and friends", () => {
    for (const type of ["seasonal_spring", "closing_anniversary", "review_request", "consent_lapsing", "mortgage_renewal_due"]) {
      expect(outreachFits(type, family, false)).toBe(false);
    }
    expect(outreachFits("birthday", friend, false)).toBe(true);
  });

  it("keeps a relative's client work, without the generic messages", () => {
    expect(outreachFits("closing_anniversary", both, true)).toBe(true);
    expect(outreachFits("condition_firming", both, true)).toBe(true);
    expect(outreachFits("seasonal_spring", both, true)).toBe(false);
  });

  it("changes nothing else for a client or someone not sorted yet", () => {
    expect(outreachFits("seasonal_spring", unsorted, false)).toBe(true);
    expect(outreachFits("seasonal_spring", unsorted, true)).toBe(true);
  });
});

describe("just someone the agent knows", () => {
  const known = { personal_circle: "acquaintance", is_client: false, status: "cruising" };
  it("is a group of its own, and nothing is suggested for them", () => {
    expect(groupsOf(known, false)).toEqual(["known"]);
    for (const type of ["birthday", "seasonal_spring", "new_client_welcome", "personal_check_in", "sphere_check_in"]) {
      expect(outreachFits(type, known, false)).toBe(false);
    }
  });

  it("becomes a client with the mark, a deal or an active stage", () => {
    expect(groupsOf({ ...known, is_client: true }, false)).toEqual(["client"]);
    expect(groupsOf(known, true)).toEqual(["client"]);
    expect(groupsOf({ ...known, status: "boarding" }, false)).toEqual(["client"]);
    expect(outreachFits("closing_anniversary", known, true)).toBe(true);
  });
});

describe("last names", () => {
  it("reads the last name on file, else the last word", () => {
    expect(lastNameOf({ name: "Ann Example", last_name: null })).toBe("Example");
    expect(lastNameOf({ name: "Ann Example", last_name: "Sample" })).toBe("Sample");
    expect(lastNameOf({ name: "Ann", last_name: "" })).toBeNull();
  });

  it("matches the whole name in any capitals, never part of one", () => {
    expect(hasFamilyLastName({ name: "ann EXAMPLE" }, ["Example"])).toBe(true);
    expect(hasFamilyLastName({ name: "Ann Exampleson" }, ["Example"])).toBe(false);
    expect(hasFamilyLastName({ name: "Example Smith" }, ["Example"])).toBe(false);
  });

  it("saves each once, trimmed", () => {
    expect(cleanLastNames([" Example ", "example", "", "Van  Dyke"])).toEqual(["Example", "Van Dyke"]);
  });
});

describe("matchNames", () => {
  const people = [{ id: "1", name: "Zo\u00e9 O'Example" }, { id: "2", name: "Pat Sample" }, { id: "3", name: "Pat Sample" }];
  it("finds a whole name, and guesses at nothing", () => {
    expect(matchNames(["zoe o'example", "Pat Sample", "Zo\u00e9"], people)).toEqual({ ids: ["1"], unknown: ["Zo\u00e9"], several: ["Pat Sample"] });
  });
});

/**
 * Flight Crew describes Scan, the briefing and the people labels as they have
 * been since 2026-12-22 (#475 to #484). The playbook still said idle past
 * clients fill Scan's empty slots, and listed rate and listing reminders that
 * nothing in the app makes.
 */
import { describe, expect, it } from "vitest";
import { KNOWLEDGE_BASE } from "@/lib/knowledge-base";
import { classifyTopic } from "../troubleshooting-classifier";
import { getPlaybook } from "../troubleshooting-playbooks";

describe("playbooks: only people with a real reason", () => {
  it("Scan has no filler, and no rate or listing-match reminders", () => {
    const fc = getPlaybook("flight-control");
    expect(fc).not.toMatch(/fill the remaining slots/);
    expect(fc).toContain("There is no minimum");
    expect(fc).not.toMatch(/New Listing Match|Interest Rate Relevance/);
    expect(KNOWLEDGE_BASE).not.toMatch(/rate-relevance|listing-match/);
  });

  it("the CRM briefing list is on the web only", () => {
    expect(getPlaybook("crm")).not.toContain("Today's Focus");
    expect(KNOWLEDGE_BASE).not.toContain("Today's Focus");
  });

  it("a couple gets one hello", () => {
    expect(getPlaybook("flight-control")).toContain("one hello between them");
    expect(KNOWLEDGE_BASE).toContain("one hello between them");
  });
});

describe("classifyTopic: the 2026-12-22 screens", () => {
  it.each([
    ["how does sort people work", "crm"],
    ["what does someone i know mean", "crm"],
    ["why is today's handful so short", "flight-control"],
    ["why does it say nobody to reach out to", "flight-control"],
    ["where do I set expected on the market by", "pipeline"],
  ])("%s", (message, topic) => {
    expect(classifyTopic(message)).toBe(topic);
  });
});

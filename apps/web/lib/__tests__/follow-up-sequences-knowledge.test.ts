/**
 * Flight Crew describes follow-ups as the app makes them. Until 2026-12-24 the
 * Flight Control playbook described a 12-month post-close sequence and a
 * re-engagement sequence that nothing starts, and said Agent Runway doesn't
 * record express consent (it has since 2026-10-18).
 */
import { describe, expect, it } from "vitest";
import { POST_CLOSE_OPPORTUNITY_CONFIGS } from "@agent-runway/core/engines/nurture-engine";
import { classifyTopic } from "../troubleshooting-classifier";
import { getPlaybook } from "../troubleshooting-playbooks";

const playbook = getPlaybook("flight-control") ?? "";

describe("playbook: follow-ups after a closing", () => {
  it("gives the detector's own days", () => {
    for (const { days } of POST_CLOSE_OPPORTUNITY_CONFIGS) {
      expect(playbook).toMatch(new RegExp(`\\b${days}\\b[^\\n]*(days|after closing)`));
    }
  });

  it("doesn't describe the unwired templates as running", () => {
    expect(playbook).not.toMatch(/Move-iversary|Soft Reconnect|two automated nurture/);
    expect(playbook).toContain("There is no built-in 12-month post-close sequence");
  });
});

describe("playbook: express consent", () => {
  it("never says Agent Runway doesn't record it", () => {
    expect(playbook).not.toMatch(/(doesn't|does not) record express/);
    expect(playbook).toContain("Record consent");
  });
});

describe("classifyTopic: follow-up sequences", () => {
  it.each(["why didn't the nurture sequence run", "where is the post close sequence"])("%s", (message) => {
    expect(classifyTopic(message)).toBe("flight-control");
  });
});

/** undoSequence and runUndoSequence. Made-up data only. */
import { describe, expect, it, vi } from "vitest";
import { partialUndoMessage, runUndoSequence, undoSequence } from "../morning-list-undo";
import type { MorningEmailEntry } from "../morning-list-types";

const entry = (undoParts: string[]): MorningEmailEntry => ({
  graphId: "g1", who: "Pat Example", subject: "Hello", receivedAt: "2026-12-10T12:00:00.000Z",
  lines: [], replyDrafted: false, taxRelated: false, undoParts,
});

describe("undoSequence", () => {
  it("returns the ids in order, as a copy", () => {
    const e = entry(["a", "b", "c"]);
    const ids = undoSequence(e);
    expect(ids).toEqual(["a", "b", "c"]);
    ids.pop();
    expect(e.undoParts).toHaveLength(3);
  });
});

describe("runUndoSequence", () => {
  it("runs every id in order and returns ok with no message", async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, status: "undone", message: "Undone." });
    expect(await runUndoSequence(["a", "b"], post)).toEqual({ ok: true, done: 2, message: null });
    expect(post.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
  });

  it("treats already undone as fine", async () => {
    const post = vi.fn().mockResolvedValueOnce({ ok: true, status: "already", message: "x" })
      .mockResolvedValueOnce({ ok: true, status: "undone", message: "y" });
    expect(await runUndoSequence(["a", "b"], post)).toEqual({ ok: true, done: 2, message: null });
  });

  it("stops at the first refusal and says how far it got", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: "undone", message: "ok" })
      .mockResolvedValueOnce({ ok: false, status: "refused", message: "The deal changed since." });
    expect(await runUndoSequence(["a", "b", "c"], post)).toEqual({
      ok: false, done: 1, message: "Undid 1 of 3 changes from this email. Stopped: The deal changed since.",
    });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("drops the refusal's 'Nothing was undone' lead-in once some changes were undone", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: "undone", message: "ok" })
      .mockResolvedValueOnce({ ok: true, status: "undone", message: "ok" })
      .mockResolvedValueOnce({ ok: false, status: "refused", message: "Nothing was undone: the client has a deal or consent on record now, so Agent Runway won't delete it." });
    expect((await runUndoSequence(["a", "b", "c"], post)).message).toBe(
      "Undid 2 of 3 changes from this email. Stopped: the client has a deal or consent on record now, so Agent Runway won't delete it.",
    );
  });

  it("keeps the refusal as it is when nothing was undone", async () => {
    const post = vi.fn().mockResolvedValueOnce({ ok: false, status: "refused", message: "Nothing was undone: the deal changed since." });
    expect(await runUndoSequence(["a", "b"], post)).toEqual({ ok: false, done: 0, message: "Nothing was undone: the deal changed since." });
  });

  it("stops with a plain message when a request throws", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: "undone", message: "ok" })
      .mockRejectedValueOnce(new Error("network down"));
    expect(await runUndoSequence(["a", "b", "c"], post)).toEqual({
      ok: false, done: 1, message: "Undid 1 of 3 changes from this email. Stopped: Couldn't undo that. Try again.",
    });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("partialUndoMessage: strips the lead-in and any punctuation after it; no reason, no Stopped", () => {
    expect(partialUndoMessage(1, 2, "Nothing was undone. The note changed.")).toBe("Undid 1 of 2 changes from this email. Stopped: The note changed.");
    expect(partialUndoMessage(1, 2, "Nothing was undone")).toBe("Undid 1 of 2 changes from this email.");
    expect(partialUndoMessage(3, 4, "")).toBe("Undid 3 of 4 changes from this email.");
    expect(partialUndoMessage(1, 2, "Nothing was undone: x")).not.toMatch(/[–—]/);
  });

  it("an empty list is ok", async () => {
    expect(await runUndoSequence([], vi.fn())).toEqual({ ok: true, done: 0, message: null });
  });
});

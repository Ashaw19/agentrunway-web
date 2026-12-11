/**
 * The morning list's strings on the phone briefing (profile.json
 * `morningList`), in English and French Canadian only (GUARDED_LOCALES,
 * decided 2026-10-20; the other eight languages show the English).
 * What this holds, for en and fr-CA:
 *   - every key the screen reads is there, a non-empty string, and fr-CA has
 *     exactly en's keys
 *   - no em dash or en dash
 *   - fr-CA is not a copy of the English, and has none of the words that read
 *     as advice (devriez, doit, recommandons and the like)
 *   - the other eight languages carry no `morningList` (they fall back to en)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GUARDED_LOCALES, SHIPPED_LOCALES } from "./guarded-locales";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const I18N_MOBILE = path.resolve(HERE, "../../../../packages/i18n/mobile");

/** Every key the briefing's morning list section reads. */
const KEYS = [
  "title", "needsAnswer", "business", "personal", "always", "dismiss", "whatIDid",
  "replyDrafted", "taxRelated", "undo", "undoConfirm", "cancel", "done", "empty",
  "truncated", "answered", "answeredDuplicate", "answeredUndone", "answeredNoTotal",
  "undoFailed", "answerFailed", "dismissFailed", "doneFailed", "markedDone",
  "mayBeInAR", "addAnyway", "confirmTitle", "yes", "no", "contactTrusted", "contactDeclined", "alreadyCounted", "answeredCounted",
] as const;

const ADVICE_FR = /\b(?:devriez|devrait|devez|doit|doivent|recommand\w*|conseill\w*)\b/i;

function morningList(locale: string): Record<string, unknown> | undefined {
  const tree = JSON.parse(readFileSync(path.join(I18N_MOBILE, locale, "profile.json"), "utf8")) as Record<string, unknown>;
  return tree.morningList as Record<string, unknown> | undefined;
}

describe("morningList strings", () => {
  for (const locale of GUARDED_LOCALES) {
    it(`${locale} has every key, non-empty, with no dashes`, () => {
      const strings = morningList(locale);
      expect(strings).toBeDefined();
      expect(Object.keys(strings ?? {}).sort()).toEqual([...KEYS].sort());
      for (const key of KEYS) {
        const value = strings?.[key];
        expect(typeof value, `${locale} morningList.${key}`).toBe("string");
        expect((value as string).trim().length, `${locale} morningList.${key}`).toBeGreaterThan(0);
        expect(value as string, `${locale} morningList.${key}`).not.toMatch(/[–—]/);
      }
    });
  }

  it("fr-CA is French, not the English copied, and gives no advice", () => {
    const en = morningList("en") ?? {};
    const fr = morningList("fr-CA") ?? {};
    for (const key of KEYS) {
      expect(String(fr[key]).toLowerCase(), `fr-CA morningList.${key}`).not.toBe(String(en[key]).toLowerCase());
      expect(String(fr[key]), `fr-CA morningList.${key}`).not.toMatch(ADVICE_FR);
    }
  });

  it("words the answers, the confirm and Done as decided", () => {
    const en = morningList("en") ?? {};
    const fr = morningList("fr-CA") ?? {};
    expect(en.answeredDuplicate).toBe("Answered. No expense added: it matches one already in Agent Runway.");
    expect(en.answeredUndone).toBe("Answered. No expense added: you undid it earlier.");
    expect(en.answeredNoTotal).toBe("Answered. Add the expense by hand: Agent Runway couldn't read the total.");
    expect(en.mayBeInAR).toBe("This may already be in Agent Runway: {{reason}}. Add it anyway?");
    expect(fr.mayBeInAR).toContain("{{reason}}");
    expect(en.addAnyway).toBe("Add anyway");
    expect(en.markedDone).toBe("Marked done.");
    expect(fr.addAnyway).toBe("Ajouter quand même");
    // The confirm's way back, and the undo, in fr-CA.
    expect(fr.cancel).toBe("Retour");
    expect(fr.undo).toBe("Défaire");
    // fr-CA says défaire wherever the button does.
    expect(String(fr.undoFailed)).toMatch(/défaire/i);
    expect(String(fr.answeredUndone)).toMatch(/défait/i);
    expect(en.confirmTitle).toBe("Add this expense?");
    expect(fr.confirmTitle).toBe("Ajouter cette dépense?");
  });

  it("leaves the other eight languages alone", () => {
    for (const locale of SHIPPED_LOCALES.filter((l) => !(GUARDED_LOCALES as readonly string[]).includes(l))) {
      expect(morningList(locale), locale).toBeUndefined();
    }
  });
});

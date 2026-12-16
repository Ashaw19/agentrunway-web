/**
 * Your own picture on the phone is the saved profile photo
 * (user_settings.avatar_url), the one the website's top bar shows, with your
 * initials only when none is saved. Both places it appears pass it through.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = (file: string) => readFileSync(path.resolve(HERE, "../..", file), "utf8");

describe("your profile photo on the phone", () => {
  it("the button at the top of Today shows it", () => {
    expect(source("components/nav/YouButton.tsx")).toMatch(/<Avatar[^>]*imageUrl=\{imageUrl\}/);
    expect(source("app/(app)/(tabs)/index.tsx")).toMatch(/<YouButton[^>]*imageUrl=\{settings\?\.avatar_url\}/);
  });

  it("the You page shows it", () => {
    expect(source("app/(app)/profile/index.tsx")).toMatch(/<Avatar name=\{displayName\}[^>]*imageUrl=\{settings\?\.avatar_url\}/);
  });
});

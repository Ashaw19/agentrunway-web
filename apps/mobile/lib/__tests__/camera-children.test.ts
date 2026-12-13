/**
 * expo-camera's CameraView takes no children since SDK 55: its preview is
 * drawn over them, so a shutter button inside it can't be seen (the receipt
 * camera lost its shutter after the SDK 58 upgrade). Controls sit beside it.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "__tests__" || name === "ios" || name === "android") return [];
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.tsx$/.test(name) ? [full] : [];
  });
}

describe("CameraView", () => {
  it("is never given children anywhere in the phone app", () => {
    const offenders = ["app", "components", "lib"]
      .flatMap((d) => files(path.join(ROOT, d)))
      .filter((f) => /<CameraView\b[^>]*[^/]>/.test(readFileSync(f, "utf8").replace(/\s+/g, " ")));
    expect(offenders.map((f) => path.relative(ROOT, f))).toEqual([]);
  });
});

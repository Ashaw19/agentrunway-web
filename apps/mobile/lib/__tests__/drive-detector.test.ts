/**
 * The iPhone recorder's rules (when a drive starts and ends, how far it was,
 * which showing it ended at) are Swift, so they run as Swift: this compiles
 * modules/drive-tracker/tests/main.swift and runs its made-up drives. Skipped
 * where there is no Swift compiler (Linux CI).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../modules/drive-tracker");
const hasSwift = platform() === "darwin" && spawnSync("swiftc", ["--version"]).status === 0;

describe.skipIf(!hasSwift)("drive detector (Swift)", () => {
  it("passes its made-up drives", { timeout: 180_000 }, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "drives-"));
    try {
      const out = path.join(dir, "tests");
      const files = ["ios/DriveDetector.swift", "ios/ShowingMatch.swift", "tests/main.swift"].map((f) => path.join(MODULE, f));
      execFileSync("swiftc", ["-o", out, ...files], { stdio: "pipe" });
      expect(execFileSync(out, { encoding: "utf8" })).toContain("ALL PASSED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

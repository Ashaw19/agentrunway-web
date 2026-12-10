import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { MS_SCOPES } from "../microsoft/oauth-config";

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "__tests__" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("Microsoft scopes", () => {
  it("grants read and draft access but never send", () => {
    const scopes = MS_SCOPES.split(" ");
    expect(scopes).toContain("Mail.ReadWrite");
    expect(scopes).toContain("Calendars.ReadWrite");
    expect(scopes).toContain("offline_access");
    expect(scopes).toContain("User.Read");
    expect(scopes).not.toContain("Mail.Send");
    expect(scopes).not.toContain("Mail.Send.Shared");
  });

  it("has no Graph send call anywhere in app or lib source", () => {
    const root = path.resolve(__dirname, "../..");
    const files = [
      ...walk(path.join(root, "lib")),
      ...walk(path.join(root, "app")),
    ];
    const sendMail = /\/me\/sendMail/;
    const messageSend = /graph\.microsoft\.com\/v1\.0\/me\/messages\/[^\s"'`]*\/send\b/;
    const offenders = files.filter((f) => {
      const src = fs.readFileSync(f, "utf8");
      return sendMail.test(src) || messageSend.test(src);
    });
    expect(offenders).toEqual([]);
  });
});

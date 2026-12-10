/**
 * Migration 00195: deal files, deal documents, people I work with.
 *
 * Reads the migration text and checks the parts that keep deal documents
 * safe: RLS on all four tables, a private bucket, and no DELETE policy on
 * deal_documents or on the deal-documents bucket (retention is at least
 * seven years after the trade). The only path that removes a deal_documents
 * row is fn_link_deal_file_to_transaction, which drops duplicate-sha rows
 * when two deal files merge.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.resolve(
  HERE,
  "../../supabase/migrations/00195_deal_files_documents_people.sql",
);

function sql(): string {
  return readFileSync(FILE, "utf8");
}

/** Migration text without -- comments, lower-cased, whitespace collapsed. */
function code(): string {
  return sql()
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Every CREATE POLICY statement, one string each. */
function policies(): string[] {
  return code().match(/create policy [^;]*;/g) ?? [];
}

describe("migration 00195 deal files", () => {
  it("creates the four tables", () => {
    const c = code();
    for (const t of ["deal_files", "deal_documents", "work_contacts", "deal_parties"]) {
      expect(c).toContain(`create table if not exists public.${t}`);
    }
  });

  it("enables row level security on all four tables", () => {
    const matches = code().match(/enable row level security/g) ?? [];
    expect(matches.length).toBe(4);
  });

  it("creates the deal-documents bucket as private", () => {
    const c = code();
    expect(c).toMatch(/'deal-documents', 'deal-documents', false/);
    expect(c).toContain("'image/heic'");
    expect(c).toContain("52428800");
  });

  it("has no DELETE policy on deal_documents", () => {
    const offenders = policies().filter(
      (p) => / on public\.deal_documents /.test(p) && /for delete/.test(p),
    );
    expect(offenders).toEqual([]);
  });

  it("has no DELETE policy on deal_files", () => {
    const offenders = policies().filter(
      (p) => / on public\.deal_files /.test(p) && /for delete/.test(p),
    );
    expect(offenders).toEqual([]);
  });

  it("has no DELETE policy on storage.objects for deal-documents", () => {
    const offenders = policies().filter(
      (p) => /on storage\.objects/.test(p) && /for delete/.test(p),
    );
    expect(offenders).toEqual([]);
    const bucketPolicies = policies().filter((p) => p.includes("'deal-documents'"));
    expect(bucketPolicies.length).toBe(2);
  });

  it("lets the agent remove a work contact or a deal party", () => {
    const p = policies();
    expect(p.some((s) => / on public\.work_contacts /.test(s) && /for delete/.test(s))).toBe(true);
    expect(p.some((s) => / on public\.deal_parties /.test(s) && /for delete/.test(s))).toBe(true);
  });

  it("keeps one file per deal and one copy of each document", () => {
    const c = code();
    expect(c).toMatch(/on public\.deal_files \(user_id, pipeline_deal_id\) where pipeline_deal_id is not null/);
    expect(c).toMatch(/on public\.deal_files \(user_id, transaction_id\) where transaction_id is not null/);
    expect(c).toMatch(/unique \(deal_file_id, content_sha256\)/);
    expect(c).toMatch(/unique \(deal_file_id, work_contact_id, role\)/);
  });

  describe("fn_link_deal_file_to_transaction", () => {
    function fnBody(): string {
      const c = code();
      const start = c.indexOf("create or replace function public.fn_link_deal_file_to_transaction");
      expect(start).toBeGreaterThanOrEqual(0);
      const end = c.indexOf("$$;", start);
      return c.slice(start, end);
    }

    it("exists as a security definer with a pinned search_path", () => {
      const body = fnBody();
      expect(body).toContain("p_pipeline_deal_id uuid, p_transaction_id uuid");
      expect(body).toContain("returns uuid");
      expect(body).toContain("security definer");
      expect(body).toContain("set search_path = public");
    });

    it("checks that the caller owns both deals", () => {
      const body = fnBody();
      expect(body).toContain("auth.uid()");
      expect(body).toMatch(/from public\.pipeline_deals .*user_id = v_uid/);
      expect(body).toMatch(/from public\.transactions .*user_id = v_uid/);
      expect(body).toContain("raise exception");
    });

    it("locks the deal files and never touches storage", () => {
      const body = fnBody();
      expect(body).toContain("for update");
      expect(body).not.toContain("storage.");
    });

    it("is granted to authenticated only", () => {
      const c = code();
      expect(c).toContain(
        "revoke all on function public.fn_link_deal_file_to_transaction(uuid, uuid) from public, anon",
      );
      expect(c).toContain(
        "grant execute on function public.fn_link_deal_file_to_transaction(uuid, uuid) to authenticated",
      );
    });
  });
});

describe("migration 00196 deal file grants", () => {
  const FILE_196 = path.resolve(
    HERE,
    "../../supabase/migrations/00196_deal_files_grants_tighten.sql",
  );

  it("takes DELETE and TRUNCATE off the two retained tables", () => {
    const c = readFileSync(FILE_196, "utf8").toLowerCase().replace(/\s+/g, " ");
    for (const t of ["deal_files", "deal_documents"]) {
      expect(c).toMatch(new RegExp(`revoke delete, truncate[^;]* on public\\.${t} from service_role`));
    }
    for (const t of ["work_contacts", "deal_parties"]) {
      expect(c).toMatch(new RegExp(`revoke truncate[^;]* on public\\.${t} from authenticated`));
    }
  });
});

describe("migration 00197 deal files outlive their deals", () => {
  it("drops the at-least-one-deal check so deleting a deal never fails", () => {
    const c = readFileSync(
      path.resolve(HERE, "../../supabase/migrations/00197_deal_files_allow_orphan.sql"),
      "utf8",
    ).toLowerCase().replace(/\s+/g, " ");
    expect(c).toContain("alter table public.deal_files drop constraint if exists deal_files_has_deal");
  });

  it("keeps on delete set null on both deal references (00195)", () => {
    const c = code();
    expect(c).toMatch(/pipeline_deal_id uuid null references public\.pipeline_deals\(id\) on delete set null/);
    expect(c).toMatch(/transaction_id uuid null references public\.transactions\(id\) on delete set null/);
  });
});

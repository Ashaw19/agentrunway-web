import Link from "next/link";
import { Building2, Lock } from "lucide-react";
import { fmtCurrency } from "@/lib/formatters";
import { ORG_TYPE_LABELS } from "@/lib/types/organizations";
import type {
  Organization,
  OrgAgentPerformance,
  OrgTeamAverages,
} from "@/lib/types/organizations";

interface Props {
  org: Pick<Organization, "name" | "type">;
  own: OrgAgentPerformance | null;
  averages: OrgTeamAverages | null;
}

/**
 * The team page for a member who isn't a leader: their own figures beside
 * anonymous team averages. No teammate's name or figure reaches this page.
 */
export function OrgMemberView({ org, own, averages }: Props) {
  const rows: { label: string; mine: string; team: string | null }[] = [
    {
      label: "Closed GCI this year",
      mine: fmtCurrency(Number(own?.ytd_gci ?? 0)),
      team: averages?.avg_ytd_gci != null ? fmtCurrency(Number(averages.avg_ytd_gci)) : null,
    },
    {
      label: "Closed deals this year",
      mine: String(own?.deal_count ?? 0),
      team: averages?.avg_deal_count != null ? String(Number(averages.avg_deal_count)) : null,
    },
    {
      label: "Potential deals",
      mine: String(own?.pipeline_count ?? 0),
      team: averages?.avg_pipeline_count != null ? String(Number(averages.avg_pipeline_count)) : null,
    },
    {
      label: "Estimated commission on potential deals",
      mine: fmtCurrency(Number(own?.pipeline_value ?? 0)),
      team: averages?.avg_pipeline_value != null ? fmtCurrency(Number(averages.avg_pipeline_value)) : null,
    },
  ];

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <div className="flex items-center gap-3 mb-1">
          <Building2 className="h-6 w-6 text-slate-400" />
          <h1 className="text-2xl font-bold tracking-tight">{org.name}</h1>
          <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
            {ORG_TYPE_LABELS[org.type]}
          </span>
        </div>
        <p className="text-sm text-muted-foreground">
          Your figures beside the average of your teammates
          {averages ? ` (${averages.member_count} members, including you)` : ""}
        </p>
      </div>

      <div className="rounded-xl border bg-card overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b bg-muted/30 text-xs text-muted-foreground">
              <th className="px-5 py-3 text-left font-medium">Figure</th>
              <th className="px-5 py-3 text-right font-medium">You</th>
              <th className="px-5 py-3 text-right font-medium">Teammates&apos; average</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className="border-b last:border-b-0">
                <td className="px-5 py-3">{row.label}</td>
                <td className="px-5 py-3 text-right font-medium tabular-nums">{row.mine}</td>
                <td className="px-5 py-3 text-right tabular-nums text-muted-foreground">
                  {row.team ?? "Not shown yet"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="text-xs text-muted-foreground leading-relaxed">
        An average leaves your own figures out, and is shown once at least three
        teammates have a figure to average. Dollar averages are rounded to the
        nearest $5,000, and the others to the nearest half. Only the
        team&apos;s leaders can see individual members&apos; figures.
      </p>

      <Link
        href="/consent"
        className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
      >
        <Lock className="h-3.5 w-3.5" />
        See what your leaders can see about you
      </Link>
    </div>
  );
}

"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Lock,
  Shield,
  Eye,
  EyeOff,
  LogOut,
  Loader2,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import {
  updateConsent,
  leaveOrganization,
} from "@/lib/actions/org-actions";
import type {
  Organization,
  OrganizationMember,
  DataSharingTier,
  SharingLine,
} from "@/lib/types/organizations";
import {
  ORG_TYPE_LABELS,
  ORG_MEMBER_ROLE_LABELS,
  CURRENT_CONSENT_VERSION,
  TEAM_SHARING_DISCLOSURE,
} from "@/lib/types/organizations";

interface MembershipWithOrg {
  membership: OrganizationMember;
  org: Organization;
}

interface Props {
  memberships: MembershipWithOrg[];
}

function SharedList({ lines }: { lines: readonly SharingLine[] }) {
  return (
    <ul className="mt-2 space-y-1 text-xs text-muted-foreground list-disc pl-4">
      {lines.map((line) => (
        <li key={line.text}>{line.text}</li>
      ))}
    </ul>
  );
}

export function ConsentContent({ memberships: initialMemberships }: Props) {
  const router = useRouter();
  const [memberships, setMemberships] = useState(initialMemberships);
  const [saving, setSaving] = useState<string | null>(null);

  async function handleTierChange(orgId: string, tier: DataSharingTier) {
    // Track if this is a first-time activation (pending → active)
    const wasPending = memberships.find(
      (m) => m.membership.org_id === orgId,
    )?.membership.status === "pending";

    setSaving(orgId);
    const { data, error } = await updateConsent(orgId, tier);
    if (error) {
      toast.error(error);
    } else if (data) {
      setMemberships((prev) =>
        prev.map((m) =>
          m.membership.org_id === orgId
            ? { ...m, membership: { ...m.membership, ...data } }
            : m,
        ),
      );
      if (wasPending) {
        toast.success("You're all set! Redirecting to your dashboard…");
        setSaving(null);
        router.push("/dashboard");
        return;
      }
      toast.success(
        tier === "tier2"
          ? "Extended sharing is on"
          : "Basic sharing is on",
      );
      router.refresh();
    }
    setSaving(null);
  }

  async function handleLeave(orgId: string, orgName: string) {
    if (
      !confirm(
        `Leave ${orgName}? Your data will immediately become invisible to the organization. This cannot be undone.`,
      )
    )
      return;

    setSaving(orgId);
    const { error } = await leaveOrganization(orgId);
    if (error) {
      toast.error(error);
    } else {
      setMemberships((prev) =>
        prev.filter((m) => m.membership.org_id !== orgId),
      );
      toast.success(`Left ${orgName}`);
      router.refresh();
    }
    setSaving(null);
  }

  return (
    <div className="space-y-6 max-w-2xl">
      {/* Header */}
      <div>
        <div className="flex items-center gap-3 mb-1">
          <Lock className="h-6 w-6 text-orange-500" />
          <h1 className="text-2xl font-bold tracking-tight">
            My Consent
          </h1>
        </div>
        <p className="text-sm text-muted-foreground">
          What your team can see about you, and your choice of sharing level
        </p>
      </div>

      {memberships.map(({ membership, org }) => (
        <div key={membership.id} className="rounded-xl border bg-card">
          {/* Org Header */}
          <div className="flex items-center justify-between px-5 py-4 border-b">
            <div>
              <h3 className="text-base font-semibold">{org.name}</h3>
              <p className="text-xs text-muted-foreground">
                {ORG_TYPE_LABELS[org.type]} · {ORG_MEMBER_ROLE_LABELS[membership.role]}
                {membership.status === "pending" && (
                  <span className="ml-2 text-amber-500 font-medium">
                    Pending consent
                  </span>
                )}
              </p>
            </div>
            <Shield className="h-5 w-5 text-muted-foreground/40" />
          </div>

          {/* Consent Level */}
          <div className="px-5 py-4 space-y-4">
            <p className="text-xs text-muted-foreground leading-relaxed">
              <strong>Who sees your figures:</strong> the leaders of {org.name},
              meaning the owner, admins and team leaders. Other teammates see
              only anonymous team averages, and only when at least three other
              members have a figure to average.
            </p>

            {/* Tier 1 — Basic */}
            <label
              className={`flex items-start gap-4 p-4 rounded-lg border cursor-pointer transition-colors ${
                membership.data_sharing_tier === "tier1"
                  ? "border-orange-500/50 bg-orange-500/5"
                  : "border-border hover:bg-muted/30"
              }`}
            >
              <input
                type="radio"
                name={`tier-${membership.id}`}
                checked={membership.data_sharing_tier === "tier1"}
                onChange={() => handleTierChange(org.id, "tier1")}
                disabled={saving === org.id}
                className="mt-1"
              />
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <EyeOff className="h-4 w-4 text-muted-foreground" />
                  <p className="text-sm font-medium">Basic Sharing (Tier 1)</p>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  The minimum for being on the team. Leaders can see:
                </p>
                <SharedList lines={TEAM_SHARING_DISCLOSURE.basic} />
              </div>
            </label>

            {/* Tier 2 — Extended */}
            <label
              className={`flex items-start gap-4 p-4 rounded-lg border cursor-pointer transition-colors ${
                membership.data_sharing_tier === "tier2"
                  ? "border-orange-500/50 bg-orange-500/5"
                  : "border-border hover:bg-muted/30"
              }`}
            >
              <input
                type="radio"
                name={`tier-${membership.id}`}
                checked={membership.data_sharing_tier === "tier2"}
                onChange={() => handleTierChange(org.id, "tier2")}
                disabled={saving === org.id}
                className="mt-1"
              />
              <div className="flex-1">
                <div className="flex items-center gap-2">
                  <Eye className="h-4 w-4 text-emerald-500" />
                  <p className="text-sm font-medium">
                    Extended Sharing (Tier 2)
                  </p>
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  Optional. Everything in Basic, plus:
                </p>
                <SharedList lines={TEAM_SHARING_DISCLOSURE.extended} />
              </div>
            </label>

            {/* Basic is already selected for someone who was invited, and
                picking a selected option does nothing, so agreeing to it needs
                its own button. Same when the list changed since they agreed. */}
            {membership.role !== "owner" &&
              (membership.status === "pending" ||
                (membership.consent_version ?? 0) < CURRENT_CONSENT_VERSION) && (
                <div className="rounded-lg border border-orange-500/30 bg-orange-500/5 p-4 space-y-3">
                  <p className="text-xs text-muted-foreground">
                    {membership.status === "pending"
                      ? `Nothing is shared with ${org.name} until you agree.`
                      : "This list has changed since you last agreed to it. It now names every figure leaders can see. Leaders can see the figures on this list whether or not you agree again."}
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      handleTierChange(org.id, membership.data_sharing_tier)
                    }
                    disabled={saving === org.id}
                    className="rounded-lg bg-orange-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-600 transition-colors disabled:opacity-50"
                  >
                    {membership.status === "pending"
                      ? "Agree and join with Basic Sharing"
                      : "Agree to the current list"}
                  </button>
                </div>
              )}

            {saving === org.id && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                Saving...
              </div>
            )}

            {/* Never shared */}
            <div className="rounded-lg bg-muted/30 p-4">
              <p className="text-xs font-semibold mb-1.5 flex items-center gap-1.5">
                <AlertTriangle className="h-3 w-3 text-amber-500" />
                Never shared
              </p>
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                Not shared with the team at either level:
              </p>
              <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground list-disc pl-4">
                {TEAM_SHARING_DISCLOSURE.never.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            </div>
          </div>

          {/* Leave Organization */}
          {membership.role !== "owner" && (
            <div className="px-5 py-4 border-t">
              <button
                onClick={() => handleLeave(org.id, org.name)}
                disabled={saving === org.id}
                className="flex items-center gap-2 text-xs text-rose-500 hover:text-rose-400 transition-colors"
              >
                <LogOut className="h-3.5 w-3.5" />
                Leave {org.name}
              </button>
            </div>
          )}
        </div>
      ))}

      <p className="text-[10px] text-muted-foreground/60 italic leading-relaxed">
        Consent version {CURRENT_CONSENT_VERSION}. Changes take effect
        immediately. If you leave a team, its leaders stop seeing your figures
        and the team averages no longer include them.
      </p>
    </div>
  );
}

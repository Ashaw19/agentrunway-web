/**
 * /oauth/consent: "Connect Claude to Agent Runway".
 *
 * Supabase Auth's OAuth server sends the browser here with an
 * authorization_id when Claude (a claude.ai custom connector, or Claude Duet
 * through it) asks to use Agent Runway. A signed-out visitor is sent to sign
 * in first (the id waits in a cookie, ./remember). Only a request that
 * returns to Claude's own callback can be allowed (lib/oauth/consent-rules.ts).
 */
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { createClient } from "@/lib/supabase/server";
import { AUTHORIZATION_ID_COOKIE, cleanAuthorizationId, isAllowedRedirect } from "@/lib/oauth/consent-rules";
import { CONSENT_BODY, CONSENT_TITLE, NOT_CLAUDE_TEXT, problemText } from "@/lib/oauth/consent-copy";
import { allowConnection, refuseConnection } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Connect Claude | Agent Runway", robots: { index: false } };

function Shell({ children, description }: { children?: React.ReactNode; description?: string }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4 py-10">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{CONSENT_TITLE}</CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        {children && <CardContent className="space-y-4">{children}</CardContent>}
      </Card>
    </main>
  );
}

export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string; problem?: string }>;
}) {
  const params = await searchParams;
  const problem = problemText(params.problem);
  if (problem) return <Shell description={problem} />;

  const id =
    cleanAuthorizationId(params.authorization_id) ??
    cleanAuthorizationId((await cookies()).get(AUTHORIZATION_ID_COOKIE)?.value);
  if (!id) return <Shell description={problemText("missing") ?? undefined} />;

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/oauth/consent/remember?authorization_id=${encodeURIComponent(id)}`);

  const details = await supabase.auth.oauth.getAuthorizationDetails(id);
  if (details.error || !details.data) return <Shell description={problemText("expired") ?? undefined} />;

  // Already allowed before: go straight back to Claude.
  if (!("authorization_id" in details.data)) {
    if (isAllowedRedirect(details.data.redirect_url)) redirect(details.data.redirect_url);
    return <Shell description={NOT_CLAUDE_TEXT} />;
  }

  const fromClaude = isAllowedRedirect(details.data.redirect_uri);
  const appName = details.data.client?.name?.trim() || "An app";

  return (
    <Shell description={`${appName} is asking to use Agent Runway as ${user.email ?? "you"}.`}>
      {fromClaude ? (
        CONSENT_BODY.map((line) => (
          <p key={line} className="text-sm text-muted-foreground">
            {line}
          </p>
        ))
      ) : (
        <p className="text-sm text-muted-foreground">{NOT_CLAUDE_TEXT}</p>
      )}
      <div className="flex flex-wrap gap-3">
        {fromClaude && (
          <form action={allowConnection}>
            <input type="hidden" name="authorization_id" value={id} />
            <Button type="submit">Allow</Button>
          </form>
        )}
        <form action={refuseConnection}>
          <input type="hidden" name="authorization_id" value={id} />
          <Button type="submit" variant="outline">
            Don&apos;t allow
          </Button>
        </form>
      </div>
    </Shell>
  );
}

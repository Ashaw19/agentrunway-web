/**
 * GET /oauth/consent/remember?authorization_id=…
 *
 * The consent page sends a signed-out visitor here: the authorization id is
 * kept in a short-lived cookie (the login page only carries a path back), and
 * the browser goes on to sign in, then returns to /oauth/consent.
 */
import { NextResponse } from "next/server";
import {
  AUTHORIZATION_ID_COOKIE,
  AUTHORIZATION_ID_COOKIE_MAX_AGE,
  cleanAuthorizationId,
} from "@/lib/oauth/consent-rules";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const id = cleanAuthorizationId(url.searchParams.get("authorization_id"));
  const login = new URL("/login", url.origin);
  login.searchParams.set("redirect", "/oauth/consent");
  const res = NextResponse.redirect(login);
  if (id) {
    res.cookies.set(AUTHORIZATION_ID_COOKIE, id, {
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/oauth/consent",
      maxAge: AUTHORIZATION_ID_COOKIE_MAX_AGE,
    });
  }
  return res;
}

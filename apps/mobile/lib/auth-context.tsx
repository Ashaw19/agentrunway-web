import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import type { Session, User } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import { isAuthOffline, rememberSignedInUser } from "./signed-in-user";

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  isLoading: boolean;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string) => Promise<{ error: Error | null }>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/**
 * Returns true if an error is a stored-refresh-token-not-valid case.
 * These fire on first launch (no stored token) or after a server-side
 * token rotation. They are not user-visible problems — the app should
 * silently treat the user as logged out and route them to login.
 *
 * Includes Auth-API "Refresh Token Not Found" / "Invalid Refresh Token"
 * and the network "AuthSessionMissingError" / "AuthRetryableFetchError"
 * shapes Supabase JS surfaces from getSession() / refreshSession() /
 * getUser() / auto-refresh ticks.
 */
export function isExpectedAuthBootstrapError(err: unknown): boolean {
  if (!err) return false;
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const name = err instanceof Error ? err.name : "";
  const lower = message.toLowerCase();
  if (name === "AuthSessionMissingError") return true;
  if (lower.includes("refresh token not found")) return true;
  if (lower.includes("invalid refresh token")) return true;
  if (lower.includes("auth session missing")) return true;
  if (name === "AuthApiError" && lower.includes("refresh token")) return true;
  return false;
}

/**
 * The sign-in as saved on the phone. Opening the app with no signal after the
 * hour-long token ran out can't renew it, and that showed the login screen
 * (found 2026-12-19), where nothing can be logged. The sign-in is still good:
 * the app opens on it, and supabase-js renews it once there is a connection.
 */
async function savedSession(): Promise<Session | null> {
  try {
    const { storage, storageKey } = supabase.auth as unknown as {
      storage: { getItem: (key: string) => Promise<string | null> | string | null };
      storageKey: string;
    };
    const raw = await storage.getItem(storageKey);
    const saved = raw ? (JSON.parse(raw) as Session) : null;
    return saved?.access_token && saved.refresh_token && saved.user?.id ? saved : null;
  } catch {
    return null;
  }
}

/** Longest the launch waits to renew the sign-in before opening on the saved one. */
const RENEW_WAIT_MS = 5_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    /** The session on screen, and who it is for a save with no connection. */
    const keep = (next: Session | null) => {
      setSession(next);
      rememberSignedInUser(next?.user?.id ?? null);
    };

    // Get initial session. If a stale/invalid refresh token is stored,
    // supabase-js will reject the promise with AuthApiError("Refresh Token
    // Not Found") or similar — silently treat as logged-out instead of
    // surfacing a scary toast / red box on first launch.
    (async () => {
      try {
        const saved = await savedSession();
        const late = new Promise<"late">((resolve) => setTimeout(() => resolve("late"), RENEW_WAIT_MS));
        const answer = await (saved ? Promise.race([supabase.auth.getSession(), late]) : supabase.auth.getSession());
        if (cancelled) return;
        if (answer === "late" || isAuthOffline(answer.error)) {
          keep(saved);
          return;
        }
        const { data, error } = answer;
        if (error && !isExpectedAuthBootstrapError(error)) {
          console.warn("[auth] getSession returned error:", error);
        }
        keep(data.session ?? null);
      } catch (err) {
        if (cancelled) return;
        if (!isExpectedAuthBootstrapError(err)) {
          console.warn("[auth] getSession threw:", err);
        }
        // Clear any stale local token so subsequent autoRefresh ticks
        // don't keep re-throwing the same error.
        try {
          await supabase.auth.signOut({ scope: "local" });
        } catch {
          // signOut without a session also throws — swallow.
        }
        keep(null);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();

    // Listen for auth changes. Errors propagate via the SDK's own pipeline.
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      // "No session" at launch can mean it couldn't be renewed: the read
      // above decides that. A real sign-out says SIGNED_OUT.
      if (!session && event !== "SIGNED_OUT") return;
      keep(session);
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, []);

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    return { error: error as Error | null };
  };

  const signUp = async (email: string, password: string) => {
    const { error } = await supabase.auth.signUp({ email, password });
    return { error: error as Error | null };
  };

  const signOut = async () => {
    // Before the session goes: the server needs it to switch this phone off.
    await import("./notifications").then((m) => m.unregisterPushToken()).catch(() => undefined);
    // Drive tracking stops, and nothing about a drive stays on the phone.
    await import("../modules/drive-tracker").then((m) => m.default?.clear()).catch(() => undefined);
    // With no connection the server can't be told, and the session would
    // stay: sign this phone out on its own.
    const { error } = await supabase.auth.signOut();
    if (error) await supabase.auth.signOut({ scope: "local" });
  };

  return (
    <AuthContext.Provider
      value={{
        session,
        user: session?.user ?? null,
        isLoading,
        signIn,
        signUp,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

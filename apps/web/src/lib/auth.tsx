import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { setAuthTokenGetter } from "@sillabo/api-client-react";
import { supabase, RESET_PASSWORD_PATH } from "./supabase";
import { publicOrigin } from "./native";
import { unregisterDevice } from "./devices";
import { authErrorMessage } from "./authErrors";
import { isRecoverySession } from "./passwordRecovery";
import { forgetAllDrafts } from "./provaDraft";

export interface AuthUser {
  id: string;
  email: string;
  fullName: string | null;
}

interface AuthContextValue {
  /** null = non autenticato; undefined mai (usare isLoaded) */
  user: AuthUser | null;
  session: Session | null;
  isLoaded: boolean;
  isSignedIn: boolean;
  signIn: (email: string, password: string) => Promise<{ error: string | null }>;
  signUp: (
    fullName: string,
    email: string,
    password: string,
  ) => Promise<{ error: string | null; needsEmailConfirmation: boolean }>;
  /** Manda il link per scegliere una nuova password. */
  requestPasswordReset: (email: string) => Promise<{ error: string | null }>;
  /** Cambia la password di chi e' arrivato dal link ricevuto per email. */
  changePassword: (password: string) => Promise<{ error: string | null }>;
  /** Scollega gli altri dispositivi: se la password era finita in mano a qualcuno, qui perde l'accesso. */
  closeOtherSessions: () => Promise<{ error: string | null }>;
  signOut: (options?: { redirectUrl?: string }) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function toAuthUser(user: User | null): AuthUser | null {
  if (!user) return null;
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  return {
    id: user.id,
    email: user.email ?? "",
    fullName: typeof meta.full_name === "string" && meta.full_name.trim() ? meta.full_name.trim() : null,
  };
}

// Il client API allega automaticamente il token della sessione Supabase
// a ogni chiamata verso /api.
setAuthTokenGetter(async () => {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
});

/** L'esito di una chiamata a Supabase, con l'errore gia' in italiano. */
async function attempt(call: () => Promise<{ error: unknown }>): Promise<{ error: string | null }> {
  try {
    const { error } = await call();
    return { error: error ? authErrorMessage(error) : null };
  } catch (err) {
    return { error: authErrorMessage(err) };
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setIsLoaded(true);
    });

    const { data: subscription } = supabase.auth.onAuthStateChange((event, newSession) => {
      // Arriva anche nelle altre schede aperte, e se l'accesso e' stato chiuso da un altro dispositivo.
      if (event === "SIGNED_OUT") forgetAllDrafts();
      setSession(newSession);
      setIsLoaded(true);
    });

    return () => subscription.subscription.unsubscribe();
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user: toAuthUser(session?.user ?? null),
      session,
      isLoaded,
      isSignedIn: !!session,
      signIn: (email, password) => attempt(() => supabase.auth.signInWithPassword({ email, password })),
      signUp: async (fullName, email, password) => {
        let confirm = false;
        const { error } = await attempt(async () => {
          const result = await supabase.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
          // Se la conferma email e' attiva, Supabase non restituisce una sessione.
          confirm = !result.data.session;
          return result;
        });
        return { error, needsEmailConfirmation: !error && confirm };
      },
      requestPasswordReset: (email) =>
        attempt(() => supabase.auth.resetPasswordForEmail(email, { redirectTo: publicOrigin() + RESET_PASSWORD_PATH })),
      changePassword: async (password) => {
        const { data } = await supabase.auth.getSession();
        if (!isRecoverySession(data.session)) return { error: "Il link è scaduto: chiedine un altro" };
        return attempt(() => supabase.auth.updateUser({ password }));
      },
      closeOtherSessions: () => attempt(() => supabase.auth.signOut({ scope: "others" })),
      signOut: async (options) => {
        // Prima di perdere la sessione: altrimenti l'API non saprebbe chi sgancia il telefono.
        await unregisterDevice();
        await supabase.auth.signOut();
        // Anche se il servizio di accesso non ha risposto: chi esce non lascia le sue risposte sul dispositivo.
        forgetAllDrafts();
        if (options?.redirectUrl) {
          window.location.assign(options.redirectUrl);
        }
      },
    }),
    [session, isLoaded],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth deve essere usato dentro <AuthProvider>");
  return ctx;
}

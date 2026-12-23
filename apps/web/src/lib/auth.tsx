import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { setAuthTokenGetter } from "@sillabo/api-client-react";
import { supabase, RESET_PASSWORD_PATH } from "./supabase";
import { publicOrigin } from "./native";
import { unregisterDevice } from "./devices";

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
  /** Cambia la password di chi e' entrato (anche dal link ricevuto) e chiude le altre sessioni. */
  changePassword: (password: string) => Promise<{ error: string | null }>;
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

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setIsLoaded(true);
    });

    const { data: subscription } = supabase.auth.onAuthStateChange((_event, newSession) => {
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
      signIn: async (email, password) => {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        return { error: error ? translateAuthError(error.message) : null };
      },
      signUp: async (fullName, email, password) => {
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
          options: { data: { full_name: fullName } },
        });
        if (error) {
          return { error: translateAuthError(error.message), needsEmailConfirmation: false };
        }
        // Se la conferma email e' attiva, Supabase non restituisce una sessione.
        return { error: null, needsEmailConfirmation: !data.session };
      },
      requestPasswordReset: async (email) => {
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: publicOrigin() + RESET_PASSWORD_PATH,
        });
        return { error: error ? translateAuthError(error.message) : null };
      },
      changePassword: async (password) => {
        const { error } = await supabase.auth.updateUser({ password });
        if (error) return { error: translateAuthError(error.message) };
        // Se la password era finita in mano a qualcuno, qui perde l'accesso.
        await supabase.auth.signOut({ scope: "others" });
        return { error: null };
      },
      signOut: async (options) => {
        // Prima di perdere la sessione: altrimenti l'API non saprebbe chi sgancia il telefono.
        await unregisterDevice();
        await supabase.auth.signOut();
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

function translateAuthError(message: string): string {
  const map: Array<[RegExp, string]> = [
    [/invalid login credentials/i, "Email o password non corretti"],
    [/user already registered/i, "Esiste gia' un account con questa email"],
    [/password should be at least/i, "La password deve avere almeno 6 caratteri"],
    [/email not confirmed/i, "Devi prima confermare la tua email: controlla la casella di posta"],
    [/unable to validate email/i, "Indirizzo email non valido"],
    [/different from the old password/i, "La nuova password deve essere diversa da quella attuale"],
    [/session (missing|not found)|jwt expired/i, "Il link è scaduto: chiedine un altro"],
    [/for security purposes|only request this/i, "Hai appena chiesto un link: aspetta un minuto prima di riprovare"],
    [/rate limit/i, "Troppi tentativi: riprova tra qualche minuto"],
  ];
  for (const [re, translated] of map) {
    if (re.test(message)) return translated;
  }
  return message;
}

import type { Session } from "@supabase/supabase-js";
import { supabase, landedOn } from "./supabase";

/**
 * Si sceglie una nuova password senza scrivere quella attuale solo arrivando
 * dal link ricevuto per email. Qui si ricorda, per questa finestra, quale
 * persona e quale sessione sono arrivate dal link: cosi' regge a un
 * ricaricamento, ma non passa a chi entra dopo.
 */
const KEY = "sillabo.passwordRecovery";
const VALID_MS = 60 * 60 * 1000;

/** L'identificativo della sessione, che resta lo stesso quando il token si rinnova. */
function sessionId(session: Session): string | null {
  try {
    const payload = session.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const id = (JSON.parse(atob(payload)) as { session_id?: unknown }).session_id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

export function forgetRecovery(): void {
  sessionStorage.removeItem(KEY);
}

export function isRecoverySession(session: Session | null): boolean {
  if (!session) return false;
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as { userId: string; sessionId: string; at: number } | null;
    return (
      !!saved &&
      saved.userId === session.user.id &&
      saved.sessionId === sessionId(session) &&
      Date.now() - saved.at < VALID_MS
    );
  } catch {
    return false;
  }
}

// Ogni link, buono o scaduto, annulla quello di prima.
if (landedOn !== "altro") forgetRecovery();

/** Si risolve quando il link nell'indirizzo, se c'e', e' stato verificato. */
export const recoveryChecked: Promise<void> =
  landedOn !== "recupero"
    ? Promise.resolve()
    : new Promise((resolve) => {
        const { data } = supabase.auth.onAuthStateChange((event, session) => {
          if (event !== "PASSWORD_RECOVERY") return;
          const id = session && sessionId(session);
          if (id) sessionStorage.setItem(KEY, JSON.stringify({ userId: session.user.id, sessionId: id, at: Date.now() }));
          data.subscription.unsubscribe();
          resolve();
        });
        void supabase.auth.initialize().then(({ error }) => {
          if (error) resolve();
        });
      });

// Un link incollato in una finestra gia' aperta su questa pagina cambia solo la
// parte dopo il #: senza ricaricare non verrebbe letto.
window.addEventListener("hashchange", () => {
  if (/[#&](access_token|error|error_code)=/.test(window.location.hash)) window.location.reload();
});

import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

if (!url || !anonKey) {
  throw new Error(
    "VITE_SUPABASE_URL e VITE_SUPABASE_ANON_KEY devono essere impostate nel file .env nella radice del repo",
  );
}

// Il link per reimpostare la password deve arrivare sempre alla pagina giusta,
// anche se Supabase lo manda alla home (indirizzo di ritorno non autorizzato).
export const RESET_PASSWORD_PATH = "/nuova-password";
if (/(^#|&)type=recovery(&|$)/.test(window.location.hash) && window.location.pathname !== RESET_PASSWORD_PATH) {
  window.history.replaceState(null, "", RESET_PASSWORD_PATH + window.location.hash);
}

/** Con che indirizzo si e' aperta la pagina. Va letto prima che Supabase lo ripulisca. */
export const landedOn: "recupero" | "errore" | "altro" = (() => {
  const params = [window.location.hash.slice(1), window.location.search].map((p) => new URLSearchParams(p));
  if (params.some((p) => p.has("error") || p.has("error_code") || p.has("error_description"))) return "errore";
  return params[0].get("type") === "recovery" && params[0].has("access_token") ? "recupero" : "altro";
})();

export const supabase = createClient(url, anonKey);

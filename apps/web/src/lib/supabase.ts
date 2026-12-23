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

export const supabase = createClient(url, anonKey);

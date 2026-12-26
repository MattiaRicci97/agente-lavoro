const GENERIC = "Qualcosa non ha funzionato. Riprova tra poco.";
const OFFLINE = "Non riusciamo a collegarci a Sillabo. Controlla la connessione e riprova.";

const BY_MESSAGE: Array<[RegExp, string]> = [
  [/invalid login credentials/i, "Email o password non corretti"],
  [/user already registered/i, "Esiste gia' un account con questa email"],
  [/email not confirmed/i, "Devi prima confermare la tua email: controlla la casella di posta"],
  [/unable to validate email/i, "Indirizzo email non valido"],
  [/different from the old password/i, "La nuova password deve essere diversa da quella attuale"],
  [/session (missing|not found)|jwt expired/i, "Il link è scaduto: chiedine un altro"],
  [/for security purposes|only request this/i, "Hai appena chiesto un link: aspetta un minuto prima di riprovare"],
  [/rate limit/i, "Troppi tentativi: riprova tra qualche minuto"],
];

const BY_CODE: Record<string, string> = {
  invalid_credentials: "Email o password non corretti",
  user_already_exists: "Esiste gia' un account con questa email",
  email_exists: "Esiste gia' un account con questa email",
  email_not_confirmed: "Devi prima confermare la tua email: controlla la casella di posta",
  email_address_invalid: "Indirizzo email non valido",
  same_password: "La nuova password deve essere diversa da quella attuale",
  over_request_rate_limit: "Troppi tentativi: riprova tra qualche minuto",
  over_email_send_rate_limit: "Troppi tentativi: riprova tra qualche minuto",
};

/** L'errore di Supabase in italiano. Quello che non si riconosce non si mostra com'e': sarebbe in inglese o illeggibile. */
export function authErrorMessage(err: unknown): string {
  const { name, message = "", code, status, reasons } = (err ?? {}) as {
    name?: string;
    message?: string;
    code?: string;
    status?: number;
    reasons?: string[];
  };
  // Stato 0 (o nessuno): la richiesta non e' mai arrivata.
  if ((name === "AuthRetryableFetchError" && !status) || /failed to fetch|networkerror|load failed/i.test(message)) return OFFLINE;
  if (reasons?.includes("pwned") || /known to be weak|pwned|leaked/i.test(message)) {
    return "Questa password compare negli elenchi di password rubate: scegline un'altra.";
  }
  const min = message.match(/password should be at least (\d+)/i);
  if (min) return `La password deve avere almeno ${min[1]} caratteri`;
  if (code === "weak_password" || name === "AuthWeakPasswordError") {
    return "Questa password è troppo debole: falla più lunga e mescola lettere maiuscole e minuscole, numeri e simboli.";
  }
  return BY_MESSAGE.find(([re]) => re.test(message))?.[1] ?? (code && BY_CODE[code]) ?? GENERIC;
}

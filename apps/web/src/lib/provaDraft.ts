/**
 * Le risposte di un allenamento non ancora consegnato, tenute solo su questo
 * dispositivo e legate a persona e prova. Se la memoria del dispositivo non
 * c'e' o e' piena la prova si svolge lo stesso, senza poterla riprendere.
 */
const PREFIX = "sillabo_prova:";
const keyOf = (userId: string, testId: number) => `${PREFIX}${userId}:${testId}`;

export interface ProvaDraft {
  /** Quesito -> alternativa scelta. */
  answers: Record<number, number>;
  /** Secondi passati sulla prova: il tempo in cui e' chiusa non conta. */
  seconds: number;
}

export function canSaveDrafts(): boolean {
  try {
    localStorage.setItem(`${PREFIX}verifica`, "1");
    localStorage.removeItem(`${PREFIX}verifica`);
    return true;
  } catch {
    return false;
  }
}

/** Cio' che era rimasto a meta', tolto quello che non corrisponde piu' ai quesiti; null se non c'e' nulla da riprendere. */
export function loadDraft(userId: string, testId: number, items: Array<{ id: number; options: string[] }>): ProvaDraft | null {
  try {
    const saved = JSON.parse(localStorage.getItem(keyOf(userId, testId)) ?? "null") as { answers?: Record<string, unknown>; seconds?: unknown } | null;
    if (!saved || typeof saved !== "object") return null;
    const answers: Record<number, number> = {};
    for (const item of items) {
      const chosen = saved.answers?.[item.id];
      if (typeof chosen === "number" && item.options[chosen] !== undefined) answers[item.id] = chosen;
    }
    // Risposte di tutt'altri quesiti: si ricomincia.
    if (!Object.keys(answers).length && Object.keys(saved.answers ?? {}).length) return null;
    const seconds = typeof saved.seconds === "number" && saved.seconds >= 0 ? Math.floor(saved.seconds) : 0;
    return { answers, seconds };
  } catch {
    return null;
  }
}

export function saveDraft(userId: string, testId: number, draft: ProvaDraft): void {
  try {
    localStorage.setItem(keyOf(userId, testId), JSON.stringify(draft));
  } catch {
    // Memoria piena o non disponibile: si va avanti senza.
  }
}

export function forgetDraft(userId: string, testId: number): void {
  try {
    localStorage.removeItem(keyOf(userId, testId));
  } catch {
    // Niente memoria, niente da togliere.
  }
}

/** Toglie dal dispositivo tutte le risposte non consegnate: quando si esce o si cancella l'account. */
export function forgetAllDrafts(): void {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(PREFIX)) localStorage.removeItem(key);
  } catch {
    // Come sopra.
  }
}

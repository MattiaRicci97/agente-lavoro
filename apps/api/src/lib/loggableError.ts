/**
 * Un errore con un messaggio fisso, senza dati di nessuno: e' l'unico di cui il
 * registro del server riporta il testo (vedi lib/logger.ts).
 */
export class LoggableError extends Error {}

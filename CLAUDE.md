# Sillabo

LMS AI-nativo per scuole, università e business school. Monorepo pnpm: `apps/web` (React), `apps/api` (Express), `packages/db` (Drizzle/Postgres). Codice, commenti, testi e commit in italiano.

## Principi del prodotto (non negoziabili)

- **L'IA propone, il docente dispone.** Nessun voto, giudizio o contenuto diventa ufficiale senza la firma di un docente.
- **Sillabo sostiene la relazione tra docente e studenti, non la sostituisce.** Non si automatizzano la spiegazione in classe, l'interrogazione dal vivo e la verifica dal vivo.
- **Etichette sugli obiettivi, mai sulle persone.** Niente punteggi di rischio, previsioni o elenchi di studenti "a rischio".
- **L'esercitazione non crea voti** e non entra nel registro.
- **Al modello va solo ciò che serve.** Mai le note sugli studenti (`studentNotes`); nomi sostituiti da codici (`lib/pseudonyms.ts`).
- Ogni docente vede solo i propri corsi, ogni istituto solo i propri dati. Uno studente può avere più iscrizioni: i dati si filtrano per persona **e** corso.

## Comandi

- `scripts/agenti/controlli.sh` — tipi, test, segreti, dipendenze. Accende da solo un database di prova.
- `scripts/agenti/prova-flusso.sh [cartella]` — il percorso di docenti e studente nel browser, più una visita a tutte le pagine. Scrive `resoconto.md` e schermate.
- `scripts/agenti/qualita.sh raccolta.json` — controlla la raccolta di compiti e stima il costo della misura; con `--avvia --tetto <dollari>` corregge davvero. `--prova` fa un giro finto, gratis.
- `scripts/agenti/raccolta.py` — crea il foglio Excel per i docenti e lo prepara per la misura.
- I test d'integrazione vengono **saltati in silenzio** senza `TEST_DATABASE_URL`: usare lo script.

## Regole per chi lavora qui (persone e agenti)

- **Il repository è pubblico.** Non ci vanno liste di potenziali clienti, bozze commerciali, resoconti degli agenti, compiti raccolti e risultati delle misure, dati personali, chiavi. Una vulnerabilità aperta non si descrive in commit, issue o PR: si riferisce in conversazione.
- Si lavora sul ramo di sviluppo indicato nella sessione. `main` non si tocca.
- Servono sempre il sì esplicito del fondatore: unire o aprire PR, pubblicare, toccare il database vero (Supabase), inviare email o messaggi, spendere, cancellare dati.
- Un bug corretto porta con sé un test che prima falliva.
- Una tabella nuova che ricorda una persona va aggiunta a `lib/erasure.ts` (cancellazione) e, se cambia quali dati si raccolgono o a chi vanno, si aggiorna `apps/web/src/content/privacy.ts`.
- Si riferisce ciò che si è verificato, distinguendolo da ciò che si suppone. Se un controllo non è partito, si dice.
- Con il fondatore si parla in italiano semplice, senza gergo: cosa succede a chi usa Sillabo, non quale funzione è rotta.

## La squadra di agenti

Definizioni in `.claude/agents/`. Prodotto e Mercato hanno ciascuno una conversazione fissa:

- **Prodotto**, guidato da `coordinatore`: `guardiano-codice`, `collaudatore`, `custode-dati`, `revisore-didattico`.
- **Mercato**: `scout-commerciale`, `osservatorio`.
- **Qualità dell'IA**, guidato da `esaminatore`: `controllo-equita`, `costi-e-modelli`. Lavora a richiesta, quando c'è una raccolta di compiti corretti da docenti. Ogni giro a pagamento vuole il sì del fondatore, con la cifra.

Solo `guardiano-codice` può modificare il codice. Gli altri riferiscono.

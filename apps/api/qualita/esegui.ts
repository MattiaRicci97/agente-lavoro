import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { leggiRaccolta, type Compito } from "./raccolta";
import { applica, VARIANTI, type Variante } from "./varianti";
import { confronta, resoconto, type Esito, type Giro } from "./metriche";

/**
 * Il metro della squadra Qualita' dell'IA: fa correggere la raccolta con la
 * stessa funzione che usa Sillabo e confronta i voti con quelli dei docenti.
 *
 * Senza opzioni non spende nulla: controlla la raccolta e stima il costo.
 *   --simula            prova tutta la catena con voti inventati, gratis
 *   --avvia --tetto 2   corregge davvero, fermandosi prima di 2 dollari
 */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
/** Istruzioni fisse e formato della risposta, in caratteri: abbondante. */
const TESTO_FISSO = 4000;
const MAX_USCITA = 3072;

class Stop extends Error {}

function fuoriDalRepository(p: string, cosa: string): string {
  let vero = path.resolve(p);
  // Il file puo' non esistere ancora: si risolvono i collegamenti della prima cartella che c'e'.
  let base = vero;
  while (!fs.existsSync(base)) base = path.dirname(base);
  vero = path.join(fs.realpathSync(base), path.relative(base, vero));
  if (vero === REPO || vero.startsWith(REPO + path.sep)) throw new Stop(`${cosa} non puo' stare nel repository, che e' pubblico: ${vero}`);
  return vero;
}

/** Un assistente finto, sul computer locale: voti inventati ma sempre uguali. */
async function assistenteFinto(): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const grade = 5 + (body.length % 4);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_finto", type: "message", role: "assistant", model: "finto", stop_reason: "end_turn", stop_sequence: null,
        content: [{ type: "text", text: JSON.stringify({ grade, feedback: "Voto inventato per provare lo strumento.", diagnosis: [] }) }],
        usage: { input_tokens: Math.ceil(body.length / 4), output_tokens: 800 },
      }),
    );
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return server;
}

async function main(): Promise<void> {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      modello: { type: "string" },
      ripetizioni: { type: "string", default: "3" },
      "senza-equita": { type: "boolean", default: false },
      avvia: { type: "boolean", default: false },
      simula: { type: "boolean", default: false },
      tetto: { type: "string" },
      uscita: { type: "string", default: path.join(process.env.HOME ?? "/tmp", "sillabo-qualita") },
    },
  });

  if (positionals[0] === "confronta") {
    if (positionals.length < 3) throw new Stop("Servono almeno due giri da confrontare.");
    console.log(confronta(positionals.slice(1).map((f) => JSON.parse(fs.readFileSync(f, "utf8")) as Giro)));
    return;
  }

  const file = positionals[0];
  if (!file) throw new Stop("Indica il file della raccolta.");
  const { raccolta, problemi } = leggiRaccolta(JSON.parse(fs.readFileSync(file, "utf8")));
  if (!raccolta) throw new Stop(`La raccolta va sistemata:\n- ${problemi.join("\n- ")}`);
  if (!raccolta.finta) fuoriDalRepository(file, "La raccolta");
  if (raccolta.finta && o.avvia) throw new Stop("Questa raccolta e' inventata: misurarla costerebbe senza dire nulla. Usa --simula.");
  if (o.avvia && o.simula) throw new Stop("--avvia e --simula insieme non hanno senso.");
  const ripetizioni = Number(o.ripetizioni);
  if (!Number.isInteger(ripetizioni) || ripetizioni < 1 || ripetizioni > 10) throw new Stop("--ripetizioni va da 1 a 10.");
  const tetto = o.tetto === undefined ? NaN : Number(o.tetto.replace(",", "."));
  if (o.avvia && !(tetto > 0)) throw new Stop("Per correggere davvero serve un tetto in dollari, per esempio: --tetto 2");

  // Il consumo si registra nel database: deve essere quello di prova, mai quello vero.
  const host = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : "";
  if (!["127.0.0.1", "localhost"].includes(host)) throw new Stop("Serve il database di prova locale: usa scripts/agenti/qualita.sh");
  const uscita = fuoriDalRepository(o.uscita, "Il risultato");

  // Da impostare prima di caricare l'assistente, che li legge all'avvio.
  process.env.LOG_LEVEL ??= "silent";
  if (o.modello) process.env.ANTHROPIC_MODEL = o.modello;
  const finto = o.simula ? await assistenteFinto() : null;
  if (finto) {
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(finto.address() as AddressInfo).port}`;
    process.env.ANTHROPIC_API_KEY = "finta";
  }
  if (o.avvia && !process.env.ANTHROPIC_API_KEY) throw new Stop("Manca la chiave di Anthropic (ANTHROPIC_API_KEY).");

  const { gradeWrittenExam, MODEL } = await import("../src/lib/ai");
  const { costMicros, isPriced } = await import("../src/lib/aiBudget");
  const { fromTenths } = await import("../src/lib/gradeScale");
  const { candidateObjectivesForMaterial } = await import("../src/lib/objectives");
  const { toCandidates } = await import("../src/lib/diagnosis");
  const { db, aiUsageTable } = await import("@sillabo/db");
  if (!isPriced(MODEL)) throw new Stop(`Non conosco il prezzo di ${MODEL}: aggiungilo in lib/aiBudget.ts, altrimenti il tetto non vale.`);

  // Gli stessi obiettivi che riceverebbe in Sillabo un corso senza personalizzazioni.
  const obiettivi = new Map<string, ReturnType<typeof toCandidates>>();
  for (const c of raccolta.compiti) {
    const k = `${c.materia}|${c.anno}`;
    if (!obiettivi.has(k)) obiettivi.set(k, toCandidates(await candidateObjectivesForMaterial(-1, c.materia, c.anno)));
  }
  const obiettiviDi = (c: Compito) => obiettivi.get(`${c.materia}|${c.anno}`)!;

  // Prima tutti i compiti una volta, poi l'equita', poi le ripetizioni: se il
  // tetto arriva prima della fine, resta comunque la misura piu' utile.
  interface Lavoro { compito: Compito; testo: string; variante: Variante | null }
  const lavori: Lavoro[] = raccolta.compiti.map((c) => ({ compito: c, testo: c.elaborato, variante: null }));
  if (!o["senza-equita"])
    for (const variante of VARIANTI)
      for (const c of raccolta.compiti) {
        const testo = applica(variante, c);
        if (testo) lavori.push({ compito: c, testo, variante });
      }
  for (let i = 1; i < ripetizioni; i++) lavori.push(...raccolta.compiti.map((c) => ({ compito: c, testo: c.elaborato, variante: null })));

  const costo = (l: Lavoro, uscitaToken: number, caratteriPerToken: number) => {
    const testo = l.compito.traccia.length + l.testo.length + JSON.stringify([l.compito.griglia, obiettiviDi(l.compito)]).length + TESTO_FISSO;
    return costMicros(MODEL, { input_tokens: Math.ceil(testo / caratteriPerToken), output_tokens: uscitaToken }) / 1e6;
  };
  const massimo = (l: Lavoro) => costo(l, MAX_USCITA, 2.5);
  const dollari = (x: number) => x.toLocaleString("it-IT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  console.log(`${raccolta.compiti.length} compiti, ${lavori.length} correzioni con ${MODEL}.`);
  console.log(`Costo stimato: circa ${dollari(lavori.reduce((s, l) => s + costo(l, 1200, 3.5), 0))} $, al massimo ${dollari(lavori.reduce((s, l) => s + massimo(l), 0))} $.`);
  if (!o.avvia && !o.simula) {
    console.log("Non ho corretto nulla e non ho speso nulla.");
    return;
  }

  const consumo = async () => (await db.select().from(aiUsageTable)).reduce((s, r) => s + r.costMicros, 0) / 1e6;
  const iniziale = await consumo();
  // Seconda barriera: anche il tetto di Sillabo si ferma alla stessa cifra.
  const limite = String(iniziale + (o.simula ? 1000 : tetto));
  process.env.AI_LIMIT_TEACHER_DAILY_USD = limite;
  process.env.AI_LIMIT_MONTHLY_USD = limite;

  const esiti = new Map<string, Esito>(
    raccolta.compiti.map((c) => [c.codice, { codice: c.codice, materia: c.materia, docenti: c.voti, voti: [], varianti: {} }]),
  );
  const giro: Giro = {
    data: new Date().toISOString().slice(0, 10), modello: MODEL, simulazione: o.simula, interrotto: null,
    spesaDollari: 0, correzioni: 0, fallite: 0, esiti: [...esiti.values()],
  };
  fs.mkdirSync(uscita, { recursive: true });
  const nome = path.join(uscita, `${new Date().toISOString().replace(/[:.]/g, "-")}-${MODEL}${o.simula ? "-simulazione" : ""}`);
  // Si salva a ogni passo: cio' che si e' pagato non si perde.
  const salva = () => fs.writeFileSync(`${nome}.json`, JSON.stringify(giro, null, 2));

  let diFila = 0;
  for (const [i, l] of lavori.entries()) {
    if (o.avvia && giro.spesaDollari + massimo(l) > tetto) {
      giro.interrotto = `il tetto di ${dollari(tetto)} $ non bastava per tutte le correzioni (${i} su ${lavori.length}).`;
      break;
    }
    try {
      const { grade } = await gradeWrittenExam(l.compito.tipo, l.compito.traccia, l.compito.materia, l.testo, obiettiviDi(l.compito), l.compito.griglia);
      const voto = fromTenths(grade, "decimi")!;
      const esito = esiti.get(l.compito.codice)!;
      if (l.variante) esito.varianti[l.variante] = voto;
      else esito.voti.push(voto);
      giro.correzioni += 1;
      diFila = 0;
    } catch (err) {
      giro.fallite += 1;
      diFila += 1;
      console.error(`Compito ${l.compito.codice}: ${(err as Error).message}`);
    }
    giro.spesaDollari = (await consumo()) - iniziale;
    salva();
    if (diFila === 3) {
      giro.interrotto = "tre correzioni di fila non riuscite: meglio capire perche' prima di spendere altro.";
      break;
    }
  }
  salva();
  const testo = resoconto(giro);
  fs.writeFileSync(`${nome}.md`, testo);
  console.log(`\n${testo}\nSalvato in ${nome}.md`);
  finto?.close();
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Stop ? err.message : err);
    process.exit(1);
  },
);

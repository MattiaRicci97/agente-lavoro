/**
 * Una tantum: ridare un corso alle prove salvate senza.
 *
 *   pnpm db:ancora-prove              conta soltanto, non scrive nulla
 *   pnpm db:ancora-prove --applica    scrive, in un'unica transazione
 *
 * Il setup non lo chiama. Si puo' rilanciare: guarda solo cio' che e' ancora
 * senza corso. Una prova si assegna quando i dati dicono un corso solo:
 *  - lo studente aveva una sola iscrizione quando l'ha fatta;
 *  - il suo materiale, se c'e', e' assegnato a quel corso;
 *  - chi l'ha firmata o preparata, se qualcuno l'ha fatto, insegna in quel corso.
 * Le altre restano senza corso: le vede solo chi le ha fatte. Stampa solo numeri.
 */
import { config } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

export interface Conteggio {
  voce: string;
  senzaCorso: number;
  assegnabili: number;
  scritte: number;
}

interface Prova {
  voce: string;
  tabella: string;
  materiale: string;
  firma: boolean;
  /** Come la diagnosi chiama questa prova (diagnosis_items.source_kind). */
  diagnosi?: "foto" | "scritto";
  condizione?: string;
}

/**
 * Da qui in poi una foto consegnata da un iscritto porta sempre il corso: se
 * oggi non ce l'ha, il corso e' stato eliminato, e non va data a un altro.
 */
const FOTO_COL_CORSO = "2026-07-27T08:16:29Z";

const PROVE: Prova[] = [
  { voce: "Quiz", tabella: "quiz_attempts", materiale: "p.material_id", firma: false },
  { voce: "Interrogazioni", tabella: "oral_sessions", materiale: "p.material_id", firma: true },
  {
    voce: "Foto di compiti",
    tabella: "photo_corrections",
    materiale: "p.material_id",
    firma: true,
    diagnosi: "foto",
    condizione: `p.created_at < '${FOTO_COL_CORSO}'`,
  },
  {
    voce: "Compiti scritti",
    tabella: "written_exam_submissions",
    materiale: "(SELECT e.material_id FROM written_exams e WHERE e.id = p.exam_id)",
    firma: true,
    diagnosi: "scritto",
  },
];

/** Le iscrizioni con la data da cui valgono: l'approvazione, o la creazione se manca. */
const ISCRIZIONI = `
  SELECT s.id, s.class_id, s.auth_user_id, s.name,
         COALESCE((SELECT min(r.reviewed_at) FROM class_join_requests r
                    WHERE r.student_id = s.id AND r.status = 'approved'), s.created_at) AS dal
    FROM students s`;

const insegna = (chi: string) =>
  `EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = u.class_id AND ct.teacher_id = ${chi})`;

interface Assegnazione {
  id: number;
  class_id: number;
  student_id: number;
}

function assegnabili({ tabella, materiale, firma, condizione }: Prova): string {
  return `
    WITH iscrizioni AS (${ISCRIZIONI}),
    uniche AS (
      SELECT p.id, min(i.class_id) AS class_id, min(i.id) AS student_id
        FROM ${tabella} p
        JOIN iscrizioni i ON i.auth_user_id = p.auth_user_id AND i.dal <= p.created_at
       WHERE p.class_id IS NULL
       GROUP BY p.id
      HAVING count(*) = 1
    )
    SELECT u.id, u.class_id, u.student_id
      FROM uniche u
      JOIN ${tabella} p ON p.id = u.id
     WHERE (${materiale} IS NULL OR EXISTS (
             SELECT 1 FROM material_classes mc WHERE mc.class_id = u.class_id AND mc.material_id = ${materiale}))
       ${firma ? `AND (p.validation_status <> 'validata' OR ${insegna("p.validated_by_teacher_id")})
       AND (p.prepared_by_teacher_id IS NULL OR ${insegna("p.prepared_by_teacher_id")})` : ""}
       ${condizione ? `AND ${condizione}` : ""}`;
}

type Client = Pick<pg.Client, "query">;

async function conta(client: Client, tabella: string, dove: string): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${tabella} WHERE ${dove}`);
  return rows[0].n;
}

async function assegna(client: Client, tabella: string, righe: Assegnazione[], conStudente = false): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE ${tabella} p SET class_id = a.class_id${conStudente ? ", student_id = COALESCE(p.student_id, a.student_id)" : ""}
       FROM unnest($1::int[], $2::int[], $3::int[]) AS a(id, class_id, student_id)
      WHERE p.id = a.id AND p.class_id IS NULL`,
    [righe.map((r) => r.id), righe.map((r) => r.class_id), righe.map((r) => r.student_id)],
  );
  return rowCount ?? 0;
}

export async function ancoraProve(client: Client, applica: boolean): Promise<Conteggio[]> {
  // Senza --applica e' il database stesso a rifiutare qualunque scrittura.
  await client.query(applica ? "BEGIN" : "BEGIN READ ONLY");
  try {
    const conteggi: Conteggio[] = [];
    const diagnosi: Assegnazione[] = [];
    const diagnosiSenzaCorso = await conta(client, "diagnosis_items", "class_id IS NULL");
    for (const prova of PROVE) {
      const senzaCorso = await conta(client, prova.tabella, "class_id IS NULL");
      const { rows } = await client.query<Assegnazione>(assegnabili(prova));
      if (prova.diagnosi) {
        // La diagnosi segue la correzione a cui appartiene.
        const { rows: sue } = await client.query<Assegnazione>(
          `SELECT d.id, a.class_id, a.student_id
             FROM diagnosis_items d
             JOIN unnest($1::int[], $2::int[], $3::int[]) AS a(id, class_id, student_id) ON a.id = d.source_id
            WHERE d.source_kind = $4 AND d.class_id IS NULL`,
          [rows.map((r) => r.id), rows.map((r) => r.class_id), rows.map((r) => r.student_id), prova.diagnosi],
        );
        diagnosi.push(...sue);
      }
      const scritte = applica ? await assegna(client, prova.tabella, rows) : 0;
      conteggi.push({ voce: prova.voce, senzaCorso, assegnabili: rows.length, scritte });
    }
    conteggi.push({
      voce: "Diagnosi",
      senzaCorso: diagnosiSenzaCorso,
      assegnabili: diagnosi.length,
      scritte: applica ? await assegna(client, "diagnosis_items", diagnosi, true) : 0,
    });
    await client.query("COMMIT");
    return conteggi;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

async function main() {
  const opzioni = process.argv.slice(2).filter((a) => a !== "--");
  const applica = opzioni.includes("--applica");
  if (opzioni.some((a) => a !== "--applica")) {
    console.error("Opzione non riconosciuta. Senza opzioni conta soltanto; con --applica scrive.");
    process.exit(1);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  config({ path: path.resolve(here, "../../../.env") });
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL deve essere impostata (vedi .env.example nella radice del repo)");
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    for (const c of await ancoraProve(client, applica)) {
      const resto = c.senzaCorso - (applica ? c.scritte : c.assegnabili);
      console.log(`${c.voce}: ${c.senzaCorso} da sistemare, ${applica ? `${c.scritte} assegnate` : `${c.assegnabili} assegnabili`}, ${resto} restano come sono`);
    }
    console.log(applica ? "\nFatto." : "\nSolo conteggio: non e' stato scritto nulla. Per scrivere: pnpm db:ancora-prove --applica");
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: { code?: string }) => {
    // Il messaggio del database puo' riportare i dati delle righe: basta il codice.
    console.error(`Non riuscito, nulla e' stato scritto (codice ${err.code ?? "sconosciuto"}).`);
    process.exit(1);
  });
}

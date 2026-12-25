import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";

/** Cosa scrive il server nel proprio registro: quanto basta per capire un guasto, nessun dato delle persone. */
const DB_URL = process.env.TEST_DATABASE_URL;
const { lines } = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../../src/lib/logger", async (original) => {
  const real = await original<typeof import("../../src/lib/logger")>();
  return { ...real, logger: real.createLogger({ write: (line) => void lines.push(line) }, "info") };
});

describe.skipIf(!DB_URL)("Il registro del server", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  let logger: typeof import("../../src/lib/logger").logger;
  const uid = `log-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const NAME = "Zaira Quondamatteo";
  let token = "";

  /** Le righe scritte durante un'azione, attese fino a quella di fine richiesta. */
  async function during(action: () => Promise<unknown>, last = /"route"/) {
    lines.length = 0;
    await action();
    await vi.waitFor(() => expect(lines.some((l) => last.test(l))).toBe(true));
    return { text: lines.join(""), entries: lines.map((l) => JSON.parse(l)) };
  }
  const failing = async (q: ReturnType<typeof sql>) => {
    try {
      await db.execute(q);
    } catch (err) {
      return err;
    }
    throw new Error("la query doveva fallire");
  };

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
    ({ logger } = await import("../../src/lib/logger"));
    token = h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "studente", name: NAME });
  });
  afterAll(async () => {
    if (h) await h.stop();
  });

  it("di una richiesta scrive lo schema della rotta, non l'indirizzo", async () => {
    const invite = await during(() => h.api("/invites/codice-segreto-123"));
    expect(invite.text).not.toContain("codice-segreto-123");
    expect(invite.entries.at(-1)).toMatchObject({ req: { method: "GET" }, route: "/api/invites/:token", res: { statusCode: 404 } });
    expect(invite.entries.at(-1).responseTime).toBeTypeOf("number");

    const review = await during(() => h.api(`/materials/999999/review-items/${encodeURIComponent(NAME)}?q=Zaira`, { token }));
    expect(review.text).not.toMatch(/Zaira|999999/);
    expect(review.entries.at(-1).route).toBe("/api/materials/:id/review-items/:studentName");
  });

  it("un indirizzo che non esiste non viene riportato", async () => {
    const { text, entries } = await during(() => h.api(`/pagina/${encodeURIComponent(NAME)}`));
    expect(text).not.toMatch(/Zaira|pagina/);
    expect(entries.at(-1)).toMatchObject({ route: "nessuna", res: { statusCode: 404 } });
  });

  it("un corpo illeggibile non finisce nel registro", async () => {
    const { text } = await during(() =>
      h.api("/onboarding/role", { method: "POST", headers: { "content-type": "application/json" }, body: `${NAME} ha scritto` }),
    );
    expect(text).not.toContain("Zaira");
    expect(text).toContain("SyntaxError");
  });

  it("un errore del database nella richiesta: rotta, codice e punto del codice, senza valori", async () => {
    // Un identificativo troppo grande per la colonna: la query arriva al database e fallisce.
    const { text, entries } = await during(() => h.api("/materials/98765432109876/written-exams", { token }), /"route".*request errored/);
    expect(text).not.toMatch(/98765432109876|params|Failed query/);
    const logged = entries.find((e) => e.msg === "Errore non gestito");
    expect(logged).toMatchObject({ route: "/api/materials/:id/written-exams", err: { type: "DrizzleQueryError", cause: { code: "22003" } } });
    expect(logged.err.stack).toContain("writtenExams.ts");
  });

  it("vincolo violato: restano tabella e vincolo, non il dettaglio, a ogni livello di causa", async () => {
    const err = await failing(sql`INSERT INTO students (class_id, auth_user_id, name, bes_dsa) VALUES (-1, ${uid}, ${NAME}, true)`);
    const { text, entries } = await during(async () => logger.error({ err: new Error(`Salvataggio di ${NAME}`, { cause: err }) }, "Prova"), /Prova/);
    expect(text).not.toMatch(/Zaira|class_id\)=|INSERT INTO/);
    expect(text).not.toContain(uid);
    expect(entries[0].err.cause).toMatchObject({
      type: "DrizzleQueryError",
      cause: { code: "23503", table: "students", constraint: "students_class_id_classes_id_fk" },
    });
  });

  it("un errore passato da solo, o senza testo, non porta con se' il messaggio", async () => {
    const { text } = await during(async () => {
      logger.error(new Error(NAME));
      logger.error({ err: new Error(NAME) });
      logger.error({ err: { message: NAME, details: NAME, code: "PGRST116" } }, "Fine");
    }, /Fine/);
    expect(text).not.toContain("Zaira");
    expect(text).toContain("PGRST116");
  });

  it("i messaggi fissi dell'app si leggono", async () => {
    const { AiError } = await import("../../src/lib/aiError");
    const { entries } = await during(async () => logger.error({ err: new AiError("L'assistente non ha risposto. Riprova.") }, "Prova"), /Prova/);
    expect(entries[0].err).toMatchObject({ type: "AiError", message: "L'assistente non ha risposto. Riprova." });
  });
});

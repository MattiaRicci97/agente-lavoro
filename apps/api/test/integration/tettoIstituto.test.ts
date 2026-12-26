import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";

/** Il tetto mensile dell'assistente per istituto: chi lo raggiunge non ferma gli altri. */
const DB_URL = process.env.TEST_DATABASE_URL;
const MESSAGE =
  "L'assistente ha raggiunto il limite di questo mese per il tuo istituto ed è in pausa fino al mese prossimo. Tutto il resto di Sillabo funziona.";

describe.skipIf(!DB_URL)("Tetto mensile per istituto", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  let budget: typeof import("../../src/lib/aiBudget");
  let audienceContext: typeof import("../../src/lib/audience").audienceContext;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const rows = async <T,>(q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];
  const id = async (q: ReturnType<typeof sql>) => (await rows<{ id: number }>(q))[0].id;
  let n = 0;

  async function institution() {
    const inst = await id(sql`INSERT INTO institutions (name, city) VALUES (${`Tetto ${run}`}, 'Test') RETURNING id`);
    const uid = `ti-${++n}-${run}`;
    const teacher = await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${uid}, 'Prof', ${`${uid}@t.it`}) RETURNING id`);
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${inst}, ${teacher}, 'Corso', '1° anno', 'Prof', ${`T${n}${run.slice(-6)}`}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${teacher}, 'coordinatore')`);
    const material = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content) VALUES (${teacher}, 'Dispensa', 'Economia', '1° anno', 'Testo.') RETURNING id`);
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${material}, ${cls})`);
    return { inst, cls, material, teacher: uid };
  }
  async function student(...classes: number[]) {
    const uid = `ti-${++n}-${run}`;
    for (const cls of classes) await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${cls}, ${uid}, 'Persona Prova')`);
    return { uid, token: h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "studente", name: "Persona Prova" }) };
  }
  const ask = (token: string, material: number) =>
    h.api(`/materials/${material}/tutor`, { method: "POST", token, json: { question: "Che cosa è la domanda?", history: [] } });

  const PARAMS = { model: "claude-sonnet-4-6", max_tokens: 1000, messages: [{ role: "user" as const, content: "ciao" }] };
  /** Prenota come farebbe una richiesta di quella persona. */
  const reserve = (uid: string) =>
    new Promise<Awaited<ReturnType<typeof budget.reserveSpend>>>((ok, ko) =>
      audienceContext({ authUserId: uid } as never, { json() {} } as never, () => void budget.reserveSpend(PARAMS).then(ok, ko)),
    );
  const USAGE = { input_tokens: 100, output_tokens: 10 };
  const REAL = 100 * 3 + 10 * 15;
  const settle = (r: Awaited<ReturnType<typeof reserve>>) => budget.settleSpend(r, USAGE as never);
  const cap = (micros: number) => (process.env.AI_LIMIT_INSTITUTION_MONTHLY_USD = String(micros / 1e6));
  const spentBy = async (inst: number) =>
    (await rows<{ month: string; c: string }>(sql`SELECT month::text, cost_micros c FROM ai_institution_usage WHERE institution_id = ${inst} ORDER BY month`)).map(
      (r) => [r.month, Number(r.c)] as const,
    );
  const total = async (inst: number) => (await spentBy(inst)).reduce((s, [, c]) => s + c, 0);
  const daily = async (uid: string) => (await rows<{ c: string }>(sql`SELECT cost_micros c FROM ai_usage WHERE auth_user_id = ${uid}`)).map((r) => Number(r.c));
  let MICROS = 0;

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
    budget = await import("../../src/lib/aiBudget");
    ({ audienceContext } = await import("../../src/lib/audience"));
    h.anthropicReplies(() => "Prova a pensare al prezzo.");
    const probe = await reserve((await student((await institution()).cls)).uid);
    MICROS = probe.micros;
    await budget.settleSpend(probe, null);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const k of ["AI_LIMIT_INSTITUTION_MONTHLY_USD", "AI_LIMIT_MONTHLY_USD", "AI_LIMIT_STUDENT_DAILY_USD"]) delete process.env[k];
  });
  afterAll(async () => {
    if (!h) return;
    await db.execute(sql`DELETE FROM institutions WHERE name = ${`Tetto ${run}`}`);
    await db.execute(sql`DELETE FROM materials WHERE teacher_id IN (SELECT id FROM teachers WHERE auth_user_id LIKE ${`ti-%-${run}`})`);
    await db.execute(sql`DELETE FROM teachers WHERE auth_user_id LIKE ${`ti-%-${run}`}`);
    await db.execute(sql`DELETE FROM ai_usage WHERE auth_user_id LIKE ${`ti-%-${run}`}`);
    await h.stop();
  });

  it("senza configurazione vale 20 dollari", () => {
    expect(budget.limits().institution).toBe(20_000_000);
  });

  it("un istituto al limite si ferma, studenti e docenti, e lo dice; l'altro continua", async () => {
    const [a, b] = [await institution(), await institution()];
    const [sa, sb] = [await student(a.cls), await student(b.cls)];
    await db.execute(sql`INSERT INTO ai_institution_usage (institution_id, month, cost_micros)
      VALUES (${a.inst}, date_trunc('month', now() AT TIME ZONE 'Europe/Rome')::date, 20000000)`);
    const before = h.anthropicRequests.length;
    const refused = await ask(sa.token, a.material);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toBe(MESSAGE);
    await expect(reserve(a.teacher)).rejects.toThrow(MESSAGE);
    expect(h.anthropicRequests.length).toBe(before);
    // Chi si ferma non consuma nemmeno il suo limite della giornata.
    expect(await daily(sa.uid)).toEqual([]);
    expect((await ask(sb.token, b.material)).status).toBe(200);
    expect(await total(b.inst)).toBeGreaterThan(0);
  });

  it("anche la foto dice che non e' arrivata al docente, e perche'", async () => {
    const a = await institution();
    const s = await student(a.cls);
    const key = `uploads/${s.uid}/3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b/f.jpg`;
    h.storedFiles.add(key);
    cap(0);
    const r = await h.api("/photo-corrections", { method: "POST", token: s.token, json: { imageObjectPath: `/objects/${key}`, fileName: "f.jpg", subject: "Economia" } });
    expect(r.status).toBe(429);
    expect(((await r.json()) as { error: string }).error).toMatch(/non è stata consegnata al docente.*tuo istituto.*mese prossimo.*direttamente al docente/);
  });

  it("richieste insieme, di persone diverse, non superano il tetto dell'istituto", async () => {
    const a = await institution();
    const people = await Promise.all(Array.from({ length: 12 }, () => student(a.cls)));
    cap(MICROS * 3.5);
    const results = await Promise.allSettled(people.map((p) => reserve(p.uid)));
    const passed = results.filter((r) => r.status === "fulfilled");
    expect(passed.length).toBe(3);
    for (const r of results) if (r.status === "rejected") expect((r.reason as Error).message).toBe(MESSAGE);
    expect(await total(a.inst)).toBe(MICROS * 3);
    // Delle richieste rifiutate non resta traccia nemmeno sul conto della persona.
    expect((await Promise.all(people.map((p) => daily(p.uid)))).flat()).toEqual([MICROS, MICROS, MICROS]);
    for (const r of passed) await settle(r.value);
    expect(await total(a.inst)).toBe(REAL * 3);
  });

  it("se si ferma la persona, l'istituto non paga", async () => {
    const a = await institution();
    const s = await student(a.cls);
    process.env.AI_LIMIT_STUDENT_DAILY_USD = "0.000001";
    const first = await reserve(s.uid);
    await expect(reserve(s.uid)).rejects.toThrow("Riprende domani");
    expect(await total(a.inst)).toBe(first.micros);
  });

  it("alla fine conta il costo vero, e una chiamata fallita non conta", async () => {
    const a = await institution();
    const s = await student(a.cls);
    await settle(await reserve(s.uid));
    expect([await total(a.inst), await daily(s.uid)]).toEqual([REAL, [REAL]]);
    await budget.settleSpend(await reserve(s.uid), null);
    expect([await total(a.inst), await daily(s.uid)]).toEqual([REAL, [REAL]]);
  });

  it("una richiesta a cavallo della mezzanotte italiana resta nel mese in cui e' partita", async () => {
    const a = await institution();
    const s = await student(a.cls);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-01-31T22:59:00Z") });
    const r = await reserve(s.uid);
    vi.setSystemTime(new Date("2031-01-31T23:01:00Z"));
    await settle(r);
    expect(await spentBy(a.inst)).toEqual([["2031-01-01", REAL]]);
    await settle(await reserve(s.uid));
    expect(await spentBy(a.inst)).toEqual([["2031-01-01", REAL], ["2031-02-01", REAL]]);
  });

  it("chi e' in due istituti usa il primo che ha margine, e si ferma solo se non ne ha nessuno", async () => {
    const [a, b] = [await institution(), await institution()];
    // Iscritto prima al secondo: conta l'ordine degli istituti, non delle iscrizioni.
    const s = await student(b.cls, a.cls);
    cap(MICROS * 1.5);
    await reserve(s.uid);
    expect([await total(a.inst), await total(b.inst)]).toEqual([MICROS, 0]);
    await reserve(s.uid);
    expect([await total(a.inst), await total(b.inst)]).toEqual([MICROS, MICROS]);
    await expect(reserve(s.uid)).rejects.toThrow(MESSAGE);
  });

  it("persone in due istituti, tutte insieme: nessuno stallo e nessun tetto superato", async () => {
    const [a, b] = [await institution(), await institution()];
    const people = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? student(a.cls, b.cls) : student(b.cls, a.cls))));
    cap(MICROS * 3);
    const results = await Promise.allSettled(
      people.map(async (p) => {
        const r = await reserve(p.uid);
        await new Promise((ok) => setTimeout(ok, 50));
        return r;
      }),
    );
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(6);
    for (const r of results) if (r.status === "rejected") expect((r.reason as Error).message).toBe(MESSAGE);
    expect([await total(a.inst), await total(b.inst)]).toEqual([MICROS * 3, MICROS * 3]);
  });

  it("il tetto generale ferma tutti anche se l'istituto ha margine", async () => {
    const a = await institution();
    const s = await student(a.cls);
    process.env.AI_LIMIT_MONTHLY_USD = "0";
    await expect(reserve(s.uid)).rejects.toThrow("limite di spesa di questo mese");
    expect(await total(a.inst)).toBe(0);
  });

  it("un docente senza istituto e il sistema seguono solo gli altri tetti", async () => {
    cap(0);
    const uid = `ti-${++n}-${run}`;
    await db.execute(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${uid}, 'Prof', ${`${uid}@t.it`})`);
    expect((await reserve(uid)).institution).toBeNull();
    const system = await budget.reserveSpend(PARAMS);
    expect(system.institution).toBeNull();
    await budget.settleSpend(system, null);
  });

  it("nel registro del server restano due avvisi, senza dati di persone", async () => {
    const { logger } = await import("../../src/lib/logger");
    const [warn, error] = [vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
    const a = await institution();
    const s = await student(a.cls);
    cap(MICROS * 2);
    await reserve(s.uid);
    expect(warn).not.toHaveBeenCalled();
    await reserve(s.uid);
    expect(warn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 2; i++) await expect(reserve(s.uid)).rejects.toThrow(MESSAGE);
    expect(error).toHaveBeenCalledTimes(1);
    const month = (await spentBy(a.inst))[0][0];
    const data = { institutionId: a.inst, month, spentMicros: MICROS * 2, limitMicros: MICROS * 2 };
    expect([warn.mock.calls[0][0], error.mock.calls[0][0]]).toEqual([data, data]);
  });
});

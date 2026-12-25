import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";
import { ancoraProve } from "../../../../packages/db/src/ancora-prove";

/** Il ripasso e' di uno studente, non di un nome. */
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)("Ripassi", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  let pool: typeof import("@sillabo/db").pool;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const NAME = "Marco Rossi";
  const all = async <T,>(q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];
  const id = async (q: ReturnType<typeof sql>) => (await all<{ id: number }>(q))[0].id;
  let n = 0;
  let institution = 0;
  interface Item { id: number; topic: string; status: string; studentName: string }

  function user(role: "docente" | "studente", name = NAME) {
    const uid = `rp-${++n}-${run}`;
    return { uid, token: h.tokenFor({ id: uid, email: `${uid}@t.it`, role, name }) };
  }
  async function teacher() {
    const u = user("docente", "Prof");
    return { ...u, tid: await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${u.uid}, 'Prof', ${`${u.uid}@t.it`}) RETURNING id`) };
  }
  type Teacher = Awaited<ReturnType<typeof teacher>>;
  async function material(t: Teacher) {
    const m = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${t.tid}, ${`Ripassi ${run}`}, 'Storia', '1° anno', 'Testo') RETURNING id`);
    const q = await id(sql`INSERT INTO questions (material_id, question, answer, topic, difficulty) VALUES (${m}, 'Chi?', 'Lui', 'Roma', 'facile') RETURNING id`);
    return { id: m, question: q };
  }
  async function course(t: Teacher, materials: Array<{ id: number }>) {
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${institution}, ${t.tid}, ${`Corso ${++n}`}, '1° anno', 'Prof', ${`R${n}${run.slice(-6)}`}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${t.tid}, 'coordinatore')`);
    for (const m of materials) await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${m.id}, ${cls})`);
    return cls;
  }
  const enrol = (uid: string, cls: number, at = "2026-01-10") =>
    id(sql`INSERT INTO students (class_id, auth_user_id, name, created_at) VALUES (${cls}, ${uid}, ${NAME}, ${at}) RETURNING id`);
  const item = (m: number, sid: number | null, topic: string, at = "2026-03-01", status = "da_fare") =>
    id(sql`INSERT INTO review_items (material_id, student_id, student_name, topic, due_date, status, created_at)
      VALUES (${m}, ${sid}, ${NAME}, ${topic}, '2030-01-01', ${status}, ${at}) RETURNING id`);
  const list = async (m: number, token: string, name = NAME) => {
    const res = await h.api(`/materials/${m}/review-items/${encodeURIComponent(name)}`, { token });
    return res.status === 200 ? ((await res.json()) as Item[]) : res.status;
  };
  const topics = async (m: number, token: string, name?: string) => ((await list(m, token, name)) as Item[]).map((i) => i.topic);
  const complete = async (item: number, token: string) =>
    (await h.api(`/review-items/${item}`, { method: "PATCH", token, json: { status: "completato" } })).status;
  const wrongQuiz = async (m: { id: number; question: number }, token: string) => {
    h.anthropicReplies(() => JSON.stringify({ correct: false, feedback: "Riguarda" }));
    const res = await h.api(`/materials/${m.id}/quiz-attempts`, {
      method: "POST", token, json: { studentName: NAME, answers: [{ questionId: m.question, answerText: "?" }] },
    });
    expect(res.status).toBe(201);
  };

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db, pool } = await import("@sillabo/db"));
    institution = await id(sql`INSERT INTO institutions (name, city) VALUES (${`Ripassi ${run}`}, 'Test') RETURNING id`);
  });
  afterAll(async () => {
    if (!h) return;
    await db.execute(sql`DELETE FROM materials WHERE title = ${`Ripassi ${run}`}`);
    await db.execute(sql`DELETE FROM institutions WHERE id = ${institution}`);
    await db.execute(sql`DELETE FROM teachers WHERE auth_user_id LIKE ${`rp-%-${run}`}`);
    await h.stop();
  });

  it("due studenti con lo stesso nome hanno ciascuno il proprio piano", async () => {
    const t = await teacher();
    const m = await material(t);
    const cls = await course(t, [m]);
    const [a, b] = [user("studente"), user("studente")];
    await enrol(a.uid, cls);
    await enrol(b.uid, cls);
    await wrongQuiz(m, a.token);
    const mine = (await list(m.id, a.token)) as Item[];
    expect(mine.map((i) => i.topic)).toEqual(["Roma", "Roma", "Roma"]);
    expect(mine[0]).not.toHaveProperty("studentId");
    expect(await list(m.id, b.token)).toEqual([]);
    expect(await complete(mine[0].id, b.token)).toBe(404);

    // Il quiz e il piano dell'uno non toccano i ripassi dell'altro.
    await wrongQuiz(m, b.token);
    const day = new Date(Date.now() + 20 * 864e5).toISOString().slice(0, 10);
    const exam = await id(sql`INSERT INTO exam_dates (class_id, material_id, title, exam_date, subject)
      VALUES (${cls}, ${m.id}, 'Verifica', ${day}, 'Storia') RETURNING id`);
    expect((await h.api(`/exam-dates/${exam}/plan`, { method: "POST", token: b.token })).status).toBe(201);
    expect(((await list(m.id, a.token)) as Item[]).map((i) => i.id)).toEqual(mine.map((i) => i.id));
    expect(await list(m.id, b.token)).toHaveLength(3);
    expect(await complete(mine[0].id, a.token)).toBe(200);
  });

  it("il docente vede quelli degli studenti delle sue classi, anche se il materiale e' condiviso", async () => {
    const [t1, t2] = [await teacher(), await teacher()];
    const m = await material(t1);
    const s1 = user("studente");
    await item(m.id, await enrol(s1.uid, await course(t1, [m])), "Del primo");
    await item(m.id, await enrol(user("studente").uid, await course(t2, [m])), "Del secondo");
    expect(await topics(m.id, t1.token)).toEqual(["Del primo"]);
    expect(await topics(m.id, t2.token)).toEqual(["Del secondo"]);
    expect(await list(m.id, (await teacher()).token)).toBe(404);

    const before = h.anthropicRequests.length;
    h.anthropicReplies(() => "Ecco.");
    expect((await h.api(`/assistant`, { method: "POST", token: t1.token, json: { question: "Come va?", history: [] } })).status).toBe(200);
    expect(JSON.stringify(h.anthropicRequests.slice(before))).toContain("RIPASSI IN SOSPESO: 1 (completati: 0)");
  });

  it("chi usa lo stesso materiale in due corsi vede tutto una volta sola", async () => {
    const t = await teacher();
    const m = await material(t);
    const s = user("studente");
    const [e1, e2] = [await enrol(s.uid, await course(t, [m])), await enrol(s.uid, await course(t, [m]))];
    await item(m.id, e1, "Comune");
    await item(m.id, e2, "Comune");
    await item(m.id, e2, "Solo nel secondo");
    const seen = (await list(m.id, s.token)) as Item[];
    expect(seen.map((i) => i.topic).sort()).toEqual(["Comune", "Solo nel secondo"]);
    for (const i of seen) expect(await complete(i.id, s.token)).toBe(200);
    expect(((await list(m.id, s.token)) as Item[]).map((i) => i.status)).toEqual(["completato", "completato"]);
  });

  it("cambiare nome non tocca i ripassi di un omonimo, e i propri restano", async () => {
    const t = await teacher();
    const m = await material(t);
    const cls = await course(t, [m]);
    const [a, b] = [user("studente"), user("studente")];
    await item(m.id, await enrol(a.uid, cls), "Di A");
    await item(m.id, await enrol(b.uid, cls), "Di B");
    expect((await h.api(`/students/me`, { method: "PATCH", token: a.token, json: { name: "Marco Rossi Neri" } })).status).toBe(200);
    expect(await list(m.id, a.token)).toMatchObject([{ topic: "Di A", studentName: "Marco Rossi Neri" }]);
    expect(await list(m.id, b.token)).toMatchObject([{ topic: "Di B", studentName: NAME }]);
    expect(await topics(m.id, t.token, "Marco Rossi Neri")).toEqual(["Di A"]);
  });

  it("togliere uno studente toglie i suoi ripassi e lascia quelli dell'omonimo", async () => {
    const t = await teacher();
    const m = await material(t);
    const cls = await course(t, [m]);
    const [a, b] = [user("studente"), user("studente")];
    const sid = await enrol(a.uid, cls);
    await item(m.id, sid, "Di A");
    await item(m.id, await enrol(b.uid, cls), "Di B");
    expect((await h.api(`/students/${sid}`, { method: "DELETE", token: t.token })).status).toBe(204);
    expect(await all(sql`SELECT topic FROM review_items WHERE material_id = ${m.id}`)).toEqual([{ topic: "Di B" }]);
  });

  it("le righe piu' vecchie non si mostrano finche' non si sa di chi sono", async () => {
    const t = await teacher();
    const [alone, twins] = [await material(t), await material(t)];
    const s = user("studente");
    const cls = await course(t, [alone, twins]);
    const sid = await enrol(s.uid, cls);
    await enrol(user("studente").uid, await course(t, [twins]));
    const known = await item(alone.id, null, "Suo");
    await item(alone.id, null, "Precedente", "2025-12-01");
    await item(alone.id, null, "Ripianificato");
    await item(alone.id, sid, "Ripianificato", "2026-03-05", "completato");
    await item(twins.id, null, "Di chi?");
    expect(await topics(alone.id, s.token)).toEqual(["Ripianificato"]);
    expect(await topics(alone.id, t.token)).toEqual(["Ripianificato"]);
    expect(await complete(known, s.token)).toBe(404);

    const client = await pool.connect();
    try {
      const counted = (await ancoraProve(client, false)).at(-1)!;
      expect(counted).toMatchObject({ voce: "Ripassi", scritte: 0 });
      expect(await topics(alone.id, s.token)).toEqual(["Ripianificato"]);
      expect((await ancoraProve(client, true)).at(-1)!.scritte).toBe(counted.assegnabili);
    } finally {
      client.release();
    }
    expect((await topics(alone.id, s.token)).sort()).toEqual(["Ripianificato", "Suo"]);
    expect(await list(twins.id, s.token)).toEqual([]);
    expect(await complete(known, s.token)).toBe(200);
  });
});

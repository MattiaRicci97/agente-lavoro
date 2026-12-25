import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";

/**
 * Lo stesso materiale in due corsi dello stesso studente: la prova va al corso
 * che sceglie lui, e con lei tutto cio' che ne discende.
 */
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)("A quale corso va una prova", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const rows = async <T,>(q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];
  const id = async (q: ReturnType<typeof sql>) => (await rows<{ id: number }>(q))[0].id;

  interface Course { teacher: number; institution: number; cls: number; token: string; student: number }
  let primo: Course;
  let secondo: Course;
  let estraneo: Course;
  let anna = "";
  let bruno = "";
  let shared = 0;
  let question = 0;
  const uid = (who: string) => `dc-${who}-${run}`;

  /** Ogni corso ha il suo istituto: la scala dei voti dice da quale dei due viene la prova. */
  async function course(tag: string, scale: string): Promise<Course> {
    const token = h.tokenFor({ id: uid(tag), email: `${uid(tag)}@t.it`, role: "docente", name: `Prof ${tag}` });
    const teacher = await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${uid(tag)}, ${`Prof ${tag}`}, ${`${uid(tag)}@t.it`}) RETURNING id`);
    const institution = await id(sql`INSERT INTO institutions (name, city, kind, grade_scale) VALUES (${`${tag} ${run}`}, 'Test', 'universita', ${scale}) RETURNING id`);
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${institution}, ${teacher}, ${tag}, '1° anno Triennale', ${`Prof ${tag}`}, ${`${tag[0]}${run.slice(-7)}`}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${teacher}, 'coordinatore')`);
    const student = await id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${cls}, ${uid("anna")}, 'Anna Neri') RETURNING id`);
    return { teacher, institution, cls, token, student };
  }
  const post = async (path: string, json: unknown, token = anna) => {
    const res = await h.api(path, { method: "POST", token, json });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const get = async <T,>(path: string, token: string) => (await (await h.api(path, { token })).json()) as T;
  const exam = (type = "problema", recoverySet: number | null = null) =>
    id(sql`INSERT INTO written_exams (material_id, exam_type, prompt, assigned_by_teacher_id, status, recovery_set_id)
      VALUES (${shared}, ${type}, 'Traccia', ${primo.teacher}, 'assegnato', ${recoverySet}) RETURNING id`);
  const audio = (token: string) => `/objects/uploads/${token}/3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b/v.webm`;

  /** Senza scelta, o con un corso sbagliato, si ferma prima dell'assistente. */
  async function refuses(path: string, json: Record<string, unknown>) {
    const calls = h.anthropicRequests.length;
    const missing = await post(path, json);
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain("Scegli il corso");
    for (const classId of [estraneo.cls, 999999999, String(secondo.cls), "x"]) {
      expect((await post(path, { ...json, classId })).status).toBe(400);
    }
    expect(h.anthropicRequests.length).toBe(calls);
  }

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
    anna = h.tokenFor({ id: uid("anna"), email: `${uid("anna")}@t.it`, role: "studente", name: "Anna Neri" });
    bruno = h.tokenFor({ id: uid("bruno"), email: `${uid("bruno")}@t.it`, role: "studente", name: "Bruno Blu" });
    primo = await course("Primo", "trentesimi");
    secondo = await course("Secondo", "centesimi");
    // Un altro corso di Anna, che pero' non usa il materiale.
    estraneo = await course("Terzo", "decimi");
    await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${secondo.cls}, ${uid("bruno")}, 'Bruno Blu')`);
    shared = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${primo.teacher}, ${`Comune ${run}`}, 'Economia', '1° anno Triennale', 'La domanda cala quando il prezzo sale.') RETURNING id`);
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${shared}, ${primo.cls}), (${shared}, ${secondo.cls})`);
    const objective = await id(sql`SELECT id FROM learning_objectives WHERE institution_id IS NULL ORDER BY id LIMIT 1`);
    question = await id(sql`INSERT INTO questions (material_id, question, answer, topic, difficulty, objective_id)
      VALUES (${shared}, 'Che cosa accade?', 'Cala', 'Domanda', 'medio', ${objective}) RETURNING id`);
  });
  beforeEach(() =>
    h.anthropicReplies(() => JSON.stringify({ correct: true, feedback: "ok", grade: 7, reply: "Parlami della domanda.", finished: false,
      diagnosis: [{ exercise: "1", objectiveCode: null, outcome: "parziale", errorType: "concettuale", evidence: "" }] })),
  );
  afterAll(async () => {
    if (!h) return;
    const all = [primo, secondo, estraneo];
    await db.execute(sql`DELETE FROM materials WHERE id = ${shared}`);
    for (const c of all) {
      await db.execute(sql`DELETE FROM diagnosis_items WHERE class_id = ${c.cls}`);
      await db.execute(sql`DELETE FROM institutions WHERE id = ${c.institution}`);
      await db.execute(sql`DELETE FROM teachers WHERE id = ${c.teacher}`);
    }
    await h.stop();
  });

  it("il quiz va al corso scelto, e li' resta la pratica", async () => {
    const path = `/materials/${shared}/quiz-attempts`;
    const json = { studentName: "Anna Neri", answers: [{ questionId: question, answerText: "Cala" }] };
    await refuses(path, json);
    const done = await post(path, { ...json, classId: secondo.cls });
    expect(done.status).toBe(201);
    expect(await rows(sql`SELECT class_id FROM quiz_attempts WHERE material_id = ${shared}`)).toEqual([{ class_id: secondo.cls }]);
    expect(await rows(sql`SELECT student_id FROM mastery_events WHERE source_kind = 'quiz' AND source_id = ${done.body.id}`)).toEqual([{ student_id: secondo.student }]);
    expect(await get<unknown[]>(path, secondo.token)).toHaveLength(1);
    expect(await get<unknown[]>(path, primo.token)).toHaveLength(0);
  });

  it("l'interrogazione comincia nel corso scelto e ci resta", async () => {
    const path = `/materials/${shared}/oral-sessions`;
    await refuses(path, { studentName: "Anna Neri" });
    const started = await post(path, { studentName: "Anna Neri", classId: secondo.cls });
    expect(started.status).toBe(201);
    // Le risposte non chiedono piu' nulla, e chi la guarda e' il docente giusto.
    h.anthropicReplies(() => JSON.stringify({ reply: "Bene.", finished: true, grade: 8, feedback: "ok" }));
    expect((await post(`/oral-sessions/${started.body.id}/messages`, { content: "Cala." })).status).toBe(200);
    expect(await rows(sql`SELECT class_id, grade_scale, status FROM oral_sessions WHERE id = ${started.body.id}`)).toEqual([
      { class_id: secondo.cls, grade_scale: "centesimi", status: "completata" },
    ]);
    expect((await h.api(`/oral-sessions/${started.body.id}`, { token: primo.token })).status).toBe(404);
    const sign = (c: Course) => post(`/oral-sessions/${started.body.id}/validate`, { grade: 78, feedback: "ok" }, c.token);
    expect((await sign(primo)).status).toBe(404);
    expect((await sign(secondo)).status).toBe(200);
  });

  it("il compito scritto va al corso scelto, con scala e diagnosi di quel corso", async () => {
    const e = await exam();
    const [mine] = (await get<Array<{ id: number; classIds: number[] }>>(`/materials/${shared}/written-exams`, anna)).filter((x) => x.id === e);
    expect(mine.classIds).toEqual([primo.cls, secondo.cls]);
    await refuses(`/written-exams/${e}/submit`, { studentAnswer: "svolto" });
    const sent = await post(`/written-exams/${e}/submit`, { studentAnswer: "svolto", classId: secondo.cls });
    expect(sent.status).toBe(201);
    expect(await rows(sql`SELECT class_id, grade_scale FROM written_exam_submissions WHERE exam_id = ${e}`)).toEqual([{ class_id: secondo.cls, grade_scale: "centesimi" }]);
    expect(await rows(sql`SELECT class_id, student_id FROM diagnosis_items WHERE source_kind = 'scritto' AND source_id = ${sent.body.id}`)).toEqual([
      { class_id: secondo.cls, student_id: secondo.student },
    ]);
    // Chi ha gia' consegnato si sente dire questo, non di scegliere.
    expect((await post(`/written-exams/${e}/submit`, { studentAnswer: "ancora" })).status).toBe(409);
    const sign = (c: Course) => post(`/written-submissions/${sent.body.id}/validate`, { grade: 78, feedback: "ok", diagnosis: [] }, c.token);
    expect((await sign(primo)).status).toBe(404);
    expect((await sign(secondo)).status).toBe(200);
  });

  it("anche l'esposizione a voce va al corso scelto", async () => {
    const e = await exam("esposizione");
    const json = { audioObjectPath: audio(uid("anna")), audioSeconds: 30 };
    await refuses(`/written-exams/${e}/submit`, json);
    expect((await post(`/written-exams/${e}/submit`, { ...json, classId: secondo.cls })).status).toBe(201);
    expect(await rows(sql`SELECT class_id, grade_scale FROM written_exam_submissions WHERE exam_id = ${e}`)).toEqual([{ class_id: secondo.cls, grade_scale: "centesimi" }]);
  });

  it("la verifica di riscontro va al corso di quel recupero, senza chiedere", async () => {
    const objective = await id(sql`SELECT id FROM learning_objectives WHERE institution_id IS NULL ORDER BY id LIMIT 1`);
    const set = await id(sql`INSERT INTO recovery_sets (class_id, source_kind, title, status) VALUES (${secondo.cls}, 'scritto', 'Recupero', 'approvato') RETURNING id`);
    const q = await id(sql`INSERT INTO recovery_questions (recovery_set_id, objective_id, question, answer) VALUES (${set}, ${objective}, 'D', 'R') RETURNING id`);
    await db.execute(sql`INSERT INTO recovery_items (recovery_set_id, student_id, objective_id, question_id, round, due_date)
      VALUES (${set}, ${secondo.student}, ${objective}, ${q}, 1, '2026-01-01')`);
    const e = await exam("problema", set);
    const [mine] = (await get<Array<{ id: number; classIds: number[] }>>(`/materials/${shared}/written-exams`, anna)).filter((x) => x.id === e);
    expect(mine?.classIds).toEqual([secondo.cls]);
    expect((await post(`/written-exams/${e}/submit`, { studentAnswer: "svolto", classId: primo.cls })).status).toBe(400);
    expect((await post(`/written-exams/${e}/submit`, { studentAnswer: "svolto" })).status).toBe(201);
    expect(await rows(sql`SELECT class_id FROM written_exam_submissions WHERE exam_id = ${e}`)).toEqual([{ class_id: secondo.cls }]);
  });

  it("la foto con un materiale di due corsi chiede a quale mandarla", async () => {
    const photo = { imageObjectPath: audio(uid("anna")).replace("v.webm", "f.jpg"), fileName: "f.jpg", subject: "Economia", materialId: shared };
    const missing = await post(`/photo-corrections`, photo);
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain("Scegli il corso");
    // La foto non esiste davvero: con il corso scelto ci si ferma dopo, a leggerla.
    expect((await post(`/photo-corrections`, { ...photo, classId: secondo.cls })).body.error).toContain("Impossibile leggere la foto");
  });

  it("chi ha il materiale in un corso solo non deve scegliere nulla", async () => {
    const quiz = { studentName: "Bruno Blu", answers: [{ questionId: question, answerText: "Cala" }] };
    expect((await post(`/materials/${shared}/quiz-attempts`, quiz, bruno)).status).toBe(201);
    expect((await post(`/materials/${shared}/oral-sessions`, { studentName: "Bruno Blu" }, bruno)).status).toBe(201);
    expect((await post(`/written-exams/${await exam()}/submit`, { studentAnswer: "svolto" }, bruno)).status).toBe(201);
  });

  it("leggere il materiale e le domande non chiede un corso", async () => {
    for (const path of [`/materials/${shared}`, `/materials/${shared}/quiz-set`, `/materials/${shared}/written-exams`]) {
      expect((await h.api(path, { token: anna })).status).toBe(200);
    }
  });

  type Participation = {
    classes: Array<{ notOpened: string[] }>;
    assignments: Array<{ id: number; expected: number; submitted: number; deliveredElsewhere: number; missing: Array<{ name: string }> }>;
  };
  const participation = (c: Course) => get<Participation>(`/materials/${shared}/participation`, c.token);

  it("ogni docente conta le consegne arrivate alle sue classi", async () => {
    const e = await exam();
    const seen = async (c: Course) => {
      const a = (await participation(c)).assignments.find((x) => x.id === e)!;
      const [t] = (await get<Array<Record<string, number>>>(`/materials/${shared}/written-exams`, c.token)).filter((x) => x.id === e);
      return { expected: a.expected, submitted: a.submitted, missing: a.missing.map((m) => m.name), count: t.submissionsCount, open: t.toValidateCount, others: t.otherSubmissionsCount, elsewhere: a.deliveredElsewhere };
    };
    expect(await seen(primo)).toMatchObject({ expected: 1, submitted: 0, missing: ["Anna Neri"] });
    expect((await post(`/written-exams/${e}/submit`, { studentAnswer: "svolto", classId: secondo.cls })).status).toBe(201);
    expect(await seen(secondo)).toEqual({ expected: 2, submitted: 1, missing: ["Bruno Blu"], count: 1, open: 1, others: 0, elsewhere: 0 });
    // Per l'altro docente Anna non ha consegnato e non manca.
    expect(await seen(primo)).toEqual({ expected: 0, submitted: 0, missing: [], count: 0, open: 0, others: 1, elsewhere: 1 });
  });

  it("chi apre il materiale risulta averlo aperto in tutti i suoi corsi", async () => {
    await h.api(`/materials/${shared}`, { token: anna });
    // L'annotazione avviene subito dopo la risposta: un attimo di margine.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await participation(primo)).classes[0].notOpened).toEqual([]);
    expect((await participation(secondo)).classes[0].notOpened).toEqual(["Bruno Blu"]);
  });
});

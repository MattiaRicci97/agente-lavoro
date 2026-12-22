import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";

/**
 * Due scuole sulla stessa piattaforma: chi sta in una non vede e non tocca
 * nulla dell'altra, e uno studente non entra nelle prove di un compagno.
 */
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)("Isolamento fra scuole, classi e studenti", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;

  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const one = async <T,>(q: ReturnType<typeof sql>): Promise<T> => (await db.execute(q)).rows[0] as T;
  const id = async (q: ReturnType<typeof sql>) => (await one<{ id: number }>(q)).id;

  type School = { institution: number; teacher: number; cls: number; token: string };
  let a: School;
  let b: School;
  let newcomer = "";
  let anna = "";
  let bruno = "";
  let carla = "";
  let material = 0;
  let shared = 0;
  let question = 0;
  let quizQuestionB = 0;

  async function school(tag: string): Promise<School> {
    const uid = `acc-${tag}-${run}`;
    const token = h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "docente", name: `Prof ${tag}` });
    const institution = await id(sql`INSERT INTO institutions (name, city) VALUES (${`Liceo ${tag} ${run}`}, 'Test') RETURNING id`);
    const teacher = await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${uid}, ${`Prof ${tag}`}, ${`${uid}@t.it`}) RETURNING id`);
    await db.execute(sql`INSERT INTO institution_members (institution_id, teacher_id, role) VALUES (${institution}, ${teacher}, 'amministratore')`);
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${institution}, ${teacher}, ${`3${tag}`}, '3ª Superiore', ${`Prof ${tag}`}, ${`${tag}${run.slice(-7)}`}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${teacher}, 'coordinatore')`);
    return { institution, teacher, cls, token };
  }
  async function student(name: string, cls: number, bes = false): Promise<string> {
    const uid = `acc-${name}-${run}`;
    await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name, bes_dsa) VALUES (${cls}, ${uid}, ${`${name} Test`}, ${bes})`);
    return h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "studente", name: `${name} Test` });
  }

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
    a = await school("A");
    b = await school("B");
    const uid = `acc-new-${run}`;
    newcomer = h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "docente", name: "Nuovo" });
    await db.execute(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${uid}, 'Nuovo', ${`${uid}@t.it`})`);
    anna = await student("Anna", a.cls, true);
    bruno = await student("Bruno", a.cls);
    carla = await student("Carla", b.cls);
    material = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${a.teacher}, ${"Dante " + run}, 'Italiano', '3ª Superiore', 'Nel mezzo del cammin di nostra vita.') RETURNING id`);
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${material}, ${a.cls})`);
    // Un materiale usato da entrambe le classi (docenti che lo condividono).
    shared = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${a.teacher}, ${"Petrarca " + run}, 'Italiano', '3ª Superiore', 'Voi ch ascoltate in rime sparse il suono.') RETURNING id`);
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${shared}, ${a.cls}), (${shared}, ${b.cls})`);
    question = await id(sql`INSERT INTO questions (material_id, question, answer, topic, difficulty, status, author_type)
      VALUES (${material}, 'Chi guida Dante?', 'Virgilio', 'Inferno', 'facile', 'approvata', 'docente') RETURNING id`);
    const matB = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${b.teacher}, ${"Boccaccio " + run}, 'Italiano', '3ª Superiore', 'Decameron.') RETURNING id`);
    quizQuestionB = await id(sql`INSERT INTO questions (material_id, question, answer, topic, difficulty, status, author_type)
      VALUES (${matB}, 'Domanda segreta di B', 'Risposta segreta di B', 'Decameron', 'facile', 'bozza', 'docente') RETURNING id`);
  });

  afterAll(async () => {
    if (!h) return;
    await db.execute(sql`DELETE FROM materials WHERE teacher_id IN (${a.teacher}, ${b.teacher})`);
    await db.execute(sql`DELETE FROM institutions WHERE name LIKE ${`%${run}`}`);
    await db.execute(sql`DELETE FROM teachers WHERE auth_user_id LIKE ${`acc-%-${run}`}`);
    await h.stop();
  });

  const status = async (path: string, token: string, method = "GET", json?: unknown) =>
    (await h.api(path, { method, token, json })).status;

  it("un docente vede solo i propri istituti; chi e' nuovo non ne vede nessuno", async () => {
    const mine = (await (await h.api(`/institutions`, { token: a.token })).json()) as Array<{ id: number }>;
    expect(mine.map((i) => i.id)).toEqual([a.institution]);
    expect(await (await h.api(`/institutions`, { token: newcomer })).json()).toEqual([]);
  });

  it("dashboard, licenza e moduli sono chiusi a chi e' di un'altra scuola", async () => {
    expect(await status(`/institutions/${a.institution}/dashboard`, b.token)).toBe(404);
    expect(await status(`/institutions/${a.institution}/license`, b.token)).toBe(404);
    expect(await status(`/institutions/${a.institution}/modules`, b.token)).toBe(404);
    const { id: moduleId } = await one<{ id: number }>(sql`SELECT id FROM modules ORDER BY id LIMIT 1`);
    expect(await status(`/institutions/${a.institution}/modules/${moduleId}`, b.token, "PATCH", { active: true })).toBe(404);
    expect(await status(`/institutions/${a.institution}/modules/${moduleId}`, a.token, "PATCH", { active: true })).toBe(200);
    expect(await status(`/institutions/${a.institution}/license`, a.token)).toBe(200);
  });

  it("non si crea una classe in un istituto altrui", async () => {
    expect(await status(`/classes`, b.token, "POST", { institutionId: a.institution, name: "X", gradeLevel: "1ª Superiore" })).toBe(403);
    expect(await status(`/classes`, a.token, "POST", { institutionId: a.institution, name: "X", gradeLevel: "1ª Superiore" })).toBe(201);
  });

  it("le domande di un materiale sono solo di chi ci lavora", async () => {
    for (const [path, method, json] of [
      [`/materials/${material}/questions`, "GET", undefined],
      [`/materials/${material}/generate-questions`, "POST", {}],
      [`/materials/${material}/questions/approve-all`, "POST", {}],
      [`/materials/${material}/questions`, "POST", { question: "x", answer: "y", topic: "z" }],
      [`/questions/${question}`, "PATCH", { question: "modificata" }],
      [`/questions/${question}/approve`, "POST", {}],
      [`/questions/${question}`, "DELETE", undefined],
      [`/materials/${material}/simplify`, "POST", {}],
      [`/materials/${material}/printable-exam`, "POST", { examType: "tema" }],
    ] as const) {
      expect(await status(path, b.token, method, json), `${method} ${path}`).toBe(404);
    }
    expect(await status(`/materials/${material}/questions`, carla)).toBe(404);
    expect(await status(`/materials/${material}/questions`, a.token)).toBe(200);
  });

  it("lo studente riceve le domande senza la risposta", async () => {
    const res = await h.api(`/materials/${material}/questions`, { token: anna });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("Virgilio");
  });

  it("un materiale si condivide solo con le proprie classi", async () => {
    const res = await h.api(`/materials`, {
      method: "POST",
      token: b.token,
      json: { title: "Intruso", subject: "Italiano", gradeLevel: "3ª Superiore", content: "Testo abbastanza lungo.", classIds: [a.cls] },
    });
    expect(res.status).toBe(403);
  });

  it("i compagni non si vedono la segnalazione BES/DSA", async () => {
    const asStudent = (await (await h.api(`/classes/${a.cls}/students`, { token: bruno })).json()) as Array<{ besDsa: boolean }>;
    expect(asStudent.length).toBe(2);
    expect(asStudent.some((s) => s.besDsa)).toBe(false);
    const asTeacher = (await (await h.api(`/classes/${a.cls}/students`, { token: a.token })).json()) as Array<{ besDsa: boolean }>;
    expect(asTeacher.some((s) => s.besDsa)).toBe(true);
  });

  it("l'interrogazione di uno studente e' solo sua", async () => {
    h.anthropicReplies(() => JSON.stringify({ reply: "Parlami di Dante.", finished: false, grade: null, feedback: null }));
    const started = await h.api(`/materials/${material}/oral-sessions`, { method: "POST", token: anna, json: { studentName: "Anna Test" } });
    expect(started.status).toBe(201);
    const { id: session } = (await started.json()) as { id: number };
    expect(await status(`/oral-sessions/${session}`, anna)).toBe(200);
    expect(await status(`/oral-sessions/${session}`, bruno)).toBe(404);
    expect(await status(`/oral-sessions/${session}/messages`, bruno, "POST", { content: "mi intrometto" })).toBe(404);
    expect(await status(`/oral-sessions/${session}`, a.token)).toBe(200);
    expect(await status(`/oral-sessions/${session}`, b.token)).toBe(404);
    const others = (await (await h.api(`/materials/${material}/oral-sessions/history`, { token: bruno })).json()) as unknown[];
    expect(others).toEqual([]);
  });

  it("se l'assistente non risponde l'interrogazione non lascia messaggi a meta'", async () => {
    h.anthropicReplies(() => "non e' json");
    expect(await status(`/materials/${shared}/oral-sessions`, anna, "POST", { studentName: "Anna Test" })).toBe(502);
    const { n } = await one<{ n: number }>(sql`SELECT count(*)::int AS n FROM oral_sessions WHERE material_id = ${shared}`);
    expect(n).toBe(0);
  });

  it("su un materiale condiviso ognuno corregge solo la propria classe", async () => {
    const session = await id(sql`INSERT INTO oral_sessions (material_id, auth_user_id, class_id, student_name, status, grade)
      VALUES (${shared}, ${`acc-Anna-${run}`}, ${a.cls}, 'Anna Test', 'completata', 7) RETURNING id`);
    const exam = await id(sql`INSERT INTO written_exams (material_id, exam_type, prompt) VALUES (${shared}, 'tema', 'Traccia') RETURNING id`);
    const sub = await id(sql`INSERT INTO written_exam_submissions (exam_id, auth_user_id, student_name, class_id, answer)
      VALUES (${exam}, ${`acc-Anna-${run}`}, 'Anna Test', ${a.cls}, 'Svolgimento') RETURNING id`);
    const seenByB = (await (await h.api(`/validations/pending`, { token: b.token })).json()) as { total: number };
    expect(seenByB.total).toBe(0);
    expect(await status(`/oral-sessions/${session}/validate`, b.token, "POST", { grade: 4 })).toBe(404);
    expect(await status(`/written-submissions/${sub}/validate`, b.token, "POST", { grade: 4 })).toBe(404);
    const seenByA = (await (await h.api(`/validations/pending`, { token: a.token })).json()) as { total: number };
    expect(seenByA.total).toBe(2);
  });

  it("il quiz non corregge domande di altri materiali", async () => {
    h.anthropicReplies(() => JSON.stringify({ correct: true, feedback: "Bene" }));
    const res = await h.api(`/materials/${material}/quiz-attempts`, {
      method: "POST",
      token: anna,
      json: { studentName: "Anna Test", answers: [{ questionId: quizQuestionB, answerText: "?" }] },
    });
    expect(await res.text()).not.toContain("Domanda segreta di B");
  });

  it("rifare un quiz ripianifica il ripasso, non lo moltiplica", async () => {
    h.anthropicReplies(() => JSON.stringify({ correct: false, feedback: "Riguarda" }));
    for (let i = 0; i < 2; i++) {
      expect(
        await status(`/materials/${material}/quiz-attempts`, bruno, "POST", {
          studentName: "Bruno Test",
          answers: [{ questionId: question, answerText: "Beatrice" }],
        }),
      ).toBe(201);
    }
    const { n } = await one<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM review_items WHERE material_id = ${material} AND student_name = 'Bruno Test' AND status = 'da_fare'`,
    );
    expect(n).toBe(3);
  });

  it("all'assistente del docente non arrivano nomi ne' BES/DSA, ma il docente li rilegge", async () => {
    const before = h.anthropicRequests.length;
    h.anthropicReplies((r) => `Su ${/Studente \d+/.exec(String(r.messages.at(-1) && JSON.stringify(r.messages.at(-1))))?.[0]} riprenderei l'Inferno.`);
    const res = await h.api(`/assistant`, { method: "POST", token: a.token, json: { question: "Come va Bruno Test?", history: [] } });
    expect(res.status).toBe(200);
    const sent = JSON.stringify(h.anthropicRequests.slice(before));
    for (const forbidden of ["Bruno", "Anna", "BES", "DSA"]) expect(sent).not.toContain(forbidden);
    expect(((await res.json()) as { answer: string }).answer).toContain("Bruno Test");
  });

  it("la consegna scritta resta anche se l'assistente non risponde", async () => {
    const exam = await id(sql`INSERT INTO written_exams (material_id, exam_type, prompt) VALUES (${material}, 'tema', 'Traccia') RETURNING id`);
    h.anthropicReplies(() => "guasto");
    expect(await status(`/written-exams/${exam}/submit`, anna, "POST", { studentAnswer: "Il mio tema, scritto in due ore." })).toBe(201);
    const row = await one<{ answer: string; ai_grade: number | null }>(sql`SELECT answer, ai_grade FROM written_exam_submissions WHERE exam_id = ${exam}`);
    expect(row.answer).toContain("due ore");
    expect(row.ai_grade).toBeNull();
  });

  it("gli errori interni non mostrano le query, e un JSON rotto e' un errore di chi lo manda", async () => {
    const res = await h.api(`/classes`, { method: "POST", token: a.token, json: { institutionId: 9_999_999_999, name: "X", gradeLevel: "Y" } });
    expect(await res.text()).not.toMatch(/insert into|select |params/i);
    const bad = await h.api(`/classes`, { method: "POST", token: a.token, headers: { "content-type": "application/json" }, body: "{rotto" });
    expect(bad.status).toBe(400);
  });

  it("chi e' gia' in una classe non puo' essere approvato in un'altra: il docente lo legge chiaro", async () => {
    const req = await id(sql`INSERT INTO class_join_requests (class_id, auth_user_id, student_name) VALUES (${b.cls}, ${`acc-Anna-${run}`}, 'Anna Test') RETURNING id`);
    const res = await h.api(`/join-requests/${req}/approve`, { method: "POST", token: b.token, json: {} });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("un'altra classe");
  });

  it("correggere un giudizio gia' approvato lo riporta in bozza", async () => {
    const scr = await id(sql`INSERT INTO scrutini (class_id, label) VALUES (${a.cls}, 'Primo') RETURNING id`);
    const annaId = await id(sql`SELECT id FROM students WHERE auth_user_id = ${`acc-Anna-${run}`}`);
    const entry = await id(sql`INSERT INTO scrutinio_entries (scrutinio_id, student_id, student_name, summary, giudizio, status)
      VALUES (${scr}, ${annaId}, 'Anna Test', ${JSON.stringify({ bySubject: [], overallAverage: null, gradesCount: 0, trend: null, practice: { attempts: 0, accuracyPercent: null } })}::jsonb, 'Buono.', 'approvato') RETURNING id`);
    const res = await h.api(`/scrutinio-entries/${entry}`, { method: "PATCH", token: a.token, json: { giudizio: "Ottimo." } });
    expect(((await res.json()) as { status: string }).status).toBe("bozza");
    h.anthropicReplies(() => JSON.stringify({ giudizio: "[Nome] ha svolto poche prove." }));
    const before = h.anthropicRequests.length;
    const draft = await h.api(`/scrutinio-entries/${entry}/draft`, { method: "POST", token: a.token, json: {} });
    expect(JSON.stringify(h.anthropicRequests.slice(before))).not.toContain("Anna");
    expect(((await draft.json()) as { aiDraft: string }).aiDraft).toBe("Anna Test ha svolto poche prove.");
  });

  it("dopo una cancellazione il codice del nuovo obiettivo non si scontra con quelli rimasti", async () => {
    const add = async (title: string) => {
      const res = await h.api(`/institutions/${a.institution}/objectives`, {
        method: "POST",
        token: a.token,
        json: { subject: "Italiano", gradeLevel: "3ª Superiore", title, description: "Descrizione di prova" },
      });
      expect(res.status, title).toBe(201);
      return ((await res.json()) as { id: number }).id;
    };
    const first = await add("Primo obiettivo");
    await add("Secondo obiettivo");
    await db.execute(sql`DELETE FROM learning_objectives WHERE id = ${first}`);
    await add("Terzo obiettivo");
  });

  it("non si consegna il file caricato da un altro", async () => {
    const theirs = `/objects/uploads/acc-Bruno-${run}/3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b/foto.jpg`;
    const json = { imageObjectPath: theirs, fileName: "foto.jpg", subject: "Italiano", gradeLevel: "" };
    expect(await status(`/photo-corrections`, anna, "POST", json)).toBe(400);
    const material = { title: "x", subject: "Italiano", gradeLevel: "3ª Superiore", fileUrl: theirs, fileName: "foto.pdf", classIds: [] };
    expect(await status(`/materials`, a.token, "POST", material)).toBe(400);
  });
});

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";
import { ancoraProve } from "../../../../packages/db/src/ancora-prove";
import { CAN_READ_UPLOAD_SQL } from "../../../../packages/db/src/uploadAccess";

/** Una prova senza corso la vede chi l'ha fatta, nessun docente; e come le si ridà un corso. */
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)("Prove senza corso", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  let pool: typeof import("@sillabo/db").pool;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const one = async <T,>(q: ReturnType<typeof sql>): Promise<T> => (await db.execute(q)).rows[0] as T;
  const id = async (q: ReturnType<typeof sql>) => (await one<{ id: number }>(q)).id;
  const get = async <T,>(path: string, token: string) => (await (await h.api(path, { token })).json()) as T;
  let n = 0;
  let institution = 0;

  interface Teacher { tid: number; uid: string; token: string }
  async function teacher(): Promise<Teacher> {
    const uid = `sc-t${++n}-${run}`;
    const token = h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "docente", name: "Prof" });
    return { uid, token, tid: await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${uid}, 'Prof', ${`${uid}@t.it`}) RETURNING id`) };
  }
  async function course(t: Teacher, material?: number) {
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${institution}, ${t.tid}, ${`Corso ${++n}`}, '1° anno', 'Prof', ${`S${n}${run.slice(-6)}`}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${t.tid}, 'coordinatore')`);
    const mat = material ?? (await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${t.tid}, ${`Dispensa ${run}`}, 'Economia', '1° anno', 'Testo') RETURNING id`));
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${mat}, ${cls})`);
    return { cls, material: mat };
  }
  function student() {
    const uid = `sc-s${++n}-${run}`;
    return { uid, token: h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "studente", name: "Livia Sorte" }) };
  }
  const enrol = (uid: string, cls: number, at = "2026-01-10") =>
    id(sql`INSERT INTO students (class_id, auth_user_id, name, created_at) VALUES (${cls}, ${uid}, 'Livia Sorte', ${at}) RETURNING id`);
  const quiz = (uid: string, material: number, at = "2026-03-01") =>
    id(sql`INSERT INTO quiz_attempts (material_id, auth_user_id, student_name, score, total, graded_answers, created_at)
      VALUES (${material}, ${uid}, 'Livia Sorte', 1, 10, '[]', ${at}) RETURNING id`);
  const oral = (uid: string, material: number, signedBy: number | null = null) =>
    id(sql`INSERT INTO oral_sessions (material_id, auth_user_id, student_name, status, validation_status, teacher_grade, validated_by_teacher_id, created_at)
      VALUES (${material}, ${uid}, 'Livia Sorte', 'completata', ${signedBy ? "validata" : "da_validare"}, ${signedBy ? 8 : null}, ${signedBy}, '2026-03-01') RETURNING id`);
  const photo = (uid: string, at = "2026-03-01") =>
    id(sql`INSERT INTO photo_corrections (auth_user_id, student_name, subject, image_object_path, created_at)
      VALUES (${uid}, 'Livia Sorte', 'Economia', ${`/objects/uploads/${uid}/f.jpg`}, ${at}) RETURNING id`);
  async function written(uid: string, material: number) {
    const exam = await id(sql`INSERT INTO written_exams (material_id, exam_type, prompt) VALUES (${material}, 'tema', 'Traccia') RETURNING id`);
    return id(sql`INSERT INTO written_exam_submissions (exam_id, auth_user_id, student_name, answer, audio_object_path, created_at)
      VALUES (${exam}, ${uid}, 'Livia Sorte', 'Testo', ${`/objects/uploads/${uid}/v.webm`}, '2026-03-01') RETURNING id`);
  }
  const classOf = async (table: string, row: number) =>
    (await one<{ class_id: number | null }>(sql`SELECT class_id FROM ${sql.identifier(table)} WHERE id = ${row}`)).class_id;
  async function anchor(applica: boolean) {
    const client = await pool.connect();
    try {
      return await ancoraProve(client, applica);
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db, pool } = await import("@sillabo/db"));
    institution = await id(sql`INSERT INTO institutions (name, city) VALUES (${`Senza corso ${run}`}, 'Test') RETURNING id`);
  });
  afterAll(async () => {
    if (!h) return;
    for (const t of ["quiz_attempts", "oral_sessions", "photo_corrections", "written_exam_submissions", "diagnosis_items"]) {
      await db.execute(sql`DELETE FROM ${sql.identifier(t)} WHERE auth_user_id LIKE ${`sc-%-${run}`}`);
    }
    await db.execute(sql`DELETE FROM materials WHERE title = ${`Dispensa ${run}`}`);
    await db.execute(sql`DELETE FROM institutions WHERE id = ${institution}`);
    await db.execute(sql`DELETE FROM teachers WHERE auth_user_id LIKE ${`sc-%-${run}`}`);
    await h.stop();
  });

  describe("Chi le vede", () => {
    let t: Teacher;
    let s: ReturnType<typeof student>;
    let c: { cls: number; material: number };
    let sid = 0;
    let oralId = 0;
    let writtenId = 0;
    beforeAll(async () => {
      t = await teacher();
      s = student();
      c = await course(t);
      sid = await enrol(s.uid, c.cls);
      await quiz(s.uid, c.material);
      oralId = await oral(s.uid, c.material);
      await oral(s.uid, c.material, t.tid);
      writtenId = await written(s.uid, c.material);
    });

    it("il docente non le trova ne' da firmare, ne' nel registro, ne' nelle statistiche", async () => {
      expect(await get(`/validations/pending`, t.token)).toMatchObject({ total: 0 });
      expect(await get(`/students/${sid}/registro`, t.token)).toMatchObject({ entries: [], practice: { attempts: 0 } });
      expect(await get(`/materials/${c.material}/analytics`, t.token)).toMatchObject({ studentsCount: 0, quizAttemptsCount: 0, oralSessionsCount: 0 });
      expect(await get(`/dashboard-summary`, t.token)).toMatchObject({ totalQuizAttempts: 0, totalOralSessions: 0 });
      expect(await get(`/materials/${c.material}/quiz-attempts`, t.token)).toEqual([]);
      expect(await get(`/materials/${c.material}/oral-sessions/history`, t.token)).toEqual([]);
      expect(await get(`/materials/${c.material}/written-exams`, t.token)).toMatchObject([{ submissionsCount: 0, toValidateCount: 0 }]);
    });
    it("e non le firma", async () => {
      const sign = async (path: string) => (await h.api(path, { method: "POST", token: t.token, json: { grade: 7 } })).status;
      expect(await sign(`/oral-sessions/${oralId}/validate`)).toBe(404);
      expect(await sign(`/written-submissions/${writtenId}/validate`)).toBe(404);
      expect((await h.api(`/oral-sessions/${oralId}`, { token: t.token })).status).toBe(404);
    });
    it("lo studente le ritrova", async () => {
      expect(await get<unknown[]>(`/materials/${c.material}/quiz-attempts`, s.token)).toHaveLength(1);
      expect(await get<unknown[]>(`/materials/${c.material}/oral-sessions/history`, s.token)).toHaveLength(2);
      expect((await h.api(`/oral-sessions/${oralId}`, { token: s.token })).status).toBe(200);
      expect(await get(`/materials/${c.material}/written-exams`, s.token)).toMatchObject([{ mySubmission: { id: writtenId } }]);
    });
    it("il file si apre solo a chi l'ha caricato, finche' la prova non ha un corso", async () => {
      await db.execute(sql`CREATE SCHEMA IF NOT EXISTS sillabo_private`);
      await db.execute(sql.raw(CAN_READ_UPLOAD_SQL));
      const canRead = async (uid: string) =>
        (await one<{ ok: boolean }>(sql`SELECT sillabo_private.can_read_upload(${`uploads/${s.uid}/v.webm`}, ${s.uid}, ${uid}) AS ok`)).ok;
      expect([await canRead(s.uid), await canRead(t.uid)]).toEqual([true, false]);
      await db.execute(sql`UPDATE written_exam_submissions SET class_id = ${c.cls} WHERE id = ${writtenId}`);
      expect([await canRead(s.uid), await canRead(t.uid), await canRead((await teacher()).uid)]).toEqual([true, true, false]);
      await db.execute(sql`UPDATE written_exam_submissions SET class_id = NULL WHERE id = ${writtenId}`);
    });
  });

  describe("Ridare un corso", () => {
    let t: Teacher;
    let c: { cls: number; material: number };
    beforeEach(async () => {
      t = await teacher();
      c = await course(t);
    });

    it("senza --applica conta e non scrive; con --applica scrive, e rifarlo non cambia nulla", async () => {
      const s = student();
      const sid = await enrol(s.uid, c.cls);
      const rows: Array<[string, number]> = [
        ["quiz_attempts", await quiz(s.uid, c.material)],
        ["oral_sessions", await oral(s.uid, c.material, t.tid)],
        ["photo_corrections", await photo(s.uid)],
        ["written_exam_submissions", await written(s.uid, c.material)],
      ];
      const diagnosis = await id(sql`INSERT INTO diagnosis_items (source_kind, source_id, auth_user_id, exercise_label, ai_outcome)
        VALUES ('scritto', ${rows[3][1]}, ${s.uid}, 'Es. 1', 'errato') RETURNING id`);

      const counted = await anchor(false);
      const works = counted.filter((x) => x.voce !== "Ripassi");
      expect(works.map((x) => x.assegnabili >= 1)).toEqual([true, true, true, true, true]);
      expect(counted.every((x) => x.scritte === 0)).toBe(true);
      for (const [table, row] of rows) expect(await classOf(table, row), table).toBeNull();

      expect((await anchor(true)).map((x) => x.scritte)).toEqual(counted.map((x) => x.assegnabili));
      for (const [table, row] of rows) expect(await classOf(table, row), table).toBe(c.cls);
      expect(await one(sql`SELECT class_id, student_id FROM diagnosis_items WHERE id = ${diagnosis}`)).toEqual({ class_id: c.cls, student_id: sid });
      expect((await anchor(true)).every((x) => x.scritte === 0)).toBe(true);
    });

    it("conta l'iscrizione che c'era quando la prova e' stata fatta", async () => {
      const s = student();
      await enrol(s.uid, c.cls);
      await enrol(s.uid, (await course(await teacher())).cls, "2026-05-01");
      const before = await quiz(s.uid, c.material);
      const after = await quiz(s.uid, c.material, "2026-06-01");
      await anchor(true);
      expect(await classOf("quiz_attempts", before)).toBe(c.cls);
      expect(await classOf("quiz_attempts", after)).toBeNull();
    });

    it("per la data vale l'approvazione della richiesta, non l'anagrafica preparata prima", async () => {
      const s = student();
      const sid = await enrol(s.uid, c.cls);
      await db.execute(sql`INSERT INTO class_join_requests (class_id, auth_user_id, student_name, status, student_id, reviewed_at)
        VALUES (${c.cls}, ${s.uid}, 'Livia Sorte', 'approved', ${sid}, '2026-04-01')`);
      const before = await photo(s.uid);
      const after = await photo(s.uid, "2026-04-02");
      await anchor(true);
      expect(await classOf("photo_corrections", before)).toBeNull();
      expect(await classOf("photo_corrections", after)).toBe(c.cls);
    });

    it("restano senza corso: materiale di un altro corso, firma di chi non ci insegna, foto di un corso eliminato", async () => {
      const s = student();
      await enrol(s.uid, c.cls);
      const other = await teacher();
      const elsewhere = await quiz(s.uid, (await course(other)).material);
      const signed = await oral(s.uid, c.material, other.tid);
      const gone = await course(other);
      await enrol(s.uid, gone.cls);
      const lost = await id(sql`INSERT INTO photo_corrections (auth_user_id, student_name, class_id, subject, image_object_path, created_at)
        VALUES (${s.uid}, 'Livia Sorte', ${gone.cls}, 'Economia', '/objects/x', '2026-10-01') RETURNING id`);
      await db.execute(sql`DELETE FROM classes WHERE id = ${gone.cls}`);
      expect(await classOf("photo_corrections", lost)).toBeNull();
      await anchor(true);
      expect(await classOf("quiz_attempts", elsewhere)).toBeNull();
      expect(await classOf("oral_sessions", signed)).toBeNull();
      expect(await classOf("photo_corrections", lost)).toBeNull();
    });
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";

/** Uno studente, due corsi, due docenti: un account solo, dati separati. */
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)("Uno studente in piu' corsi", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const uid = `mc-anna-${run}`;
  const one = async <T,>(q: ReturnType<typeof sql>): Promise<T> => (await db.execute(q)).rows[0] as T;
  const id = async (q: ReturnType<typeof sql>) => (await one<{ id: number }>(q)).id;

  interface Course { teacher: number; cls: number; code: string; token: string; material: number }
  let institution = 0;
  let eco: Course;
  let dir: Course;
  let anna = "";

  async function course(tag: string): Promise<Course> {
    const t = `mc-${tag}-${run}`;
    const token = h.tokenFor({ id: t, email: `${t}@t.it`, role: "docente", name: `Prof ${tag}` });
    const teacher = await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${t}, ${`Prof ${tag}`}, ${`${t}@t.it`}) RETURNING id`);
    const code = `${tag[0]}${run.slice(-7)}`.toUpperCase();
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${institution}, ${teacher}, ${tag}, '1° anno Triennale', ${`Prof ${tag}`}, ${code}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${teacher}, 'coordinatore')`);
    const material = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
      VALUES (${teacher}, ${`${tag} ${run}`}, ${tag}, '1° anno Triennale', 'Contenuto del corso.') RETURNING id`);
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${material}, ${cls})`);
    return { teacher, cls, code, token, material };
  }
  const get = async <T,>(path: string, token: string) => (await (await h.api(path, { token })).json()) as T;

  async function join(c: Course, studentName: string) {
    const req = await h.api(`/join-requests`, { method: "POST", token: anna, json: { joinCode: c.code, studentName } });
    expect(req.status).toBe(201);
    const { id: requestId } = (await req.json()) as { id: number };
    return h.api(`/join-requests/${requestId}/approve`, { method: "POST", token: c.token, json: {} });
  }
  /** Un'interrogazione gia' firmata dal docente. */
  const signedOral = (c: Course, grade: number, classId: number | null) =>
    db.execute(sql`INSERT INTO oral_sessions (material_id, auth_user_id, class_id, student_name, status, validation_status, teacher_grade, grade_scale)
      VALUES (${c.material}, ${uid}, ${classId}, 'Anna Neri', 'completata', 'validata', ${grade}, 'trentesimi')`);
  const registro = async (c: Course) =>
    (await get<{ students: Array<{ studentId: number; name: string; average: number | null; gradesCount: number }> }>(`/classes/${c.cls}/registro`, c.token)).students;

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
    institution = await id(sql`INSERT INTO institutions (name, city, kind) VALUES (${`Ateneo ${run}`}, 'Test', 'universita') RETURNING id`);
    eco = await course("Economia");
    dir = await course("Diritto");
    anna = h.tokenFor({ id: uid, email: `${uid}@t.it`, role: "studente", name: "Anna Neri" });
  });
  afterAll(async () => {
    if (!h) return;
    await db.execute(sql`DELETE FROM materials WHERE teacher_id IN (${eco.teacher}, ${dir.teacher})`);
    await db.execute(sql`DELETE FROM institutions WHERE id = ${institution}`);
    await db.execute(sql`DELETE FROM teachers WHERE id IN (${eco.teacher}, ${dir.teacher})`);
    await h.stop();
  });

  it("entra in due corsi con lo stesso account, con lo stesso nome", async () => {
    expect((await join(eco, "Anna Neri")).status).toBe(200);
    // Una prova senza corso resta senza corso anche quando si entra nel secondo.
    await signedOral(eco, 21, null);
    expect((await join(dir, "anna n.")).status).toBe(200);
    expect(await one(sql`SELECT class_id FROM oral_sessions WHERE auth_user_id = ${uid}`)).toEqual({ class_id: null });
    const { classes } = await get<{ classes: Array<{ name: string }> }>(`/me/classes`, anna);
    expect(classes.map((c) => c.name)).toEqual(["Diritto", "Economia"]);
    const { rows } = await db.execute(sql`SELECT name FROM students WHERE auth_user_id = ${uid}`);
    expect(rows).toEqual([{ name: "Anna Neri" }, { name: "Anna Neri" }]);
  });

  it("la segnalazione BES/DSA la comunica lo studente, un corso alla volta", async () => {
    const seenBy = async (c: Course) => (await get<Array<{ besDsa: boolean }>>(`/classes/${c.cls}/students`, c.token)).map((s) => s.besDsa);
    const patch = (path: string, json: unknown, token = anna) => h.api(path, { method: "PATCH", token, json });

    // Dichiararla da' gli aiuti a chi studia, ma non avvisa nessuno.
    expect((await patch(`/students/me`, { name: "Anna Neri", besDsa: true })).status).toBe(200);
    expect(await seenBy(eco)).toEqual([false]);
    expect(await seenBy(dir)).toEqual([false]);

    expect((await patch(`/me/classes/${eco.cls}`, { besDsaShared: true })).status).toBe(200);
    expect(await seenBy(eco)).toEqual([true]);
    expect(await seenBy(dir)).toEqual([false]);

    // Entrare in un altro corso non la porta con se', e salvare il nome non la tocca.
    const terzo = await course("Statistica");
    expect((await join(terzo, "Anna Neri")).status).toBe(200);
    expect(await seenBy(terzo)).toEqual([false]);
    await db.execute(sql`DELETE FROM classes WHERE id = ${terzo.cls}`);
    await db.execute(sql`DELETE FROM materials WHERE id = ${terzo.material}`);
    await db.execute(sql`DELETE FROM teachers WHERE id = ${terzo.teacher}`);
    expect((await patch(`/students/me`, { name: "Anna Neri", besDsa: true })).status).toBe(200);
    expect(await seenBy(eco)).toEqual([true]);

    // Solo sui propri corsi; e toglierla dal profilo la ritira ovunque.
    const altro = h.tokenFor({ id: `mc-altro-${run}`, email: "altro@t.it", role: "studente", name: "Altro" });
    expect((await patch(`/me/classes/${eco.cls}`, { besDsaShared: false }, altro)).status).toBe(404);
    expect(await seenBy(eco)).toEqual([true]);
    expect((await patch(`/students/me`, { besDsa: false })).status).toBe(200);
    expect(await seenBy(eco)).toEqual([false]);
  });

  it("salvare il profilo non cancella la segnalazione inserita dal docente", async () => {
    await db.execute(sql`UPDATE students SET bes_dsa = true WHERE auth_user_id = ${uid} AND class_id = ${dir.cls}`);
    expect((await h.api(`/students/me`, { method: "PATCH", token: anna, json: { name: "Anna Neri", besDsa: false } })).status).toBe(200);
    const { rows } = await db.execute(sql`SELECT bes_dsa FROM students WHERE auth_user_id = ${uid} AND class_id = ${dir.cls}`);
    expect(rows).toEqual([{ bes_dsa: true }]);
  });

  it("non entra due volte nello stesso corso", async () => {
    expect((await h.api(`/join-requests`, { method: "POST", token: anna, json: { joinCode: eco.code, studentName: "Anna Neri" } })).status).toBe(409);
    await expect(db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${eco.cls}, ${uid}, 'Copia')`)).rejects.toThrow();
  });

  it("vede i materiali di entrambi i corsi", async () => {
    const ids = (await get<Array<{ id: number }>>(`/materials`, anna)).map((m) => m.id);
    expect(ids).toEqual(expect.arrayContaining([eco.material, dir.material]));
  });

  it("ogni docente vede solo i voti del proprio corso", async () => {
    await signedOral(eco, 27, eco.cls);
    await signedOral(dir, 18, dir.cls);
    const [inEco] = await registro(eco);
    const [inDir] = await registro(dir);
    expect(inEco).toMatchObject({ name: "Anna Neri", gradesCount: 1, average: 27 });
    expect(inDir).toMatchObject({ name: "Anna Neri", gradesCount: 1, average: 18 });
    expect((await h.api(`/students/${inEco.studentId}/registro`, { token: dir.token })).status).toBe(404);
    const csv = await (await h.api(`/classes/${dir.cls}/registro/export`, { token: dir.token })).text();
    expect(csv).toContain("Diritto");
    expect(csv).not.toContain("Economia");
  });

  it("la scheda dello studente conta solo i quiz del corso", async () => {
    const quiz = (c: Course, classId: number | null, score: number) =>
      db.execute(sql`INSERT INTO quiz_attempts (material_id, auth_user_id, class_id, student_name, score, total, graded_answers)
        VALUES (${c.material}, ${uid}, ${classId}, 'Anna Neri', ${score}, 10, '[]')`);
    const practice = async (c: Course) => {
      const [{ studentId }] = await registro(c);
      return (await get<{ practice: { attempts: number; accuracyPercent: number | null } }>(`/students/${studentId}/registro`, c.token)).practice;
    };
    await quiz(eco, eco.cls, 10);
    await quiz(eco, eco.cls, 8);
    await quiz(dir, dir.cls, 2);
    expect(await practice(eco)).toMatchObject({ attempts: 2, accuracyPercent: 90 });
    expect(await practice(dir)).toMatchObject({ attempts: 1, accuracyPercent: 20 });
    // Una prova senza corso, come per i voti, non entra in nessuna scheda.
    await quiz(eco, null, 6);
    expect(await practice(eco)).toMatchObject({ attempts: 2, accuracyPercent: 90 });
  });

  it("due compagni con lo stesso nome hanno ciascuno la propria scheda", async () => {
    const twin = `mc-omonima-${run}`;
    const sid = await id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${eco.cls}, ${twin}, 'Anna Neri') RETURNING id`);
    expect(await get(`/students/${sid}/registro`, eco.token)).toMatchObject({ entries: [], average: null, practice: { attempts: 0 } });
    // Una prova che ricorda solo il nome si trova ancora.
    const old = await id(sql`INSERT INTO quiz_attempts (material_id, class_id, student_name, score, total, graded_answers)
      VALUES (${eco.material}, ${eco.cls}, 'Anna Neri', 5, 10, '[]') RETURNING id`);
    expect(await get(`/students/${sid}/registro`, eco.token)).toMatchObject({ practice: { attempts: 1 } });
    await db.execute(sql`DELETE FROM quiz_attempts WHERE id = ${old}`);
    await db.execute(sql`DELETE FROM students WHERE id = ${sid}`);
  });

  it("una foto senza corso non finisce al docente sbagliato", async () => {
    const photo = { imageObjectPath: `/objects/uploads/${uid}/3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b/f.jpg`, fileName: "f.jpg", subject: "Altro" };
    const res = await h.api(`/photo-corrections`, { method: "POST", token: anna, json: photo });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("Scegli il corso");
    const alien = await h.api(`/photo-corrections`, { method: "POST", token: anna, json: { ...photo, classId: 999999 } });
    expect(((await alien.json()) as { error: string }).error).toContain("Scegli il corso");
  });

  it("il materiale collegato alla foto dev'essere del corso scelto", async () => {
    const send = async (materialId: number, classId: number) => {
      const res = await h.api(`/photo-corrections`, { method: "POST", token: anna, json: {
        imageObjectPath: `/objects/uploads/${uid}/3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b/f.jpg`, fileName: "f.jpg", subject: "Altro", materialId, classId,
      } });
      return { status: res.status, error: ((await res.json()) as { error: string }).error };
    };
    const mismatch = await send(eco.material, dir.cls);
    expect(mismatch.status).toBe(400);
    expect(mismatch.error).toContain("non fa parte del corso scelto");
    // Qui la foto non esiste davvero: ci si ferma dopo, quando si prova a leggerla.
    expect((await send(eco.material, eco.cls)).error).toContain("Impossibile leggere la foto");
    // Un materiale dato a due corsi si puo' consegnare a entrambi.
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${eco.material}, ${dir.cls})`);
    expect((await send(eco.material, dir.cls)).error).toContain("Impossibile leggere la foto");
    expect((await send(eco.material, eco.cls)).error).toContain("Impossibile leggere la foto");
  });

  it("l'istituto conta persone, non iscrizioni", async () => {
    const dash = await get<{ studentsCount: number }>(`/institutions/${institution}/dashboard`, eco.token);
    expect(dash.studentsCount).toBe(1);
  });
});

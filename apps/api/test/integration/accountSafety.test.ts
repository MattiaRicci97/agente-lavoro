import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { startHarness, type Harness } from "../helpers/harness";

/** Chi diventa docente, quanto si spende, cosa resta quando una persona se ne va. */
const DB_URL = process.env.TEST_DATABASE_URL;

describe.skipIf(!DB_URL)("Accessi, spesa e cancellazioni", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const rows = async <T,>(q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];
  const id = async (q: ReturnType<typeof sql>) => (await rows<{ id: number }>(q))[0].id;
  const error = async (r: Response) => ((await r.json()) as { error: string }).error;
  let n = 0;
  const user = (role: "docente" | "studente" | null, name = "Persona Prova") => {
    const uid = `as-${++n}-${run}`;
    const u = { id: uid, email: `${uid}@t.it`, role, name };
    return { ...u, token: h.tokenFor(u) };
  };
  async function teacher(name = "Prof Prova") {
    const u = user("docente", name);
    const tid = await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${u.id}, ${name}, ${u.email}) RETURNING id`);
    return { ...u, tid };
  }
  const institution = () => id(sql`INSERT INTO institutions (name, city, kind) VALUES (${`Ateneo ${run}`}, 'Test', 'universita') RETURNING id`);
  const member = (inst: number, tid: number, role: string) =>
    db.execute(sql`INSERT INTO institution_members (institution_id, teacher_id, role) VALUES (${inst}, ${tid}, ${role})`);
  async function course(inst: number, t: { tid: number; name: string }) {
    const code = `X${++n}${run.slice(-6)}`;
    const cls = await id(sql`INSERT INTO classes (institution_id, teacher_id, name, grade_level, teacher_name, join_code)
      VALUES (${inst}, ${t.tid}, ${`Corso ${n}`}, '1° anno', ${t.name}, ${code}) RETURNING id`);
    await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${cls}, ${t.tid}, 'coordinatore')`);
    const material = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content, file_url)
      VALUES (${t.tid}, 'Dispensa', 'Economia', '1° anno', 'Contenuto.', NULL) RETURNING id`);
    await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${material}, ${cls})`);
    const post = await id(sql`INSERT INTO class_posts (class_id, teacher_id, author_name, title) VALUES (${cls}, ${t.tid}, ${t.name}, 'Avviso') RETURNING id`);
    const exam = await id(sql`INSERT INTO written_exams (material_id, exam_type, prompt) VALUES (${material}, 'tema', 'Traccia') RETURNING id`);
    return { cls, code, material, post, exam };
  }
  type Course = Awaited<ReturnType<typeof course>>;
  /** Uno studente che in quel corso ha fatto un po' di tutto. */
  async function enrol(s: { id: string; name: string }, c: Course) {
    const sid = await id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${c.cls}, ${s.id}, ${s.name}) RETURNING id`);
    const key = (f: string) => `/objects/uploads/${s.id}/${c.cls}/${f}`;
    await db.execute(sql`INSERT INTO class_join_requests (class_id, auth_user_id, student_name, status, student_id) VALUES (${c.cls}, ${s.id}, ${s.name}, 'approved', ${sid})`);
    await db.execute(sql`INSERT INTO quiz_attempts (material_id, auth_user_id, class_id, student_name, score, total, graded_answers) VALUES (${c.material}, ${s.id}, ${c.cls}, ${s.name}, 1, 1, '[]')`);
    await db.execute(sql`INSERT INTO oral_sessions (material_id, auth_user_id, class_id, student_name) VALUES (${c.material}, ${s.id}, NULL, ${s.name})`);
    await db.execute(sql`INSERT INTO photo_corrections (auth_user_id, student_name, class_id, subject, image_object_path) VALUES (${s.id}, ${s.name}, ${c.cls}, 'Economia', ${key("foto.jpg")})`);
    await db.execute(sql`INSERT INTO written_exam_submissions (exam_id, auth_user_id, student_name, class_id, answer, audio_object_path) VALUES (${c.exam}, ${s.id}, ${s.name}, ${c.cls}, 'Testo', ${key("voce.webm")})`);
    await db.execute(sql`INSERT INTO class_post_comments (post_id, auth_user_id, author_name, author_role, body) VALUES (${c.post}, ${s.id}, ${s.name}, 'studente', 'Domanda')`);
    await db.execute(sql`INSERT INTO class_post_reads (post_id, auth_user_id, student_name) VALUES (${c.post}, ${s.id}, ${s.name})`);
    await db.execute(sql`INSERT INTO review_items (material_id, student_id, student_name, topic, due_date) VALUES (${c.material}, ${sid}, ${s.name}, 'Domanda', '2030-01-01')`);
    return sid;
  }
  /** Dove compare un testo, cercando in ogni colonna di testo di ogni tabella. */
  async function whereIs(needle: string): Promise<string[]> {
    const cols = await rows<{ t: string; c: string }>(sql`SELECT table_name t, column_name c FROM information_schema.columns
      JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND data_type IN ('text', 'jsonb')`);
    const found: string[] = [];
    for (const { t, c } of cols) {
      const [hit] = await rows(sql`SELECT 1 FROM ${sql.identifier(t)} WHERE strpos(${sql.identifier(c)}::text, ${needle}) > 0 LIMIT 1`);
      if (hit) found.push(`${t}.${c}`);
    }
    return found;
  }

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
  });
  afterEach(() => {
    for (const k of ["TEACHER_ACTIVATION_CODES", "AI_LIMIT_STUDENT_DAILY_USD", "AI_LIMIT_TEACHER_DAILY_USD", "AI_LIMIT_MONTHLY_USD"]) delete process.env[k];
    h.anthropicUsage({ input_tokens: 1, output_tokens: 1 });
    h.storageFails(false);
  });
  afterAll(async () => {
    if (!h) return;
    await db.execute(sql`DELETE FROM institutions WHERE name = ${`Ateneo ${run}`}`);
    await db.execute(sql`DELETE FROM materials WHERE teacher_id IN (SELECT id FROM teachers WHERE auth_user_id LIKE ${`as-%-${run}`})`);
    await db.execute(sql`DELETE FROM teachers WHERE auth_user_id LIKE ${`as-%-${run}`}`);
    await db.execute(sql`DELETE FROM ai_usage WHERE auth_user_id LIKE ${`as-%-${run}`} OR auth_user_id LIKE 'eliminato-%'`);
    await h.stop();
  });

  describe("Chi diventa docente", () => {
    const become = (token: string, json: object) => h.api("/onboarding/role", { method: "POST", token, json: { role: "docente", ...json } });

    it("senza codice, o con un codice sbagliato, si resta senza ruolo", async () => {
      process.env.TEACHER_ACTIVATION_CODES = "GIUSTO-CODICE-01";
      const u = user(null);
      expect((await become(u.token, {})).status).toBe(403);
      expect((await become(u.token, { activationCode: "SBAGLIATO-0001" })).status).toBe(403);
      const me = (await (await h.api("/me", { token: u.token })).json()) as { role: string | null; teacher: unknown };
      expect(me.role).toBeNull();
      expect(me.teacher).toBeNull();
      expect((await h.api("/institutions", { method: "POST", token: u.token, json: { name: "X", city: "Y" } })).status).toBe(403);
    });
    it("cambiarsi il ruolo da soli nei metadati non basta", async () => {
      const u = user("docente");
      expect((await become(u.token, {})).status).toBe(403);
    });
    it("con il codice dell'istituto si entra", async () => {
      process.env.TEACHER_ACTIVATION_CODES = "GIUSTO-CODICE-01";
      const u = user(null);
      expect((await become(u.token, { activationCode: "giusto codice 01" })).status).toBe(200);
      expect((await h.api("/institutions", { token: u.token })).status).toBe(200);
    });
    it("chi era gia' docente non deve fare nulla", async () => {
      expect((await become((await teacher()).token, {})).status).toBe(200);
    });
    it("l'invito vale solo per l'indirizzo invitato", async () => {
      const inst = await institution();
      const guest = user(null);
      const other = user(null);
      const tok = `inv-${run}`;
      await db.execute(sql`INSERT INTO invites (institution_id, token, email, role) VALUES (${inst}, ${tok}, ${guest.email.toUpperCase()}, 'docente')`);
      const refused = await h.api(`/invites/${tok}/accept`, { method: "POST", token: other.token });
      expect(refused.status).toBe(403);
      expect(await error(refused)).toContain(other.email);
      expect((await h.api(`/invites/${tok}/accept`, { method: "POST", token: guest.token })).status).toBe(200);
    });
    it("un istituto senza amministratore non si rivendica da fuori", async () => {
      const inst = await institution();
      expect((await h.api(`/institutions/${inst}/claim`, { method: "POST", token: (await teacher()).token })).status).toBe(404);
    });
  });

  describe("Tetto alla spesa dell'assistente", () => {
    const ask = (token: string, materialId: number) =>
      h.api(`/materials/${materialId}/tutor`, { method: "POST", token, json: { question: "Che cosa è la domanda?", history: [] } });

    it("si ferma al limite della persona, lo dice, e non chiama piu' il modello", async () => {
      process.env.AI_LIMIT_STUDENT_DAILY_USD = "0.01";
      h.anthropicReplies(() => "Prova a pensare a cosa succede se il prezzo sale.");
      h.anthropicUsage({ input_tokens: 5000, output_tokens: 100 });
      const c = await course(await institution(), await teacher());
      const s = user("studente");
      await enrol(s, c);
      expect((await ask(s.token, c.material)).status).toBe(200);
      const [spent] = await rows<{ cost: string; calls: number }>(sql`SELECT cost_micros AS cost, calls FROM ai_usage WHERE auth_user_id = ${s.id}`);
      expect(Number(spent.cost)).toBe(5000 * 3 + 100 * 15);
      const before = h.anthropicRequests.length;
      const refused = await ask(s.token, c.material);
      expect(refused.status).toBe(429);
      expect(await error(refused)).toContain("Riprende domani");
      expect(h.anthropicRequests.length).toBe(before);
      // Un altro studente continua a lavorare.
      const s2 = user("studente", "Altra Persona");
      await enrol(s2, c);
      expect((await ask(s2.token, c.material)).status).toBe(200);
    });
    it("al modello si chiede uno stile semplice, senza dire che c'e' una certificazione", async () => {
      h.anthropicReplies(() => "Risposta.");
      const c = await course(await institution(), await teacher());
      const s = { id: `as-dsa-${run}`, email: `as-dsa-${run}@t.it`, role: "studente" as const, name: "Persona Prova", besDsa: true };
      await enrol(s, c);
      expect((await ask(h.tokenFor(s), c.material)).status).toBe(200);
      const sent = JSON.stringify(h.anthropicRequests.at(-1));
      expect(sent).toContain("frasi brevi");
      expect(sent).not.toMatch(/BES|DSA|certificazion/i);
    });
    it("due richieste insieme non passano entrambe", async () => {
      process.env.AI_LIMIT_STUDENT_DAILY_USD = "0.001";
      const c = await course(await institution(), await teacher());
      const s = user("studente");
      await enrol(s, c);
      const statuses = (await Promise.all([1, 2, 3, 4].map(() => ask(s.token, c.material)))).map((r) => r.status).sort();
      expect(statuses.filter((x) => x === 429).length).toBeGreaterThanOrEqual(1);
    });
    it("il tetto del mese ferma tutti, docenti compresi", async () => {
      process.env.AI_LIMIT_MONTHLY_USD = "0";
      const t = await teacher();
      const c = await course(await institution(), t);
      const s = user("studente");
      await enrol(s, c);
      const r = await ask(s.token, c.material);
      expect(r.status).toBe(429);
      expect(await error(r)).toContain("questo mese");
    });
    it("se la foto non si corregge, si dice che non e' arrivata al docente e cosa fare", async () => {
      const c = await course(await institution(), await teacher());
      const s = user("studente");
      await enrol(s, c);
      const key = `uploads/${s.id}/3f2b8c1e-5a4d-4e6f-9a7b-0c1d2e3f4a5b/f.jpg`;
      h.storedFiles.add(key);
      const send = async (token = s.token, path = key) => {
        const r = await h.api("/photo-corrections", { method: "POST", token, json: { imageObjectPath: `/objects/${path}`, fileName: "f.jpg", subject: "Economia" } });
        return { status: r.status, error: await error(r) };
      };
      const saved = async () => (await rows(sql`SELECT 1 FROM photo_corrections WHERE auth_user_id = ${s.id}`)).length;
      const before = await saved();

      process.env.AI_LIMIT_STUDENT_DAILY_USD = "0";
      const today = await send();
      expect(today.status).toBe(429);
      expect(today.error).toMatch(/non è stata consegnata al docente.*domani.*direttamente al docente/);

      process.env.AI_LIMIT_MONTHLY_USD = "0";
      const month = await send();
      expect(month.status).toBe(429);
      expect(month.error).toMatch(/non è stata consegnata al docente.*mese prossimo.*direttamente al docente/);
      delete process.env.AI_LIMIT_STUDENT_DAILY_USD;
      delete process.env.AI_LIMIT_MONTHLY_USD;

      h.anthropicReplies(() => "questa non e' una correzione");
      const broken = await send();
      expect(broken.status).toBe(500);
      expect(broken.error).toMatch(/non è stata consegnata al docente.*Riprova.*direttamente al docente/);
      expect(await saved()).toBe(before);

      const outsider = user("studente");
      const own = key.replace(s.id, outsider.id);
      h.storedFiles.add(own);
      const noCourse = await send(outsider.token, own);
      expect(noCourse.status).toBe(429);
      expect(noCourse.error).toMatch(/non è stata consegnata.*entri in un corso/);
    });
    it("i messaggi del tetto sono scritti con gli accenti", async () => {
      process.env.AI_LIMIT_MONTHLY_USD = "0";
      const c = await course(await institution(), await teacher());
      const s = user("studente");
      await enrol(s, c);
      const message = await error(await ask(s.token, c.material));
      expect(message).toContain("ed è in pausa");
      expect(message).not.toContain("e' ");
    });
    it("un tetto con i centesimi non blocca l'assistente", async () => {
      // 4,1 per un milione, in virgola mobile, non e' un numero intero.
      const prima = process.env.AI_LIMIT_TEACHER_DAILY_USD;
      process.env.AI_LIMIT_TEACHER_DAILY_USD = "4,1";
      try {
        const { limits, reserveSpend, settleSpend } = await import("../../src/lib/aiBudget");
        expect(limits().teacher).toBe(4_100_000);
        await settleSpend(await reserveSpend({ model: "claude-sonnet-4-6", max_tokens: 100, messages: [{ role: "user", content: "ciao" }] }), null);
      } finally {
        if (prima === undefined) delete process.env.AI_LIMIT_TEACHER_DAILY_USD;
        else process.env.AI_LIMIT_TEACHER_DAILY_USD = prima;
      }
    });
    it("una chiamata fallita non consuma il limite", async () => {
      h.anthropicReplies(() => { throw new Error("mai"); });
      const { reserveSpend, settleSpend } = await import("../../src/lib/aiBudget");
      const r = await reserveSpend({ model: "claude-sonnet-4-6", max_tokens: 100, messages: [{ role: "user", content: "ciao" }] });
      const cost = async () => Number((await rows<{ c: string }>(sql`SELECT cost_micros c FROM ai_usage WHERE auth_user_id = 'sistema' AND day = ${r.day}`))[0].c);
      const reserved = await cost();
      await settleSpend(r, null);
      expect(reserved - (await cost())).toBe(r.micros);
      h.anthropicReplies(() => "ok");
    });
  });

  describe("Togliere uno studente da un corso", () => {
    it("spariscono i dati di quel corso, restano quelli dell'altro, e puo' rientrare", async () => {
      const inst = await institution();
      const t = await teacher();
      const [a, b] = [await course(inst, t), await course(inst, t)];
      const s = user("studente", `Anna ${run}`);
      const sidA = await enrol(s, a);
      await enrol(s, b);
      const colleague = await teacher("Collega");
      await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${a.cls}, ${colleague.tid}, 'docente')`);
      const del = (token: string) => h.api(`/students/${sidA}`, { method: "DELETE", token });

      expect((await del((await teacher()).token)).status).toBe(404);
      expect((await del(colleague.token)).status).toBe(403);
      expect((await del(s.token)).status).toBe(403);

      // Se i file non si cancellano, non si cancella nulla.
      h.storageFails(true);
      expect((await del(t.token)).status).toBe(502);
      expect((await rows(sql`SELECT 1 FROM students WHERE id = ${sidA}`)).length).toBe(1);
      h.storageFails(false);

      expect((await del(t.token)).status).toBe(204);
      expect(h.removedFiles.filter((f) => f.includes(s.id)).sort()).toEqual([`uploads/${s.id}/${a.cls}/foto.jpg`, `uploads/${s.id}/${a.cls}/voce.webm`]);
      for (const table of ["students", "class_join_requests", "quiz_attempts", "photo_corrections", "written_exam_submissions"]) {
        const left = await rows<{ class_id: number }>(sql`SELECT class_id FROM ${sql.identifier(table)} WHERE auth_user_id = ${s.id}`);
        expect(left.map((r) => r.class_id), table).toEqual([b.cls]);
      }
      for (const table of ["class_post_comments", "class_post_reads"]) {
        expect((await rows(sql`SELECT 1 FROM ${sql.identifier(table)} WHERE auth_user_id = ${s.id}`)).length, table).toBe(1);
      }
      const orals = await rows<{ material_id: number }>(sql`SELECT material_id FROM oral_sessions WHERE auth_user_id = ${s.id}`);
      expect(orals.map((r) => r.material_id)).toEqual([b.material]);
      expect((await rows(sql`SELECT 1 FROM review_items WHERE material_id = ${a.material}`)).length).toBe(0);

      expect((await h.api("/join-requests", { method: "POST", token: s.token, json: { joinCode: a.code, studentName: s.name } })).status).toBe(201);
    });
  });

  describe("Cancellare un account", () => {
    const remove = (token: string, password = "password-giusta") => h.api("/me/delete", { method: "POST", token, json: { password } });

    it("dello studente non resta traccia in nessuna tabella; dei compagni si'", async () => {
      const t = await teacher();
      const c = await course(await institution(), t);
      const s = user("studente", `Bruno ${run}`);
      const mate = user("studente", `Carla ${run}`);
      await enrol(s, c);
      await enrol(mate, c);
      await db.execute(sql`INSERT INTO device_tokens (auth_user_id, token, platform) VALUES (${s.id}, ${`dev-${s.id}`}, 'android')`);
      await db.execute(sql`INSERT INTO ai_usage (day, auth_user_id, cost_micros) VALUES ('2020-01-01', ${s.id}, 7)`);

      // Su Supabase l'accesso sta nello stesso database: deve sparire anche quello.
      await db.execute(sql`CREATE SCHEMA IF NOT EXISTS auth`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS auth.users (id text PRIMARY KEY)`);
      await db.execute(sql`INSERT INTO auth.users (id) VALUES (${s.id}), (${mate.id})`);

      expect((await remove(s.token, "sbagliata")).status).toBe(403);
      expect((await whereIs(s.id)).length).toBeGreaterThan(5);
      expect((await remove(s.token)).status).toBe(204);
      expect(await whereIs(s.id)).toEqual([]);
      expect(await whereIs(s.name)).toEqual([]);
      expect((await rows<{ id: string }>(sql`SELECT id FROM auth.users WHERE id IN (${s.id}, ${mate.id})`)).map((r) => r.id)).toEqual([mate.id]);
      expect((await whereIs(mate.id)).length).toBeGreaterThan(5);
      expect(h.removedFiles.filter((f) => f.includes(s.id)).length).toBe(2);
      // La spesa del mese non cala perche' qualcuno se n'e' andato.
      expect((await rows(sql`SELECT 1 FROM ai_usage WHERE day = '2020-01-01' AND cost_micros = 7`)).length).toBeGreaterThan(0);
    });

    it("un docente solo non lascia un corso con studenti; con un collega si'", async () => {
      const inst = await institution();
      const t = await teacher(`Dario ${run}`);
      const heir = await teacher("Erede Prova");
      await member(inst, t.tid, "amministratore");
      const c = await course(inst, t);
      const s = user("studente");
      await enrol(s, c);
      const file = `/objects/uploads/${t.id}/a/dispensa.pdf`;
      await db.execute(sql`UPDATE materials SET file_url = ${file} WHERE id = ${c.material}`);
      const draft = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content, file_url) VALUES (${t.tid}, 'Bozza', 'X', 'Y', 'Z', ${`/objects/uploads/${t.id}/b/bozza.pdf`}) RETURNING id`);
      await db.execute(sql`INSERT INTO class_post_comments (post_id, auth_user_id, author_name, author_role, body) VALUES (${c.post}, ${t.id}, ${t.name}, 'docente', 'Risposta')`);

      const alone = await remove(t.token);
      expect(alone.status).toBe(409);
      const [{ name }] = await rows<{ name: string }>(sql`SELECT name FROM classes WHERE id = ${c.cls}`);
      expect(await error(alone)).toBe(
        `Sei l'unico docente di "${name}", che ha ancora studenti iscritti. Aggiungi prima un collega al corso: studenti e voti restano dove sono.`,
      );
      await db.execute(sql`INSERT INTO class_teachers (class_id, teacher_id, role) VALUES (${c.cls}, ${heir.tid}, 'docente')`);
      await member(inst, heir.tid, "docente");
      expect(await error(await remove(t.token))).toContain("unico amministratore");
      expect(h.removedFiles.filter((f) => f.includes(t.id))).toEqual([]);
      await db.execute(sql`UPDATE institution_members SET role = 'amministratore' WHERE teacher_id = ${heir.tid}`);

      expect((await remove(t.token)).status).toBe(204);
      // Resta solo l'indirizzo del file che il corso usa ancora.
      expect(await whereIs(t.id)).toEqual(["materials.file_url"]);
      expect(await whereIs(t.name)).toEqual([]);
      expect(h.removedFiles.filter((f) => f.includes(t.id))).toEqual([`uploads/${t.id}/b/bozza.pdf`]);
      expect((await rows(sql`SELECT 1 FROM materials WHERE id = ${draft}`)).length).toBe(0);
      const [cls] = await rows<{ teacher_id: number; teacher_name: string }>(sql`SELECT teacher_id, teacher_name FROM classes WHERE id = ${c.cls}`);
      expect(cls).toEqual({ teacher_id: heir.tid, teacher_name: "Erede Prova" });
      expect((await rows(sql`SELECT 1 FROM class_teachers WHERE class_id = ${c.cls} AND teacher_id = ${heir.tid} AND role = 'coordinatore'`)).length).toBe(1);
      expect((await h.api("/classes", { token: t.token })).status).toBe(403);
    });

    it("anche per chi non e' docente spariscono gli inviti alla sua email, e solo quelli", async () => {
      const inst = await institution();
      const [guest, other] = [user("studente"), user("studente")];
      for (const [k, email] of [["maiuscolo", guest.email.toUpperCase()], ["revocato", guest.email], ["altro", other.email]]) {
        await db.execute(sql`INSERT INTO invites (institution_id, token, email, role, status)
          VALUES (${inst}, ${`${k}-${run}`}, ${email}, 'docente', ${k === "revocato" ? "revoked" : "pending"})`);
      }
      expect((await remove(guest.token)).status).toBe(204);
      const left = await rows<{ email: string }>(sql`SELECT email FROM invites WHERE institution_id = ${inst}`);
      expect(left).toEqual([{ email: other.email }]);
    });

    it("se l'accesso non si puo' cancellare, i file restano al loro posto e si puo' riprovare", async () => {
      const c = await course(await institution(), await teacher());
      const s = user("studente");
      await enrol(s, c);
      await db.execute(sql`CREATE SCHEMA IF NOT EXISTS auth`);
      await db.execute(sql`CREATE TABLE IF NOT EXISTS auth.users (id text PRIMARY KEY)`);
      await db.execute(sql`INSERT INTO auth.users (id) VALUES (${s.id})`);
      // Una riga che dipende dall'accesso e ne impedisce la cancellazione.
      await db.execute(sql`CREATE TABLE auth.prova_blocco (user_id text REFERENCES auth.users (id))`);
      try {
        await db.execute(sql`INSERT INTO auth.prova_blocco (user_id) VALUES (${s.id})`);
        expect((await remove(s.token)).status).toBe(502);
        expect(h.removedFiles.filter((f) => f.includes(s.id))).toEqual([]);
        expect((await rows(sql`SELECT 1 FROM students WHERE auth_user_id = ${s.id}`)).length).toBe(1);
      } finally {
        await db.execute(sql`DROP TABLE auth.prova_blocco`);
      }
      expect((await remove(s.token)).status).toBe(204);
      expect((await rows(sql`SELECT 1 FROM auth.users WHERE id = ${s.id}`)).length).toBe(0);
      expect(h.removedFiles.filter((f) => f.includes(s.id)).length).toBe(2);
    });

    it("due amministratori che se ne vanno insieme: uno resta", async () => {
      for (let round = 0; round < 15; round++) {
        // Due istituti in comune, con le iscrizioni in ordine opposto: nessuno stallo.
        const [x, y] = [await institution(), await institution()];
        const [p, q] = [await teacher(), await teacher()];
        for (const [inst, t] of [[x, p], [y, p], [y, q], [x, q]] as const) await member(inst, t.tid, "amministratore");
        await member(x, (await teacher()).tid, "docente");
        const answers = await Promise.all([remove(p.token), remove(q.token)]);
        expect(answers.map((r) => r.status).sort(), `giro ${round}`).toEqual([204, 409]);
        expect(await error(answers.find((r) => r.status === 409)!)).toContain("unico amministratore");
        const admins = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM institution_members WHERE institution_id IN (${x}, ${y}) AND role = 'amministratore'`);
        expect(admins[0].n).toBe(2);
      }
    });
  });

  describe("Le righe piu' vecchie, che ricordano solo il nome", () => {
    /** Due corsi con una dispensa in comune e una solo del primo, e righe vecchie su entrambe. */
    async function sharedCourses(name: string) {
      const inst = await institution();
      const t = await teacher();
      const [a, b] = [await course(inst, t), await course(inst, t)];
      await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${b.material}, ${a.cls})`);
      for (const c of [a, b]) {
        await db.execute(sql`INSERT INTO review_items (material_id, student_name, topic, due_date) VALUES (${c.material}, ${name}, 'Vecchio', '2030-01-01')`);
        await db.execute(sql`UPDATE written_exams SET student_name = ${name}, student_answer = 'Risposta', grade = 7, feedback = 'Bene' WHERE id = ${c.exam}`);
      }
      const left = async (c: Course) => ({
        reviews: (await rows(sql`SELECT 1 FROM review_items WHERE material_id = ${c.material} AND student_id IS NULL`)).length,
        grade: (await rows<{ grade: number | null }>(sql`SELECT grade FROM written_exams WHERE id = ${c.exam}`))[0].grade,
      });
      const join = (s: { id: string; name: string }, c: Course) =>
        id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${c.cls}, ${s.id}, ${s.name}) RETURNING id`);
      return { t, a, b, left, join };
    }
    const KEPT = { reviews: 1, grade: 7 };
    const GONE = { reviews: 0, grade: null };
    const deleteMe = (token: string) => h.api("/me/delete", { method: "POST", token, json: { password: "password-giusta" } });

    it("un omonimo in un altro corso con lo stesso materiale non perde le sue", async () => {
      const s = user("studente", `Elena ${run}`);
      const twin = user("studente", s.name);
      const { a, b, left, join } = await sharedCourses(s.name);
      await join(s, a);
      await join(twin, b);
      expect((await deleteMe(s.token)).status).toBe(204);
      expect(await left(b)).toEqual(KEPT);
      expect(await left(a)).toEqual(GONE);
      // Rimasto solo, il secondo porta via anche quelle in dubbio.
      expect((await deleteMe(twin.token)).status).toBe(204);
      expect(await left(b)).toEqual(GONE);
    });
    it("la stessa persona in due corsi non e' un omonimo di se stessa, in qualunque ordine si sia iscritta", async () => {
      for (const reverse of [false, true]) {
        const s = user("studente", `Fabio ${n} ${run}`);
        const { a, b, left, join } = await sharedCourses(s.name);
        for (const c of reverse ? [b, a] : [a, b]) await join(s, c);
        expect((await deleteMe(s.token)).status).toBe(204);
        expect([await left(a), await left(b)]).toEqual([GONE, GONE]);
      }
    });
    it("chi esce da un corso solo tiene le righe che possono essere dell'altro", async () => {
      const s = user("studente", `Gaia ${run}`);
      const { t, a, b, left, join } = await sharedCourses(s.name);
      const sid = await join(s, a);
      await join(s, b);
      expect((await h.api(`/students/${sid}`, { method: "DELETE", token: t.token })).status).toBe(204);
      expect(await left(a)).toEqual(GONE);
      expect(await left(b)).toEqual(KEPT);
    });
  });
});

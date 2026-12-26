import { createHash } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { startHarness, type FakeUser, type Harness } from "../helpers/harness";

/** Un codice vale una volta: una persona diventa docente e crea un istituto. */
const DB_URL = process.env.TEST_DATABASE_URL;
const USED = "Questo codice è già stato usato. Se il tuo istituto usa già Sillabo, chiedi un invito a un collega.";
const NEEDED = "Per creare un istituto serve un codice di Sillabo. Se il tuo istituto usa già Sillabo, chiedi un invito all'amministratore.";
const STUDENT = "Questo account è registrato come studente: non può accettare un invito docente.";

describe.skipIf(!DB_URL)("Codici docente monouso", () => {
  let h: Harness;
  let sql: typeof import("drizzle-orm").sql;
  let db: typeof import("@sillabo/db").db;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const rows = async <T,>(q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];
  const id = async (q: ReturnType<typeof sql>) => (await rows<{ id: number }>(q))[0].id;
  const error = async (r: Response) => ((await r.json()) as { error: string }).error;
  let n = 0;
  let codes: string[] = [];
  const hash = (code: string) => createHash("sha256").update(code.replace(/[\s-]/g, "").toUpperCase()).digest("hex");
  const hashes: string[] = [];

  function user(role: FakeUser["role"] = null) {
    const uid = `cd-${++n}-${run}`;
    const u: FakeUser = { id: uid, email: `${uid}@t.it`, role, name: "Persona Prova" };
    return { ...u, token: h.tokenFor(u) };
  }
  async function teacher() {
    const u = user("docente");
    return { ...u, tid: await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${u.id}, ${u.name}, ${u.email}) RETURNING id`) };
  }
  const become = (token: string, activationCode?: string) => h.api("/onboarding/role", { method: "POST", token, json: { role: "docente", activationCode } });
  const create = (token: string, activationCode?: string, name = `Codici ${run}`) =>
    h.api("/institutions", { method: "POST", token, json: { name, city: "Test", activationCode } });
  const uses = (code: string) =>
    rows<{ teacher: number | null; spent: boolean }>(
      sql`SELECT used_by_teacher_id AS teacher, institution_created_at IS NOT NULL AS spent FROM activation_code_uses WHERE code_hash = ${hash(code)}`,
    );
  const isTeacher = async (uid: string) => (await rows(sql`SELECT 1 FROM teachers WHERE auth_user_id = ${uid}`)).length === 1;
  const adminOf = async (uid: string) =>
    (await rows(sql`SELECT 1 FROM institution_members m JOIN teachers t ON t.id = m.teacher_id WHERE t.auth_user_id = ${uid} AND m.role = 'amministratore'`)).length;

  beforeAll(async () => {
    h = await startHarness();
    ({ sql } = await import("drizzle-orm"));
    ({ db } = await import("@sillabo/db"));
  });
  beforeEach(() => {
    n += 1;
    codes = ["A", "B", "C"].map((x) => `CODICE-${x}-${n}-${run}`);
    hashes.push(...codes.map(hash));
    process.env.TEACHER_ACTIVATION_CODES = codes.join(",");
  });
  afterEach(() => {
    delete process.env.TEACHER_ACTIVATION_CODES;
    h.profileFails(false);
  });
  afterAll(async () => {
    if (!h) return;
    await db.execute(sql`DELETE FROM activation_code_uses WHERE code_hash IN (${sql.join(hashes.map((x) => sql`${x}`), sql`, `)})`);
    await db.execute(sql`DELETE FROM institutions WHERE name = ${`Codici ${run}`}`);
    await db.execute(sql`DELETE FROM teachers WHERE auth_user_id LIKE ${`cd-%-${run}`}`);
    await h.stop();
  });

  describe("Diventare docente", () => {
    it("il secondo che usa lo stesso codice viene rifiutato, comunque lo scriva", async () => {
      const [a, b] = [user(), user()];
      expect((await become(a.token, codes[0])).status).toBe(200);
      const refused = await become(b.token, codes[0].toLowerCase().replaceAll("-", " "));
      expect(refused.status).toBe(403);
      expect(await error(refused)).toBe(USED);
      expect(await isTeacher(b.id)).toBe(false);
      const me = (await (await h.api("/me", { token: b.token })).json()) as { role: string | null };
      expect(me.role).toBeNull();
      // L'altro codice resta buono.
      expect((await become(b.token, codes[1])).status).toBe(200);
    });
    it("del codice si conserva solo l'impronta", async () => {
      await become(user().token, codes[0]);
      const saved = await rows<{ code_hash: string }>(sql`SELECT * FROM activation_code_uses`);
      expect(saved.some((r) => r.code_hash === hash(codes[0]))).toBe(true);
      expect(JSON.stringify(saved)).not.toContain("CODICE");
    });
    it("piu' persone insieme con lo stesso codice: ne passa una", async () => {
      const people = Array.from({ length: 8 }, () => user());
      const statuses = (await Promise.all(people.map((p) => become(p.token, codes[0])))).map((r) => r.status);
      expect(statuses.sort()).toEqual([200, ...Array(7).fill(403)]);
      expect((await Promise.all(people.map((p) => isTeacher(p.id)))).filter(Boolean).length).toBe(1);
    });
    it("se il ruolo non si salva il codice resta buono e si puo' riprovare", async () => {
      const a = user();
      h.profileFails(true);
      expect((await become(a.token, codes[0])).status).toBe(500);
      expect(await uses(codes[0])).toEqual([]);
      expect(await isTeacher(a.id)).toBe(false);
      h.profileFails(false);
      expect((await become(a.token, codes[0])).status).toBe(200);
      expect((await uses(codes[0])).length).toBe(1);
    });
    it("un doppio clic va a buon fine e usa un codice solo", async () => {
      const a = user();
      const answers = await Promise.all([codes[0], codes[0], codes[1], codes[1]].map((c) => become(a.token, c)));
      expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      expect((await uses(codes[0])).length + (await uses(codes[1])).length).toBe(1);
    });
    it("chi e' gia' docente ripete la richiesta senza usare il codice", async () => {
      expect((await become((await teacher()).token, codes[0])).status).toBe(200);
      expect(await uses(codes[0])).toEqual([]);
    });
  });

  describe("Creare un istituto", () => {
    it("chi e' entrato con un codice ne crea uno, e ne diventa amministratore", async () => {
      const a = user();
      await become(a.token, codes[0]);
      expect((await uses(codes[0]))[0].spent).toBe(false);
      expect((await create(a.token)).status).toBe(201);
      expect(await adminOf(a.id)).toBe(1);
      expect((await uses(codes[0]))[0].spent).toBe(true);

      const again = await create(a.token);
      expect(again.status).toBe(403);
      expect(await error(again)).toBe(NEEDED);
      const same = await create(a.token, codes[0]);
      expect(same.status).toBe(403);
      expect(await error(same)).toBe(USED);
      expect((await create(a.token, codes[1])).status).toBe(201);
      expect(await adminOf(a.id)).toBe(2);
    });
    it("un docente senza codice viene fermato; con un codice nuovo passa, e il codice e' speso", async () => {
      const t = await teacher();
      for (const blank of [undefined, "", "   "]) {
        const refused = await create(t.token, blank);
        expect(refused.status).toBe(403);
        expect(await error(refused)).toBe(NEEDED);
      }
      const wrong = await create(t.token, "CODICE-INVENTATO-1");
      expect(wrong.status).toBe(403);
      expect(await error(wrong)).toContain("Codice non valido");
      expect(await adminOf(t.id)).toBe(0);
      expect((await create(t.token, codes[0])).status).toBe(201);
      expect(await uses(codes[0])).toEqual([{ teacher: t.tid, spent: true }]);
      expect(await error(await become(user().token, codes[0]))).toBe(USED);
    });
    it("richieste insieme: un codice, un istituto", async () => {
      const a = user();
      await become(a.token, codes[0]);
      const mine = await Promise.all([1, 2, 3, 4].map(() => create(a.token)));
      expect(mine.map((r) => r.status).sort()).toEqual([201, 403, 403, 403]);
      expect(await adminOf(a.id)).toBe(1);

      const others = await Promise.all([1, 2, 3, 4].map(() => teacher()));
      const answers = await Promise.all(others.map((t) => create(t.token, codes[1])));
      expect(answers.map((r) => r.status).sort()).toEqual([201, 403, 403, 403]);
    });
    it("se l'istituto non si salva il codice resta da spendere", async () => {
      const a = user();
      await become(a.token, codes[0]);
      // Postgres non accetta questo carattere: la creazione fallisce dopo il controllo del codice.
      expect((await create(a.token, undefined, "Rotto\u0000")).status).toBe(500);
      expect((await uses(codes[0]))[0].spent).toBe(false);
      expect((await create(a.token)).status).toBe(201);
    });
    it("chi ha gia' un istituto continua a usarlo senza codice", async () => {
      const t = await teacher();
      const inst = await id(sql`INSERT INTO institutions (name, city) VALUES (${`Codici ${run}`}, 'Test') RETURNING id`);
      await db.execute(sql`INSERT INTO institution_members (institution_id, teacher_id, role) VALUES (${inst}, ${t.tid}, 'amministratore')`);
      expect(((await (await h.api("/institutions", { token: t.token })).json()) as Array<{ id: number }>).map((i) => i.id)).toEqual([inst]);
      expect((await h.api("/classes", { method: "POST", token: t.token, json: { institutionId: inst, name: "Corso", gradeLevel: "1° anno" } })).status).toBe(201);
    });
  });

  it("cancellato l'account, il codice resta usato e non dice piu' di chi era", async () => {
    const a = user();
    await become(a.token, codes[0]);
    await create(a.token);
    expect((await uses(codes[0]))[0].teacher).not.toBeNull();
    expect((await h.api("/me/delete", { method: "POST", token: a.token, json: { password: "password-giusta" } })).status).toBe(204);
    expect(await isTeacher(a.id)).toBe(false);
    expect(await uses(codes[0])).toEqual([{ teacher: null, spent: true }]);
    expect(await error(await become(user().token, codes[0]))).toBe(USED);
  });

  describe("Inviti", () => {
    async function invite(email: string) {
      const inst = await id(sql`INSERT INTO institutions (name, city) VALUES (${`Codici ${run}`}, 'Test') RETURNING id`);
      const cls = await id(sql`INSERT INTO classes (institution_id, name, grade_level, teacher_name, join_code)
        VALUES (${inst}, 'Corso', '1° anno', 'Prof', ${`C${++n}${run.slice(-6)}`}) RETURNING id`);
      const token = `cd-inv-${n}-${run}`;
      await db.execute(sql`INSERT INTO invites (institution_id, token, email, role) VALUES (${inst}, ${token}, ${email}, 'docente')`);
      return { cls, accept: (bearer: string) => h.api(`/invites/${token}/accept`, { method: "POST", token: bearer }) };
    }
    const enrol = (cls: number, uid: string) => db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${cls}, ${uid}, 'Persona Prova')`);
    const request = (cls: number, uid: string) =>
      db.execute(sql`INSERT INTO class_join_requests (class_id, auth_user_id, student_name, status) VALUES (${cls}, ${uid}, 'Persona Prova', 'pending')`);

    it("chi risulta studente non accetta un invito docente, qualunque ruolo dica il profilo", async () => {
      for (const role of [null, "docente"] as const) {
        for (const record of [enrol, request]) {
          const u = user(role);
          const { cls, accept } = await invite(u.email);
          await record(cls, u.id);
          const refused = await accept(u.token);
          expect(refused.status).toBe(409);
          expect(await error(refused)).toBe(STUDENT);
          expect(await isTeacher(u.id)).toBe(false);
        }
      }
    });
    it("chi e' gia' docente accetta anche se segue un corso, e chi e' nuovo pure", async () => {
      const t = await teacher();
      const first = await invite(t.email);
      await enrol(first.cls, t.id);
      expect((await first.accept(t.token)).status).toBe(200);
      const u = user();
      expect((await (await invite(u.email)).accept(u.token)).status).toBe(200);
    });
  });
});

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { startHarness, type FakeUser } from "../helpers/harness";

/**
 * Il flusso di lavoro, provato nel browser: iscrizione, approvazione, secondo
 * corso, quiz, registro. Poi una visita a tutte le pagine dichiarate in
 * App.tsx, per i tre tipi d'istituto, a schermo grande e da telefono.
 *
 * Si lancia con scripts/agenti/prova-flusso.sh.
 */
const SITE = process.env.SILLABO_SITO!;
const OUT = process.env.SILLABO_FLUSSO_OUT!;
const QUICK = process.env.SILLABO_FLUSSO_RAPIDO === "1";

function loadPlaywright(): any {
  const require = createRequire(import.meta.url);
  try {
    return require("playwright");
  } catch {
    return require(path.join(execSync("npm root -g").toString().trim(), "playwright"));
  }
}

const problems: string[] = [];
const steps: Array<{ name: string; ok: boolean }> = [];
let where = "avvio";
const problem = (what: string, at = where) => problems.push(`[${at}] ${what}`);

const h = await startHarness();
const { sql } = await import("drizzle-orm");
const { db } = await import("@sillabo/db");
const id = async (q: ReturnType<typeof sql>) => ((await db.execute(q)).rows[0] as { id: number }).id;
const run = `${Date.now()}`;

// Il "modello" da' per buone le risposte del quiz, fa sempre la stessa domanda e propone sempre lo stesso voto.
h.anthropicReplies(() => JSON.stringify({ correct: true, feedback: "Risposta corretta.", reply: "Che cosa accade alla domanda se il prezzo sale?", finished: false, grade: 7, diagnosis: [] }));

// --- sito statico + inoltro delle chiamate all'API
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".webmanifest": "application/json" };
const site = http.createServer((req, res) => {
  if (req.url!.startsWith("/api/")) {
    const up = http.request(h.baseUrl + req.url, { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode!, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    req.pipe(up);
    return;
  }
  const file = path.join(SITE, path.normalize(decodeURIComponent(req.url!.split("?")[0])));
  const target = file.startsWith(SITE) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(SITE, "index.html");
  res.writeHead(200, { "content-type": TYPES[path.extname(target)] ?? "application/octet-stream" });
  fs.createReadStream(target).pipe(res);
});
await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const browser = await loadPlaywright().chromium.launch();

async function openAs(user: FakeUser, mobile = false) {
  const token = h.tokenFor(user);
  const ctx = await browser.newContext({ locale: "it-IT", viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
  const authUser = { id: user.id, aud: "authenticated", role: "authenticated", email: user.email, app_metadata: {}, user_metadata: { role: user.role, full_name: user.name }, created_at: new Date().toISOString() };
  const session = { access_token: token, refresh_token: "r", token_type: "bearer", expires_in: 360000, expires_at: Math.floor(Date.now() / 1000) + 360000, user: authUser };
  // Una volta sola: chi esce deve restare fuori anche ricaricando.
  await ctx.addInitScript((s: string) => {
    if (sessionStorage.getItem("prova")) return;
    sessionStorage.setItem("prova", "1");
    localStorage.setItem("sb-fake-auth-token", s);
  }, JSON.stringify(session));
  // Niente esce dalla macchina: ne' font, ne' Supabase.
  await ctx.route("**/*", (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin === base || ["data:", "blob:"].includes(url.protocol)) return route.continue();
    if (url.hostname === "fake.local") return route.fulfill({ json: authUser });
    return route.abort();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  /** Dove si trova questa finestra, quando ne girano piu' insieme. */
  const at: { url?: string } = {};
  page.on("pageerror", (e: Error) => problem(`errore nella pagina: ${e.message}`, at.url));
  page.on("response", (r: any) => {
    if (r.url().startsWith(`${base}/api/`) && r.status() >= 400) problem(`${r.request().method()} ${r.url().slice(base.length)} -> ${r.status()}`, at.url);
  });
  return { page, at, token, close: () => ctx.close() };
}

async function step(name: string, fn: () => Promise<void>, page?: any) {
  where = name;
  const before = problems.length;
  try {
    await fn();
  } catch (e) {
    problem((e as Error).message.split("\n")[0]);
    await page?.screenshot({ path: path.join(OUT, `errore-${steps.length + 1}.png`) }).catch(() => {});
  }
  steps.push({ name, ok: problems.length === before });
}

// --- dati di partenza
const student = (tag: string): FakeUser => ({ id: `fl-${tag}-${run}`, email: `${tag}-${run}@prova.it`, role: "studente", name: "Anna Neri" });
async function course(kind: string, name: string, institution?: number) {
  const user: FakeUser = { id: `fl-${name}-${run}`.replace(/\W/g, "-"), email: `${name.replace(/\W/g, "")}-${run}@prova.it`, role: "docente", name: `Docente ${name}` };
  const token = h.tokenFor(user);
  const teacher = await id(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${user.id}, ${user.name}, ${user.email}) RETURNING id`);
  const inst = institution ?? (await id(sql`INSERT INTO institutions (name, city, kind) VALUES (${`Istituto ${kind} ${run}`}, 'Prova', ${kind}) RETURNING id`));
  // Con il modulo attivo si provano anche le sue lezioni.
  await db.execute(sql`INSERT INTO institution_modules (institution_id, module_id, active) SELECT ${inst}, id, true FROM modules WHERE key = 'ed-finanziaria' ON CONFLICT DO NOTHING`);
  await db.execute(sql`INSERT INTO institution_members (institution_id, teacher_id, role) VALUES (${inst}, ${teacher}, 'amministratore') ON CONFLICT DO NOTHING`);
  const res = await h.api("/classes", { method: "POST", token, json: { institutionId: inst, name, gradeLevel: "2° anno" } });
  if (!res.ok) throw new Error(`creazione classe: ${res.status} ${await res.text()}`);
  const cls = (await res.json()) as { id: number; joinCode: string };
  const material = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
    VALUES (${teacher}, ${`Dispensa di ${name}`}, ${name}, '2° anno', 'La domanda cala quando il prezzo sale.') RETURNING id`);
  await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${material}, ${cls.id})`);
  await db.execute(sql`INSERT INTO questions (material_id, question, answer, topic, difficulty) VALUES (${material}, 'Che cosa accade alla domanda se il prezzo sale?', 'Cala', 'Domanda', 'medio')`);
  return { user, token, teacher, inst, cls, material, name };
}
const teachers: number[] = [];
const insts: number[] = [];

// --- 1. il percorso principale
const eco = await course("universita", "Economia");
const dir = await course("universita", "Diritto", eco.inst);
const sta = await course("universita", "Statistica", eco.inst);
teachers.push(eco.teacher, dir.teacher, sta.teacher);
insts.push(eco.inst);
const anna: FakeUser = { ...student("anna"), besDsa: true };
const a = await openAs(anna);
const te = await openAs(eco.user);
const td = await openAs(dir.user);
const ts = await openAs(sta.user);

/** Si sposta toccando il menu, senza ricaricare la pagina: come fa una persona. */
const menu = (href: string) => a.page.locator(`nav a[href="${href}"]`).filter({ visible: true }).first().click();
const askToJoin = async (code: string) => {
  await a.page.locator("#join-code").fill(code);
  await a.page.getByRole("button", { name: "Chiedi di entrare" }).click();
  await a.page.getByText("In attesa del docente").waitFor();
};
const approve = async (t: typeof te) => {
  await t.page.goto(`${base}/cattedra/richieste`);
  await t.page.getByRole("button", { name: "Approva" }).click();
  await t.page.getByText("Approvata").first().waitFor();
};
await step("Lo studente chiede di entrare nel primo corso", async () => {
  await a.page.goto(base);
  await a.page.getByPlaceholder("es. AB12CD").fill(eco.cls.joinCode);
  await a.page.getByRole("button", { name: "Richiedi iscrizione" }).click();
  await a.page.getByText("Richiesta in attesa").waitFor();
}, a.page);
await step("Il docente approva", () => approve(te), te.page);
await step("Lo studente trova il materiale del corso", async () => {
  await a.page.goto(`${base}/studio`);
  await a.page.getByText("Dispensa di Economia").waitFor();
}, a.page);
await step("Lo studente aggiunge un secondo corso dal profilo", async () => {
  await a.page.goto(`${base}/studio/profilo`);
  await askToJoin(dir.cls.joinCode);
}, a.page);
await step("Il secondo docente approva", () => approve(td), td.page);
await step("Il corso appena approvato compare passando dal menu", async () => {
  await menu("/studio");
  await a.page.getByText("Dispensa di Diritto").waitFor();
  await a.page.getByRole("group", { name: "Filtra per corso" }).getByRole("button", { name: "Diritto" }).waitFor();
  await menu("/studio/foto");
  await a.page.getByLabel(/A quale corso/).locator("option", { hasText: "Docente Diritto" }).waitFor({ state: "attached" });
}, a.page);
await step("Un altro corso arriva con i suoi materiali, sempre dal menu", async () => {
  // Qui l'elenco dei materiali e' gia' stato letto da poco: deve aggiornarsi lo stesso.
  await menu("/studio/profilo");
  await askToJoin(sta.cls.joinCode);
  await approve(ts);
  await menu("/studio");
  await a.page.getByRole("group", { name: "Filtra per corso" }).getByRole("button", { name: "Statistica" }).click();
  await a.page.getByText("Dispensa di Statistica").waitFor();
}, a.page);
await step("Lo studente vede entrambi i corsi e li filtra", async () => {
  await a.page.goto(`${base}/studio/profilo`);
  await a.page.getByText("Docente Diritto").waitFor();
  await a.page.screenshot({ path: path.join(OUT, "corsi-profilo.png"), fullPage: true });
  await a.page.goto(`${base}/studio`);
  await a.page.getByText("Dispensa di Diritto").waitFor();
  await a.page.getByRole("button", { name: "Economia", exact: true }).click();
  await a.page.getByText("Dispensa di Diritto").waitFor({ state: "detached" });
  await a.page.getByText("Dispensa di Economia").waitFor();
  await a.page.screenshot({ path: path.join(OUT, "corsi-studio.png"), fullPage: true });
}, a.page);
await step("Lo studente comunica la segnalazione BES/DSA a un solo corso", async () => {
  await a.page.goto(`${base}/studio/profilo`);
  await a.page.getByRole("switch", { name: /Economia/ }).click();
  await a.page.getByText("Ora i docenti di Economia lo sanno").first().waitFor();
  await a.page.screenshot({ path: path.join(OUT, "bes-per-corso.png"), fullPage: true });
  for (const [c, expected] of [[eco, true], [dir, false]] as const) {
    const list = (await (await h.api(`/classes/${c.cls.id}/students`, { token: c.token })).json()) as Array<{ besDsa: boolean }>;
    if (list[0]?.besDsa !== expected) problem(`${c.name}: il docente vede la segnalazione = ${list[0]?.besDsa}, atteso ${expected}`);
  }
}, a.page);
await step("La foto di un compito chiede a quale corso consegnare", async () => {
  await a.page.goto(`${base}/studio/foto`);
  await a.page.getByLabel(/A quale corso/).selectOption({ label: "Diritto — Docente Diritto" });
}, a.page);
let shared = 0;
await step("Il materiale collegato alla foto decide i corsi proponibili", async () => {
  shared = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
    VALUES (${eco.teacher}, 'Appunti comuni', 'Economia', '2° anno', 'Il contratto e il mercato.') RETURNING id`);
  await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${shared}, ${eco.cls.id}), (${shared}, ${dir.cls.id})`);
  await a.page.goto(`${base}/studio/foto`);
  const course = a.page.getByLabel(/A quale corso/);
  const material = a.page.locator("select").filter({ hasText: "Appunti comuni" });
  const check = async (what: string, chosen: string, offered: number[]) => {
    const value = await course.inputValue();
    if (value !== chosen) problem(`${what}: corso scelto "${value}", atteso "${chosen}"`);
    const values: string[] = await course.locator("option").evaluateAll((o: any[]) => o.map((x) => x.value).filter(Boolean));
    if (values.sort().join() !== offered.map(String).sort().join()) problem(`${what}: corsi proposti ${values}, attesi ${offered}`);
  };
  await course.waitFor();
  await check("nessun materiale", "", [eco.cls.id, dir.cls.id, sta.cls.id]);
  await material.selectOption(String(eco.material));
  await check("materiale di un corso", String(eco.cls.id), [eco.cls.id]);
  await material.selectOption(String(shared));
  await check("materiale di due corsi", "", [eco.cls.id, dir.cls.id]);
  await course.selectOption(String(dir.cls.id));
  await check("corso scelto a mano", String(dir.cls.id), [eco.cls.id, dir.cls.id]);
}, a.page);
await step("Lo studente svolge un quiz e riceve la correzione", async () => {
  await a.page.goto(`${base}/studio/material/${eco.material}/quiz`);
  await a.page.getByRole("button", { name: "Inizia Esercitazione" }).click();
  await a.page.getByPlaceholder("Scrivi la tua risposta qui...").first().fill("La domanda diminuisce");
  await a.page.getByRole("button", { name: "Consegna Quiz" }).click();
  await a.page.getByText("Quiz Completato!").waitFor();
}, a.page);
await step("La pratica non diventa un voto, e resta nel suo corso", async () => {
  for (const c of [eco, dir]) {
    const reg = (await (await h.api(`/classes/${c.cls.id}/registro`, { token: c.token })).json()) as { students: Array<{ name: string; gradesCount: number }> };
    if (reg.students.length !== 1 || reg.students[0].gradesCount !== 0) problem(`registro di ${c.name}: ${JSON.stringify(reg.students)}`);
  }
  const { rows } = await db.execute(sql`SELECT class_id FROM quiz_attempts WHERE auth_user_id = ${anna.id}`);
  if (rows.length !== 1 || rows[0].class_id !== eco.cls.id) problem(`il quiz e' finito nella classe ${JSON.stringify(rows)}`);
});
/** Dal menu alla prova su "Appunti comuni", che e' in due corsi: Economia (il primo) e Diritto. */
const openShared = async (link: string) => {
  await menu("/studio");
  await a.page.locator(`a[href="/studio/material/${shared}/${link}"]`).first().click();
};
const pickCourse = async (what: string, shot: string, blocked?: () => Promise<void>) => {
  const course = a.page.getByLabel(/A quale corso/);
  await course.waitFor();
  if ((await course.inputValue()) !== "") problem(`${what}: un corso e' gia' scelto`);
  await blocked?.();
  await a.page.getByText("Manca il corso").first().waitFor();
  for (const [device, viewport] of [["telefono", { width: 390, height: 844 }], ["computer", { width: 1280, height: 900 }]] as const) {
    await a.page.setViewportSize(viewport);
    const over: number = await a.page.evaluate("document.documentElement.scrollWidth - window.innerWidth");
    if (over > 2) problem(`${what}, ${device}: la pagina scorre di lato di ${over}px`);
    await a.page.screenshot({ path: path.join(OUT, `scelta-corso-${shot}-${device}.png`), fullPage: true });
  }
  await course.selectOption({ label: "Diritto — Docente Diritto" });
};
const arrivedAt = async (what: string, table: string) => {
  const { rows } = await db.execute(sql`SELECT t.class_id FROM ${sql.raw(table)} WHERE t.auth_user_id = ${anna.id} AND m.id = ${shared}`);
  if (rows.length !== 1 || rows[0].class_id !== dir.cls.id) problem(`${what}: arrivato a ${JSON.stringify(rows)}, atteso ${dir.cls.id}`);
};
await step("Un quiz su un materiale di due corsi va a quello scelto", async () => {
  await db.execute(sql`INSERT INTO questions (material_id, question, answer, topic, difficulty) VALUES (${shared}, 'Che cos''e'' un contratto?', 'Un accordo', 'Contratto', 'medio')`);
  await openShared("quiz");
  const start = a.page.getByRole("button", { name: "Inizia Esercitazione" });
  await pickCourse("quiz", "quiz", () => start.click());
  await start.click();
  await a.page.getByPlaceholder("Scrivi la tua risposta qui...").first().fill("Un accordo fra due parti");
  await a.page.getByRole("button", { name: "Consegna Quiz" }).click();
  await a.page.getByText("Quiz Completato!").waitFor();
  await arrivedAt("quiz", "quiz_attempts t JOIN materials m ON m.id = t.material_id");
}, a.page);
await step("Un'interrogazione su un materiale di due corsi va a quello scelto", async () => {
  await openShared("orale");
  const start = a.page.getByRole("button", { name: /Siediti alla cattedra/ });
  await pickCourse("interrogazione", "orale", () => start.click());
  await start.click();
  await a.page.getByText("Che cosa accade alla domanda se il prezzo sale?").waitFor();
  await arrivedAt("interrogazione", "oral_sessions t JOIN materials m ON m.id = t.material_id");
}, a.page);
await step("Dalla chat di un corso l'interrogazione e' gia' di quel corso", async () => {
  await a.page.goto(`${base}/studio/material/${shared}/orale?argomento=contratto&corso=${dir.cls.id}`);
  await a.page.getByText("Vale per Diritto, da cui sei partito.").waitFor();
  if (await a.page.getByLabel(/A quale corso/).count()) problem("chiede di nuovo il corso");
}, a.page);
await step("Un compito su un materiale di due corsi va a quello scelto, senza perdere il testo", async () => {
  await db.execute(sql`INSERT INTO written_exams (material_id, exam_type, prompt, assigned_by_teacher_id, status) VALUES (${shared}, 'problema', 'Spiega che cos''e'' un contratto.', ${eco.teacher}, 'assegnato')`);
  await openShared("scritto");
  await a.page.getByText("Spiega che cos'e' un contratto.").click();
  const text = a.page.getByPlaceholder("Scrivi qui il tuo svolgimento...");
  const send = a.page.getByRole("button", { name: "Consegna il compito" });
  await text.fill("Il contratto e' un accordo.");
  await pickCourse("compito", "scritto", () => send.click());
  if ((await text.inputValue()) !== "Il contratto e' un accordo.") problem("il testo scritto e' andato perso");
  await send.click();
  await a.page.getByText("Consegnato, in attesa del tuo docente").waitFor();
  await arrivedAt("compito", "written_exam_submissions t JOIN written_exams e ON e.id = t.exam_id JOIN materials m ON m.id = e.material_id");
}, a.page);
await step("Il docente dell'altro corso vede che la consegna non e' per lui", async () => {
  await te.page.goto(`${base}/cattedra/material/${shared}`);
  await te.page.getByText("0 consegne · 1 ad altri docenti").waitFor();
  await te.page.getByText("1 studente l'ha già consegnato a un altro docente").waitFor();
  await te.page.screenshot({ path: path.join(OUT, "compito-altro-docente.png"), fullPage: true });
}, te.page);
await step("Se il materiale arriva in una seconda classe a quiz iniziato, si sceglie senza perdere le risposte", async () => {
  const uno = await course("scuola", "Storia");
  const due = await course("scuola", "Arte", uno.inst);
  teachers.push(uno.teacher, due.teacher);
  insts.push(uno.inst);
  const who = student("due-classi");
  await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${uno.cls.id}, ${who.id}, ${who.name}), (${due.cls.id}, ${who.id}, ${who.name})`);
  const u = await openAs(who, true);
  await u.page.goto(`${base}/studio/material/${uno.material}/quiz`);
  await u.page.getByRole("button", { name: "Inizia Esercitazione" }).click();
  const answer = u.page.getByPlaceholder("Scrivi la tua risposta qui...").first();
  await answer.fill("La domanda diminuisce");
  if (await u.page.getByLabel(/A quale classe/).count()) problem("chiede la classe quando e' una sola");
  await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${uno.material}, ${due.cls.id})`);
  const expected = problems.length;
  await u.page.getByRole("button", { name: "Consegna Quiz" }).click();
  await u.page.getByText(/Scegli la classe a cui mandare questa prova/).first().waitFor();
  await u.page.getByLabel(/A quale classe/).selectOption({ label: "Arte — Docente Arte" });
  // Il rifiuto del server qui e' il risultato giusto.
  problems.splice(expected, problems.length, ...problems.slice(expected).filter((p) => !p.includes("/quiz-attempts -> 400")));
  await u.page.screenshot({ path: path.join(OUT, "scelta-classe-a-quiz-iniziato.png"), fullPage: true });
  if ((await answer.inputValue()) !== "La domanda diminuisce") problem("le risposte sono andate perse");
  await u.page.getByRole("button", { name: "Consegna Quiz" }).click();
  await u.page.getByText("Quiz Completato!").waitFor();
  const { rows } = await db.execute(sql`SELECT class_id FROM quiz_attempts WHERE auth_user_id = ${who.id}`);
  if (rows.length !== 1 || rows[0].class_id !== due.cls.id) problem(`il quiz e' finito nella classe ${JSON.stringify(rows)}`);
  await u.close();
});
await step("Un docente non apre il materiale del collega", async () => {
  const r = await h.api(`/materials/${eco.material}`, { token: dir.token });
  if (r.status !== 404) problem(`atteso 404, ricevuto ${r.status}`);
});
// Accessi e cancellazioni: con account a parte, cosi' il resto della prova non cambia.
await step("Senza codice non si diventa docente, con il codice si'", async () => {
  process.env.TEACHER_ACTIVATION_CODES = "PROVA-FLUSSO-2026";
  const u = await openAs({ ...student("nuovo-docente"), role: null, name: "Nuovo Docente" });
  await u.page.goto(`${base}/onboarding`);
  await u.page.getByRole("button", { name: /Sono un docente/ }).click();
  await u.page.getByLabel("Codice del tuo istituto").fill("CODICE-A-CASO-1");
  const expected = problems.length;
  await u.page.getByRole("button", { name: "Entra come docente" }).click();
  await u.page.getByText("Codice non valido").waitFor();
  // Il rifiuto del server qui e' il risultato giusto.
  problems.splice(expected, problems.length, ...problems.slice(expected).filter((p) => !p.includes("/onboarding/role -> 403")));
  await u.page.getByLabel("Codice del tuo istituto").fill("prova flusso 2026");
  await u.page.getByRole("button", { name: "Entra come docente" }).click();
  await u.page.waitForURL(`${base}/cattedra`);
  await u.close();
});
await step("Il docente toglie uno studente dal corso", async () => {
  const gone = student("tolto");
  const sid = await id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${dir.cls.id}, ${gone.id}, 'Ugo Tolto') RETURNING id`);
  await td.page.goto(`${base}/cattedra/registro/studente/${sid}`);
  await td.page.getByRole("button", { name: "Togli dal corso" }).click();
  await td.page.screenshot({ path: path.join(OUT, "togli-studente.png") });
  const confirm = td.page.getByRole("alertdialog").getByRole("button", { name: "Togli dal corso" });
  if (await confirm.isEnabled()) problem("si conferma senza scrivere il nome");
  await td.page.getByLabel(/Per confermare/).fill("ugo tolto");
  await confirm.click();
  await td.page.waitForURL(`${base}/cattedra/registro`);
  if ((await db.execute(sql`SELECT 1 FROM students WHERE id = ${sid}`)).rows.length) problem("lo studente c'e' ancora");
}, td.page);
await step("Uno studente cancella il proprio account", async () => {
  const gone = student("via");
  await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${dir.cls.id}, ${gone.id}, 'Eva Via')`);
  const u = await openAs(gone);
  await u.page.goto(`${base}/studio/profilo`);
  await u.page.getByRole("button", { name: "Cancella il mio account" }).click();
  await u.page.getByLabel(/Scrivi la tua password/).fill("password-giusta");
  await u.page.screenshot({ path: path.join(OUT, "cancella-account.png") });
  await u.page.getByRole("button", { name: "Cancella per sempre" }).click();
  await u.page.getByRole("link", { name: "Crea un account" }).first().waitFor();
  if ((await db.execute(sql`SELECT 1 FROM students WHERE auth_user_id = ${gone.id}`)).rows.length) problem("i dati ci sono ancora");
  await u.close();
});
await step("Chi ha dimenticato la password ne sceglie un'altra", async () => {
  const u = await openAs(student("smemorato"));
  // Prima da fuori: chiede il link.
  const ctx = await browser.newContext({ locale: "it-IT" });
  let asked = "";
  await ctx.route("http://fake.local/**", (route: any) => {
    asked = route.request().url() + (route.request().postData() ?? "");
    return route.fulfill({ json: {}, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${base}/sign-in`);
  await page.getByRole("link", { name: "Password dimenticata?" }).click();
  await page.getByLabel("Email").fill("anna@prova.it");
  await page.getByRole("button", { name: "Mandami il link" }).click();
  await page.getByText("Controlla la tua email").waitFor();
  if (!asked.includes("/recover") || !decodeURIComponent(asked).includes(`${base}/nuova-password`)) problem(`richiesta inattesa: ${asked}`);
  await page.goto(`${base}/nuova-password`);
  await page.getByText("Link scaduto").waitFor();
  // Un link che arriva alla home finisce comunque sulla pagina giusta.
  await page.goto(`${base}/#access_token=x&type=recovery`);
  await page.waitForURL(/nuova-password/);
  await ctx.close();
  // Poi dal link: la sessione c'e' gia'.
  await u.page.goto(`${base}/nuova-password`);
  await u.page.getByLabel("Nuova password").fill("nuova-segreta");
  await u.page.screenshot({ path: path.join(OUT, "nuova-password.png") });
  await u.page.getByRole("button", { name: "Salva la password" }).click();
  await u.page.waitForURL(`${base}/entra-in-classe`);
  await u.close();
});
await step("L'informativa si legge senza accedere", async () => {
  const ctx = await browser.newContext({ locale: "it-IT", viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const outside: string[] = [];
  page.on("request", (r: any) => { if (!r.url().startsWith(base) && !r.url().startsWith("data:")) outside.push(r.url()); });
  await page.goto(`${base}/privacy`);
  await page.getByRole("heading", { name: "Come trattiamo i tuoi dati" }).waitFor();
  await page.screenshot({ path: path.join(OUT, "privacy.png") });
  if (outside.length) problem(`richieste a terzi: ${outside.join(", ")}`);
  await ctx.close();
});
await Promise.all([a.close(), te.close(), td.close(), ts.close()]);

// --- 2. ogni pagina, per ogni tipo d'istituto
const source = fs.readFileSync(path.resolve(import.meta.dirname, "../../../web/src/App.tsx"), "utf8");
const routes = [...source.matchAll(/<Route path="(\/(?:cattedra|studio)[^"]*)"/g)].map((m) => m[1]);
const skipped = new Set<string>();
const SUSPECT = /\b(undefined|null|NaN|Invalid Date|\[object Object\])\b|non trovata|Qualcosa è andato storto/;
let visited = 0;
const rounds: Array<() => Promise<void>> = [];

for (const kind of QUICK ? ["universita"] : ["universita", "scuola", "business_school"]) {
  const c = kind === "universita" ? eco : await course(kind, kind === "scuola" ? "Matematica" : "Strategia");
  let who = anna;
  if (c !== eco) {
    teachers.push(c.teacher);
    insts.push(c.inst);
    who = student(kind);
    await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${c.cls.id}, ${who.id}, ${who.name})`);
  }
  const studentId = await id(sql`SELECT id FROM students WHERE class_id = ${c.cls.id}`);
  const lesson = await id(sql`SELECT id FROM module_lessons ORDER BY ord LIMIT 1`);
  const params: Record<string, number> = {
    "/cattedra/material/": c.material,
    "/studio/material/": c.material,
    "/cattedra/registro/studente/": studentId,
    "/studio/finanza/": lesson,
  };
  for (const [user, prefix] of [[c.user, "/cattedra"], [who, "/studio"]] as const) {
    for (const mobile of [false, true]) rounds.push(async () => {
      const s = await openAs(user, mobile);
      for (const route of routes.filter((r) => r.startsWith(prefix))) {
        const key = Object.keys(params).find((k) => route.startsWith(k));
        if (route.includes(":") && !key) {
          skipped.add(route);
          continue;
        }
        const url = route.replace(/:\w+/, String(key ? params[key] : ""));
        const at = (s.at.url = `${kind}${mobile ? ", telefono" : ""}: ${url}`);
        try {
          await s.page.goto(base + url, { waitUntil: "networkidle" });
          visited += 1;
          const text: string = await s.page.locator("body").innerText();
          const bad = text.match(SUSPECT);
          if (bad) problem(`testo sospetto "${bad[0]}"`, at);
          if (text.trim().length < 40) problem("pagina vuota", at);
          if (new URL(s.page.url()).pathname !== url) problem(`rimandato a ${new URL(s.page.url()).pathname}`, at);
          const over: number = await s.page.evaluate("document.documentElement.scrollWidth - window.innerWidth");
          if (over > 2) problem(`la pagina scorre di lato di ${over}px`, at);
        } catch (e) {
          problem((e as Error).message.split("\n")[0], at);
        }
      }
      await s.close();
    });
  }
}
// Quattro finestre alla volta: di piu' rallentano la macchina e falsano la prova.
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let next = rounds.shift(); next; next = rounds.shift()) await next();
}));

// --- resoconto
const unique = [...new Set(problems)];
const report = [
  `# Prova del flusso — ${new Date().toISOString().slice(0, 10)}`,
  "",
  unique.length ? `**${unique.length} problemi.**` : "**Nessun problema.**",
  "",
  "## Percorso",
  ...steps.map((s) => `- ${s.ok ? "OK" : "NO"} — ${s.name}`),
  "",
  `## Pagine: ${visited} visite`,
  ...(skipped.size ? [`Non provate (serve un dato che la prova non crea): ${[...skipped].join(", ")}`] : []),
  ...(unique.length ? ["", "## Problemi", ...unique.map((p) => `- ${p}`)] : []),
  "",
].join("\n");
fs.writeFileSync(path.join(OUT, "resoconto.md"), report);
console.log(report);

await browser.close();
site.close();
const list = (ids: number[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);
await db.execute(sql`DELETE FROM teachers WHERE auth_user_id = ${student("nuovo-docente").id}`);
await db.execute(sql`DELETE FROM materials WHERE teacher_id IN (${list(teachers)})`);
await db.execute(sql`DELETE FROM institutions WHERE id IN (${list(insts)})`);
await db.execute(sql`DELETE FROM teachers WHERE id IN (${list(teachers)})`);
await h.stop();
process.exit(unique.length ? 1 : 0);

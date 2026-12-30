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

const TEST_TITLE = "Funzioni, grafici e problemi: allenamento per la classe seconda";
const GUIDE_ASKS = "Che cosa accade al segno se moltiplichi per -1?";
// Il "modello" da' per buone le risposte del quiz, fa sempre la stessa domanda e propone sempre lo stesso voto.
h.anthropicReplies((r) => {
  const asked = String(r.system ?? "");
  if (asked.includes("INVALSI")) {
    const items = Array.from({ length: 5 }, (_, i) => ({ question: `Quanto fa ${i + 2} + ${i + 2}?`, options: [2 * i + 4, 2 * i + 5, 2 * i + 6, 2 * i + 7].map(String), correctIndex: 0, explanation: "Si somma.", area: "Numeri" }));
    return JSON.stringify({ title: TEST_TITLE, passage: null, items });
  }
  if (asked.includes("riassumi che cosa e' emerso")) return JSON.stringify({ signals: [], stuckPoints: [] });
  if (asked.includes("attivita' guidata assegnata dal docente")) return GUIDE_ASKS;
  return JSON.stringify({ correct: true, feedback: "Risposta corretta.", reply: "Che cosa accade alla domanda se il prezzo sale?", finished: false, grade: 7, diagnosis: [] });
});

// --- sito statico + inoltro delle chiamate all'API
/** I link di recupero portano un token vero e proprio (JWT): l'API di prova riconosce quello breve. */
const linkTokens = new Map<string, FakeUser>();
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".webmanifest": "application/json" };
const site = http.createServer((req, res) => {
  if (req.url!.startsWith("/api/")) {
    const linked = linkTokens.get((req.headers.authorization ?? "").replace("Bearer ", ""));
    const headers = linked ? { ...req.headers, authorization: `Bearer ${h.tokenFor(linked)}` } : req.headers;
    const up = http.request(h.baseUrl + req.url, { method: req.method, headers }, (r) => {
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

const authUserOf = (user: FakeUser) => ({ id: user.id, aud: "authenticated", role: "authenticated", email: user.email, app_metadata: {}, user_metadata: { role: user.role, full_name: user.name }, created_at: new Date().toISOString() });
/** L'indirizzo che arriva per email a chi ha dimenticato la password. */
function recoveryHash(user: FakeUser): string {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const jwt = `${part({ alg: "HS256" })}.${part({ sub: user.id, session_id: `s-${linkTokens.size}-${user.id}` })}.firma`;
  linkTokens.set(jwt, user);
  return `#access_token=${jwt}&refresh_token=r&expires_in=360000&token_type=bearer&type=recovery`;
}
const EXPIRED_HASH = "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired";

let lastPage: any;
async function openAs(user: FakeUser, mobile = false) {
  const token = h.tokenFor(user);
  const ctx = await browser.newContext({ locale: "it-IT", viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
  const authUser = authUserOf(user);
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
    if (url.hostname === "fake.local") {
      const linked = linkTokens.get((route.request().headers().authorization ?? "").replace("Bearer ", ""));
      return route.fulfill({ json: linked ? authUserOf(linked) : authUser });
    }
    return route.abort();
  });
  const page = (lastPage = await ctx.newPage());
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
    const [first, ...log] = (e as Error).message.split("\n");
    // Cosa si aspettava: senza, un'attesa scaduta non dice nulla.
    problem([first, log.find((l) => l.includes("waiting for"))?.replace(/\x1b\[\d+m/g, "").trim()].filter(Boolean).join(" "));
    await (page ?? lastPage)?.screenshot({ path: path.join(OUT, `errore-${steps.length + 1}.png`) }).catch(() => {});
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
const addItems = async (test: number) => {
  for (let n = 1; n <= 5; n++) {
    await db.execute(sql`INSERT INTO invalsi_items (test_id, ord, question, options, correct_index, explanation, area)
      VALUES (${test}, ${n}, ${`Quanto fa ${n} + ${n}?`}, ${JSON.stringify([2 * n, 2 * n + 1, 2 * n + 2, 2 * n + 3].map(String))}::jsonb, 0, 'Si somma.', 'Numeri')`);
  }
};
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
// Ogni codice vale una volta: a ogni prova due nuovi.
const CODES = [`PROVA-UNO-${run}`, `PROVA-DUE-${run}`];
process.env.TEACHER_ACTIVATION_CODES = CODES.join(",");
/** Esegue qualcosa che il server deve rifiutare: quel rifiuto e' il risultato giusto. */
const refusing = async (what: string, fn: () => Promise<void>, status = 403) => {
  const expected = problems.length;
  await fn();
  problems.splice(expected, problems.length, ...problems.slice(expected).filter((p) => !p.includes(`${what} -> ${status}`)));
};
await step("Senza codice non si diventa docente, con il codice si'", async () => {
  const u = await openAs({ ...student("nuovo-docente"), role: null, name: "Nuovo Docente" });
  await u.page.goto(`${base}/onboarding`);
  await u.page.getByRole("button", { name: /Sono un docente/ }).click();
  await u.page.getByLabel("Codice del tuo istituto").fill("CODICE-A-CASO-1");
  const expected = problems.length;
  await u.page.getByRole("button", { name: "Entra come docente" }).click();
  await u.page.getByText("Codice non valido").waitFor();
  // Il rifiuto del server qui e' il risultato giusto.
  problems.splice(expected, problems.length, ...problems.slice(expected).filter((p) => !p.includes("/onboarding/role -> 403")));
  await u.page.getByLabel("Codice del tuo istituto").fill(CODES[0].toLowerCase().replaceAll("-", " "));
  await u.page.getByRole("button", { name: "Entra come docente" }).click();
  await u.page.waitForURL(`${base}/cattedra`);
  // Con quel codice crea anche il suo istituto, senza riscriverlo.
  await u.page.goto(`${base}/cattedra/classi`);
  await u.page.getByLabel("Nome dell'istituto").fill(`Istituto nuovo ${run}`);
  await u.page.getByLabel("Città").fill("Prova");
  if (await u.page.getByLabel("Codice di Sillabo").count()) problem("chiede il codice prima che serva");
  await u.page.getByRole("button", { name: "Crea istituto" }).click();
  await u.page.getByText(`Istituto nuovo ${run}`).first().waitFor();
  await u.close();
});
await step("Un codice già usato non vale per un'altra persona, e si legge cosa fare", async () => {
  const u = await openAs({ ...student("codice-usato"), role: null }, true);
  await u.page.goto(`${base}/onboarding`);
  await u.page.getByRole("button", { name: /Sono un docente/ }).click();
  await u.page.getByLabel("Codice del tuo istituto").fill(CODES[0]);
  await refusing("/onboarding/role", async () => {
    await u.page.getByRole("button", { name: "Entra come docente" }).click();
    await u.page.getByText("Questo codice è già stato usato. Se il tuo istituto usa già Sillabo, chiedi un invito a un collega.").waitFor();
  });
  await u.page.screenshot({ path: path.join(OUT, "codice-usato-telefono.png"), fullPage: true });
  await u.close();
});
await step("Chi non ha un codice da spendere lo scrive quando crea l'istituto", async () => {
  const who: FakeUser = { ...student("senza-istituto"), role: "docente", name: "Docente Solo" };
  await db.execute(sql`INSERT INTO teachers (auth_user_id, name, email) VALUES (${who.id}, ${who.name}, ${who.email})`);
  const u = await openAs(who, true);
  await u.page.goto(`${base}/cattedra/classi`);
  const save = u.page.getByRole("button", { name: "Crea istituto" });
  const code = u.page.getByLabel("Codice di Sillabo");
  await save.click();
  await u.page.getByText("Il nome dell'istituto è obbligatorio").waitFor();
  await u.page.getByText("La città è obbligatoria").waitFor();
  await u.page.getByLabel("Nome dell'istituto").fill(`Istituto solo ${run}`);
  await u.page.getByLabel("Città").fill("Prova");
  if (await code.count()) problem("chiede il codice prima che serva");
  await refusing("/institutions", async () => {
    await save.click();
    await u.page.getByText("Per creare un istituto serve un codice di Sillabo.").waitFor();
    await u.page.screenshot({ path: path.join(OUT, "istituto-serve-codice-telefono.png"), fullPage: true });
    await code.fill(CODES[0]);
    await save.click();
    await u.page.getByText("Questo codice è già stato usato.").waitFor();
    await u.page.screenshot({ path: path.join(OUT, "istituto-codice-usato-telefono.png"), fullPage: true });
  });
  const over: number = await u.page.evaluate("document.documentElement.scrollWidth - window.innerWidth");
  if (over > 2) problem(`la pagina scorre di lato di ${over}px`);
  await code.fill(CODES[1]);
  await save.click();
  await u.page.getByText(`Istituto solo ${run}`).first().waitFor();
  await u.close();
});
await step("Il modulo di un nuovo materiale dice cosa manca, e poi salva", async () => {
  await td.page.goto(`${base}/cattedra/nuovo`);
  const save = td.page.getByRole("button", { name: "Salva e Procedi" });
  await save.click();
  for (const missing of ["Il titolo è obbligatorio", "La materia è obbligatoria", "La classe è obbligatoria"]) await td.page.getByText(missing).waitFor();
  await td.page.getByLabel("Titolo dell'argomento").fill("Il contratto");
  await td.page.getByLabel("Materia").fill("Diritto");
  await td.page.getByRole("combobox").filter({ hasText: "Seleziona la classe" }).click();
  await td.page.getByRole("option").first().click();
  await save.click();
  await td.page.getByText(/Carica un file .* o incolla il contenuto del materiale/).waitFor();
  await td.page.locator("textarea").first().fill("Il contratto e' un accordo fra due parti.");
  await save.click();
  await td.page.getByText("Materiale caricato con successo").first().waitFor();
}, td.page);
await step("Il docente toglie uno studente dal corso", async () => {
  const gone = student("tolto");
  const sid = await id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${dir.cls.id}, ${gone.id}, 'Ugo Tolto') RETURNING id`);
  await td.page.goto(`${base}/cattedra/registro/studente/${sid}`);
  await td.page.getByRole("button", { name: "Togli dal corso" }).click();
  await td.page.waitForTimeout(500);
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
  await u.page.waitForTimeout(500);
  await u.page.screenshot({ path: path.join(OUT, "cancella-account.png") });
  await u.page.getByRole("button", { name: "Cancella per sempre" }).click();
  await u.page.getByText("Account cancellato").waitFor();
  if ((await db.execute(sql`SELECT 1 FROM students WHERE auth_user_id = ${gone.id}`)).rows.length) problem("i dati ci sono ancora");
  await u.close();
});
await step("Uno studente tolto dal suo unico corso può ancora cancellare l'account", async () => {
  const gone = student("senza-corso");
  const sid = await id(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${dir.cls.id}, ${gone.id}, ${gone.name}) RETURNING id`);
  const u = await openAs(gone, true);
  const removed = await h.api(`/students/${sid}`, { method: "DELETE", token: dir.token });
  if (removed.status !== 204) problem(`togliere lo studente: ${removed.status}`);
  await u.page.goto(`${base}/studio/profilo`);
  await u.page.waitForURL(`${base}/entra-in-classe`);
  const remove = u.page.getByRole("button", { name: "Cancella il mio account" });
  await remove.waitFor();
  await u.page.screenshot({ path: path.join(OUT, "senza-corso-telefono.png"), fullPage: true });
  await u.page.getByRole("link", { name: "come li trattiamo" }).click();
  await u.page.getByRole("heading", { name: "Come trattiamo i tuoi dati" }).waitFor();
  await u.page.goBack();
  await remove.click();
  await u.page.getByLabel(/Scrivi la tua password/).fill("password-giusta");
  await u.page.waitForTimeout(500);
  await u.page.screenshot({ path: path.join(OUT, "senza-corso-conferma-telefono.png") });
  await u.page.getByRole("button", { name: "Cancella per sempre" }).click();
  await u.page.getByText("Account cancellato").waitFor();
  await u.page.screenshot({ path: path.join(OUT, "account-cancellato-telefono.png") });
  await u.close();
});
await step("Chi è sulla scelta del ruolo può uscire", async () => {
  const u = await openAs({ ...student("indeciso"), role: null }, true);
  await u.page.goto(base);
  await u.page.getByRole("heading", { name: "Come vuoi usare Sillabo?" }).waitFor();
  const out = u.page.getByRole("button", { name: "Esci" });
  await out.waitFor();
  await u.page.screenshot({ path: path.join(OUT, "scelta-ruolo-telefono.png"), fullPage: true });
  await u.page.getByRole("link", { name: "Informativa sui dati" }).click();
  await u.page.getByRole("heading", { name: "Come trattiamo i tuoi dati" }).waitFor();
  await u.page.goBack();
  await out.click();
  await u.page.getByRole("link", { name: "Crea un account" }).first().waitFor();
  await u.close();
});
/** Esegue con l'assistente gia' al tetto della giornata: il rifiuto del server qui e' il risultato giusto. */
const atLimit = async (fn: () => Promise<void>) => {
  const expected = problems.length;
  process.env.AI_LIMIT_STUDENT_DAILY_USD = process.env.AI_LIMIT_TEACHER_DAILY_USD = "0";
  try {
    await fn();
  } finally {
    delete process.env.AI_LIMIT_STUDENT_DAILY_USD;
    delete process.env.AI_LIMIT_TEACHER_DAILY_USD;
    problems.splice(expected, problems.length, ...problems.slice(expected).filter((p) => !p.endsWith("-> 429")));
  }
};
const LIMIT = "Per oggi hai raggiunto il limite di uso dell'assistente";
await step("A tetto raggiunto l'interrogazione dice perché", async () => {
  const who = student("tetto");
  await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${dir.cls.id}, ${who.id}, ${who.name})`);
  const u = await openAs(who, true);
  await u.page.goto(`${base}/studio/material/${dir.material}/orale`);
  await u.page.getByRole("button", { name: /Siediti alla cattedra/ }).click();
  await u.page.getByText("Che cosa accade alla domanda se il prezzo sale?").waitFor();
  await atLimit(async () => {
    await u.page.locator("textarea").fill("La domanda cala.");
    await u.page.locator("textarea").press("Enter");
    await u.page.getByText(LIMIT).first().waitFor();
    await u.page.waitForTimeout(500);
    await u.page.screenshot({ path: path.join(OUT, "tetto-interrogazione-telefono.png") });
    if ((await u.page.locator("textarea").inputValue()) !== "La domanda cala.") problem("la risposta scritta e' andata persa");
    if (await u.page.locator("p", { hasText: "La domanda cala." }).count()) problem("la risposta non inviata resta nella conversazione");
  });
  await u.page.locator("textarea").press("Enter");
  await u.page.getByText("Che cosa accade alla domanda se il prezzo sale?").nth(1).waitFor();
  const times = await u.page.locator("p", { hasText: "La domanda cala." }).count();
  if (times !== 1) problem(`reinviata, la risposta compare ${times} volte`);
  await db.execute(sql`DELETE FROM students WHERE auth_user_id = ${who.id}`);
  await u.close();
});
await step("A tetto raggiunto anche il docente legge perché", async () => {
  // "Genera domande" compare solo dove non ce ne sono ancora.
  const empty = await id(sql`INSERT INTO materials (teacher_id, title, subject, grade_level, content)
    VALUES (${dir.teacher}, 'Senza domande', 'Diritto', '2° anno', 'Il contratto.') RETURNING id`);
  await db.execute(sql`INSERT INTO material_classes (material_id, class_id) VALUES (${empty}, ${dir.cls.id})`);
  for (const name of ["Genera versione semplificata", "Genera Domande AI"]) {
    await td.page.goto(`${base}/cattedra/material/${empty}`);
    await atLimit(async () => {
      await td.page.getByRole("button", { name }).first().click();
      await td.page.getByText(LIMIT).first().waitFor();
    });
  }
}, td.page);
await step("Chi è già dentro non cambia password senza link", async () => {
  const other = student("altro");
  const u = await openAs(other, true);
  const refused = async (what: string) => {
    await u.page.getByText("Link non valido o scaduto").waitFor();
    if (await u.page.locator("input[type=password]").count()) problem(`${what}: mostra il modulo`);
  };
  await u.page.goto(`${base}/nuova-password`);
  await refused("senza link");
  await u.page.screenshot({ path: path.join(OUT, "link-non-valido-telefono.png") });
  await u.page.goto(base);
  await u.page.goto(`${base}/nuova-password${EXPIRED_HASH}`);
  await refused("link scaduto");
  // Il link buono regge a un ricaricamento, ma vale solo per la persona e la sessione del link.
  await u.page.goto(base);
  await u.page.goto(`${base}/nuova-password${recoveryHash(student("del-link"))}`);
  await u.page.getByText(student("del-link").email).waitFor();
  await u.page.reload();
  await u.page.getByLabel("Nuova password", { exact: true }).waitFor();
  await u.page.evaluate(`localStorage.setItem("sb-fake-auth-token", ${JSON.stringify(JSON.stringify({ access_token: h.tokenFor(other), refresh_token: "r", token_type: "bearer", expires_in: 360000, expires_at: Math.floor(Date.now() / 1000) + 360000, user: authUserOf(other) }))})`);
  await u.page.reload();
  await refused("un'altra persona dopo il link");
  // Un link scaduto aperto nella stessa finestra annulla anche quello buono di prima.
  await u.page.goto(base);
  await u.page.goto(`${base}/nuova-password${recoveryHash(student("del-link"))}`);
  await u.page.getByLabel("Nuova password", { exact: true }).waitFor();
  await u.page.goto(`${base}/nuova-password${EXPIRED_HASH}`);
  await refused("link scaduto dopo uno buono");
  await u.close();
});
await step("Chi ha dimenticato la password ne sceglie un'altra", async () => {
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
  await page.getByText("Link non valido o scaduto").waitFor();
  // Un link che arriva alla home finisce comunque sulla pagina giusta.
  await page.goto(`${base}/#access_token=x&type=recovery`);
  await page.waitForURL(/nuova-password/);
  await ctx.close();
  // Poi dal link.
  const smemorato = student("smemorato");
  const u = await openAs(smemorato, true);
  let refusal: { status: number; json: object } | null = null;
  let othersFail = true;
  await u.page.route("http://fake.local/**", (route: any) => {
    const r = route.request();
    if (refusal && r.method() === "PUT") return route.fulfill(refusal);
    if (othersFail && r.url().includes("scope=others")) return route.fulfill({ status: 500, json: {} });
    return route.fallback();
  });
  await u.page.goto(`${base}/${recoveryHash(smemorato)}`);
  const first = u.page.getByLabel("Nuova password", { exact: true });
  const again = u.page.getByLabel("Ripeti la password");
  const save = u.page.getByRole("button", { name: "Salva la password" });
  await first.fill("nuova-segreta");
  await again.fill("nuova-segretta");
  await save.click();
  await u.page.getByText("Le due password non coincidono").waitFor();
  await u.page.screenshot({ path: path.join(OUT, "nuova-password.png") });
  await again.fill("nuova-segreta");
  for (const [answer, message] of [
    [{ status: 422, json: { code: 422, error_code: "weak_password", msg: "Password is known to be weak", weak_password: { reasons: ["pwned"] } } }, /elenchi di password rubate/],
    [{ status: 503, json: {} }, /Qualcosa non ha funzionato/],
    [{ status: 418, json: { msg: "Some brand new error" } }, /Qualcosa non ha funzionato/],
  ] as const) {
    refusal = answer;
    await save.click();
    await u.page.getByText(message).waitFor();
  }
  refusal = null;
  await save.click();
  await u.page.getByText("gli altri dispositivi potrebbero essere ancora collegati").waitFor();
  await u.page.screenshot({ path: path.join(OUT, "altri-dispositivi-telefono.png") });
  othersFail = false;
  await u.page.getByRole("button", { name: "Riprova a scollegarli" }).click();
  await u.page.waitForURL(`${base}/entra-in-classe`);
  await u.page.goto(`${base}/nuova-password`);
  await u.page.getByText("Link non valido o scaduto").waitFor();
  await u.close();
});
await step("Senza rete l'accesso lo dice in italiano", async () => {
  const ctx = await browser.newContext({ locale: "it-IT" });
  await ctx.route("http://fake.local/**", (route: any) => route.abort("internetdisconnected"));
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${base}/sign-in`);
  await page.getByLabel("Email").fill("anna@prova.it");
  await page.getByLabel("Password").fill("segreta");
  await page.getByRole("button", { name: "Accedi" }).click();
  await page.getByText("Controlla la connessione").waitFor();
  await ctx.close();
});
await step("Uno studente non può accettare un invito da docente", async () => {
  const who = student("invitato");
  const token = `invito-${run}`;
  await db.execute(sql`INSERT INTO invites (institution_id, email, role, token) VALUES (${eco.inst}, ${who.email}, 'docente', ${token})`);
  const u = await openAs(who, true);
  await u.page.goto(`${base}/invito/${token}`);
  await u.page.getByText("Sei entrato come studente").waitFor();
  await u.page.screenshot({ path: path.join(OUT, "invito-studente-telefono.png") });
  if (await u.page.getByRole("button", { name: /Accetta/ }).count()) problem("offre di accettare");
  await u.close();
});
await step("L'informativa si legge senza accedere", async () => {
  const ctx = await browser.newContext({ locale: "it-IT", viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const outside: string[] = [];
  page.on("request", (r: any) => { if (!r.url().startsWith(base) && !r.url().startsWith("data:")) outside.push(r.url()); });
  // Dal piè di pagina, dopo aver scorso: si parte comunque dall'alto.
  await page.goto(base);
  await page.getByRole("link", { name: "Informativa sui dati" }).click();
  await page.getByRole("heading", { name: "Come trattiamo i tuoi dati" }).waitFor();
  await page.waitForTimeout(200);
  const top: number = await page.evaluate("window.scrollY");
  if (top > 0) problem(`l'informativa si apre a ${top}px dall'alto`);
  await page.screenshot({ path: path.join(OUT, "privacy.png") });
  if (outside.length) problem(`richieste a terzi: ${outside.join(", ")}`);
  await ctx.close();
});
// Allenamento e attivita' guidata, in una classe di scuola con tre studenti.
const geo = await course("scuola", "Geometria");
teachers.push(geo.teacher);
insts.push(geo.inst);
const [lia, ugo, zoe] = ["lia", "ugo", "zoe"].map((tag): FakeUser => ({ ...student(tag), name: `${tag} Prova` }));
for (const s of [lia, ugo, zoe]) await db.execute(sql`INSERT INTO students (class_id, auth_user_id, name) VALUES (${geo.cls.id}, ${s.id}, ${s.name})`);
const tg = await openAs(geo.user);
/** Cambia persona sullo stesso dispositivo, senza passare dall'uscita. */
const becomes = async (page: any, user: FakeUser) => {
  const session = { access_token: h.tokenFor(user), refresh_token: "r", token_type: "bearer", expires_in: 360000, expires_at: Math.floor(Date.now() / 1000) + 360000, user: authUserOf(user) };
  await page.evaluate(`localStorage.setItem("sb-fake-auth-token", ${JSON.stringify(JSON.stringify(session))})`);
};
const chosen = (page: any): Promise<number> => page.locator("[role=radio][aria-checked=true]").count();
const DRAFTS = `Object.keys(localStorage).filter((k) => k.startsWith("sillabo_prova")).length`;
const newTest = async () => {
  const test = await id(sql`INSERT INTO invalsi_tests (class_id, teacher_id, subject, grade_level, title, minutes, status, published_at)
    VALUES (${geo.cls.id}, ${geo.teacher}, 'Matematica', '2° anno', 'Seconda prova', 10, 'pubblicata', now()) RETURNING id`);
  await addItems(test);
  return test;
};
await step("Il docente pubblica un allenamento, lo studente esce, rientra, ritrova le risposte e consegna, senza che nasca un voto", async () => {
  await tg.page.goto(`${base}/cattedra/invalsi`);
  await tg.page.getByRole("button", { name: "Proponi la prova" }).click();
  await tg.page.getByRole("button", { name: "Pubblica" }).click();
  await tg.page.getByText(/su 3 l'hanno svolta/).waitFor();
  const test = await id(sql`SELECT id FROM invalsi_tests WHERE class_id = ${geo.cls.id}`);
  const u = await openAs(lia, true);
  const link = u.page.locator(`a[href="/studio/prova/${test}"]`).first();
  await u.page.goto(`${base}/studio`);
  // Il titolo si legge per intero, anche sul telefono.
  const title = link.getByText(TEST_TITLE);
  await title.waitFor();
  if (await title.evaluate((e: any) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1)) problem("il titolo in Cosa devo fare e' tagliato");
  await u.page.screenshot({ path: path.join(OUT, "cosa-devo-fare-telefono.png") });
  await link.click();
  await u.page.getByText(/le risposte restano su questo dispositivo/).waitFor();
  await u.page.screenshot({ path: path.join(OUT, "prova-inizio-telefono.png"), fullPage: true });
  await u.page.getByRole("button", { name: "Comincia" }).click();
  await u.page.getByRole("radio").nth(0).click();
  await u.page.getByRole("radio").nth(5).click();
  await u.page.getByText(/^0:0[2-9] \/ /).waitFor();
  const found = async (what: string) => {
    await u.page.getByText("2 di 5 risposte").waitFor();
    if ((await chosen(u.page)) !== 2) problem(`${what}: risposte segnate ${await chosen(u.page)}, attese 2`);
    if (await u.page.getByText(/^0:0[01] \/ /).count()) problem(`${what}: il tempo riparte da zero`);
  };
  await u.page.getByRole("link", { name: "Torna alla home" }).click();
  await link.click();
  await found("rientrando");
  await u.page.waitForTimeout(300);
  await u.page.screenshot({ path: path.join(OUT, "prova-rientro-telefono.png") });
  await u.page.reload();
  await found("ricaricando");
  // Un'altra persona sullo stesso dispositivo comincia da zero, e la prima ritrova il suo.
  await becomes(u.page, ugo);
  await u.page.reload();
  await u.page.getByRole("button", { name: "Comincia" }).click();
  await u.page.getByText("0 di 5 risposte").waitFor();
  if (await chosen(u.page)) problem("un altro account vede le risposte");
  await becomes(u.page, lia);
  await u.page.reload();
  await found("dopo un altro account");
  // Dati salvati rovinati: si tiene cio' che corrisponde ai quesiti.
  await u.page.goto(`${base}/privacy`);
  await u.page.evaluate(`for (const k of Object.keys(localStorage).filter((k) => k.startsWith("sillabo_prova:${lia.id}"))) {
    const d = JSON.parse(localStorage.getItem(k)); const [one] = Object.keys(d.answers);
    localStorage.setItem(k, JSON.stringify({ seconds: "ieri", answers: { ...d.answers, [one]: 9, 999999999: 1 } }));
  }`);
  await u.page.goto(`${base}/studio/prova/${test}`);
  await u.page.getByText("1 di 5 risposte").waitFor();
  await u.page.evaluate(`for (const k of Object.keys(localStorage).filter((k) => k.startsWith("sillabo_prova"))) localStorage.setItem(k, "{rotto")`);
  await u.page.goto(`${base}/privacy`);
  await u.page.evaluate(`for (const k of Object.keys(localStorage).filter((k) => k.startsWith("sillabo_prova"))) localStorage.setItem(k, "{rotto")`);
  await u.page.goto(`${base}/studio/prova/${test}`);
  await u.page.getByRole("button", { name: "Comincia" }).click();
  await u.page.getByRole("radio").nth(0).click();
  await u.page.getByRole("button", { name: "Consegna" }).click();
  await u.page.getByText("risposte corrette. È un allenamento").waitFor();
  const mine: number = await u.page.evaluate(`Object.keys(localStorage).filter((k) => k.startsWith("sillabo_prova:${lia.id}")).length`);
  if (mine) problem("dopo la consegna le risposte restano sul dispositivo");
  const reg = (await (await h.api(`/classes/${geo.cls.id}/registro`, { token: geo.token })).json()) as { students: Array<{ gradesCount: number }> };
  if (reg.students.length !== 3 || reg.students.some((s) => s.gradesCount !== 0)) problem(`nel registro e' nato un voto: ${JSON.stringify(reg.students)}`);
  await tg.page.reload();
  await tg.page.getByText(/1 su 3 l'ha svolta/).waitFor();
  await u.close();
});
await step("Uscendo dall'account le risposte non consegnate spariscono dal dispositivo", async () => {
  const test = await newTest();
  const u = await openAs(ugo, true);
  await u.page.goto(`${base}/studio/prova/${test}`);
  await u.page.getByRole("button", { name: "Comincia" }).click();
  await u.page.getByRole("radio").first().click();
  await u.page.getByText("1 di 5 risposte").waitFor();
  if (!(await u.page.evaluate(DRAFTS))) problem("le risposte non sono salvate");
  await u.page.getByTitle("Esci").click();
  await u.page.getByRole("link", { name: "Crea un account" }).first().waitFor();
  if (await u.page.evaluate(DRAFTS)) problem("dopo l'uscita le risposte restano sul dispositivo");
  await u.close();
});
await step("Senza memoria sul dispositivo la prova si svolge lo stesso, e lo dice", async () => {
  const test = await newTest();
  const u = await openAs(ugo, true);
  await u.page.addInitScript(`{ const set = Storage.prototype.setItem; Storage.prototype.setItem = function (k, v) { if (k.startsWith("sillabo_prova")) throw new Error("piena"); return set.call(this, k, v); }; }`);
  await u.page.goto(`${base}/studio/prova/${test}`);
  await u.page.getByText(/se esci prima di consegnare le risposte si perdono/).waitFor();
  await u.page.getByRole("button", { name: "Comincia" }).click();
  await u.page.getByRole("radio").first().click();
  await u.page.getByRole("button", { name: "Consegna" }).click();
  await u.page.getByText("risposte corrette. È un allenamento").waitFor();
  await u.close();
});
await step("Se il docente ritira la prova mentre la si svolge, alla consegna si legge", async () => {
  const test = await newTest();
  const u = await openAs(zoe, true);
  await u.page.goto(`${base}/studio/prova/${test}`);
  await u.page.getByRole("button", { name: "Comincia" }).click();
  await u.page.getByRole("radio").first().click();
  await h.api(`/invalsi-tests/${test}`, { method: "DELETE", token: geo.token });
  await refusing(`/invalsi-tests/${test}/submit`, async () => {
    await u.page.getByRole("button", { name: "Consegna" }).click();
    await u.page.getByText("Il docente ha ritirato questa prova").waitFor();
  }, 404);
  await u.page.screenshot({ path: path.join(OUT, "prova-ritirata-telefono.png") });
  if (await u.page.evaluate(DRAFTS)) problem("le risposte di una prova ritirata restano sul dispositivo");
  await u.page.getByRole("link", { name: "Torna alla home" }).click();
  await u.page.getByText("Cosa devo fare").waitFor();
  if (await u.page.locator(`a[href="/studio/prova/${test}"]`).count()) problem("la prova ritirata e' ancora tra le cose da fare");
  await u.close();
});
await step("Il docente assegna un'attività guidata, lo studente la completa; se l'assistente si ferma il testo resta nella casella", async () => {
  await tg.page.goto(`${base}/cattedra/attivita`);
  await tg.page.getByRole("button", { name: "Nuova attività guidata" }).click();
  await tg.page.getByLabel("Titolo").fill("Il verso nelle disequazioni");
  await tg.page.getByLabel("Consegna").fill("Ripassa quando si inverte il verso, poi risolvi due disequazioni.");
  await tg.page.getByRole("checkbox").first().click();
  await tg.page.getByRole("button", { name: "Assegna alla classe" }).click();
  await tg.page.getByText("Attività assegnata").first().waitFor();
  const activity = await id(sql`SELECT id FROM guided_activities WHERE class_id = ${geo.cls.id}`);
  const u = await openAs(lia, true);
  await u.page.goto(`${base}/studio/corso`);
  await u.page.locator(`a[href="/studio/attivita/${activity}"]`).first().click();
  const start = u.page.getByRole("button", { name: "Cominciamo" });
  const box = u.page.getByPlaceholder("Scrivi qui…");
  const finish = u.page.getByRole("button", { name: "Ho finito" });
  const inChat = (text: string): Promise<number> => u.page.locator("div.justify-end", { hasText: text }).count();
  await start.waitFor();
  await u.page.getByText(/la conversazione non si conserva/).waitFor();
  await u.page.screenshot({ path: path.join(OUT, "attivita-inizio-telefono.png"), fullPage: true });
  await atLimit(async () => {
    await start.click();
    await u.page.getByText(LIMIT).first().waitFor();
    await start.waitFor();
    if (await inChat("Sono pronto")) problem("l'avvio rifiutato resta nella chat");
    await box.fill("Il verso si inverte.");
    await u.page.getByTitle("Invia").click();
    await u.page.waitForTimeout(700);
    if ((await box.inputValue()) !== "Il verso si inverte.") problem("il testo non torna nella casella");
    if (await inChat("Il verso si inverte.")) problem("il testo rifiutato resta nella chat come inviato");
    if (await finish.count()) problem("si puo' finire senza una risposta");
    await u.page.screenshot({ path: path.join(OUT, "attivita-ferma-telefono.png") });
  });
  await u.page.getByTitle("Invia").click();
  await u.page.getByText(GUIDE_ASKS).waitFor();
  if ((await inChat("Il verso si inverte.")) !== 1) problem("il testo reinviato non compare una volta sola");
  if (await finish.count()) problem("si puo' finire dopo una sola risposta");
  await box.fill("Quando divido per un numero negativo.");
  await u.page.getByTitle("Invia").click();
  await finish.click();
  await u.page.getByText("Attività completata").waitFor();
  await tg.page.reload();
  await tg.page.getByText(/1 su 3 l'ha completata/).waitFor();
  await u.close();
});
await tg.close();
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
  const test = await id(sql`INSERT INTO invalsi_tests (class_id, teacher_id, subject, grade_level, title, status, published_at)
    VALUES (${c.cls.id}, ${c.teacher}, 'Matematica', '2° anno', 'Allenamento di prova', 'pubblicata', now()) RETURNING id`);
  await addItems(test);
  const activity = await id(sql`INSERT INTO guided_activities (class_id, teacher_id, subject, title, brief)
    VALUES (${c.cls.id}, ${c.teacher}, ${c.name}, 'Attività di prova', 'Rileggi la dispensa e spiegala.') RETURNING id`);
  await db.execute(sql`INSERT INTO guided_activity_materials (activity_id, material_id) VALUES (${activity}, ${c.material})`);
  const params: Record<string, number> = {
    "/studio/prova/": test,
    "/studio/attivita/": activity,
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
const signedUp = sql`(SELECT id FROM teachers WHERE auth_user_id IN (${student("nuovo-docente").id}, ${student("senza-istituto").id}))`;
await db.execute(sql`DELETE FROM activation_code_uses WHERE used_by_teacher_id IN ${signedUp}`);
await db.execute(sql`DELETE FROM institutions WHERE id IN (SELECT institution_id FROM institution_members WHERE teacher_id IN ${signedUp})`);
await db.execute(sql`DELETE FROM teachers WHERE id IN ${signedUp}`);
await db.execute(sql`DELETE FROM materials WHERE teacher_id IN (${list(teachers)})`);
await db.execute(sql`DELETE FROM institutions WHERE id IN (${list(insts)})`);
await db.execute(sql`DELETE FROM teachers WHERE id IN (${list(teachers)})`);
await h.stop();
process.exit(unique.length ? 1 : 0);

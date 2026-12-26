import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Banco di prova per i test d'integrazione.
 *
 * Supabase Auth viene sostituito da un piccolo server HTTP che risponde a
 * GET /auth/v1/user con l'utente associato al bearer token: cosi' l'API vera
 * gira senza chiavi e senza rete, e ogni test decide "chi" sta chiamando.
 * Il database e' quello indicato da TEST_DATABASE_URL.
 */

export interface FakeUser {
  id: string;
  email: string;
  /** Null = account appena creato, che non ha ancora scelto. */
  role: "docente" | "studente" | null;
  name: string;
  /** Se manca, vale "password-giusta". */
  password?: string;
  /** Lo studente ha dichiarato una certificazione nel proprio profilo. */
  besDsa?: boolean;
}

export interface Harness {
  baseUrl: string;
  /** Registra un utente finto e restituisce il token da usare come Bearer. */
  tokenFor(user: FakeUser): string;
  api(path: string, init?: RequestInit & { token?: string; json?: unknown }): Promise<Response>;
  /**
   * Decide cosa "risponde il modello" alla prossima chiamata Anthropic: il
   * testo viene restituito come unico blocco. Senza una risposta impostata la
   * chiamata fallisce con 500, come farebbe un servizio non raggiungibile.
   */
  anthropicReplies(fn: (request: { system?: string; messages: unknown[] }) => string | unknown[]): void;
  /** Le richieste ricevute dal finto Anthropic, per controllare cosa e' stato inviato. */
  anthropicRequests: Array<{ system?: string; messages: unknown[] }>;
  /** I file che il deposito finto fa scaricare (chiave: percorso senza "/objects/"). */
  storedFiles: Set<string>;
  /** I file che l'API ha chiesto al deposito di cancellare. */
  removedFiles: string[];
  /** Simula un deposito dei file che rifiuta la cancellazione. */
  storageFails(fails: boolean): void;
  /** Simula un servizio di accesso che non salva le modifiche al profilo. */
  profileFails(fails: boolean): void;
  /** I token che il finto Anthropic dichiara di aver consumato. */
  anthropicUsage(usage: { input_tokens: number; output_tokens: number }): void;
  stop(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL non impostata");

  const users = new Map<string, FakeUser>();
  const storedFiles = new Set<string>();
  const removedFiles: string[] = [];
  let storageFailing = false;
  let profileFailing = false;
  let usage = { input_tokens: 1, output_tokens: 1 };

  const gotrue = http.createServer(async (req, res) => {
    if (["GET", "PUT"].includes(req.method!) && req.url?.startsWith("/auth/v1/user")) {
      const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
      const user = users.get(token);
      if (!user) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "invalid token", code: 401 }));
        return;
      }
      if (req.method === "PUT") {
        if (profileFailing) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "servizio guasto" }));
          return;
        }
        // Aggiornamento del profilo: come Supabase, unisce i metadati.
        let body = "";
        for await (const chunk of req) body += chunk;
        const { data } = JSON.parse(body) as { data: { full_name?: string; bes_dsa?: boolean; role?: FakeUser["role"] } };
        if (data.full_name !== undefined) user.name = data.full_name;
        if (data.bes_dsa !== undefined) user.besDsa = data.bes_dsa;
        if (data.role !== undefined) user.role = data.role;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: user.id,
          aud: "authenticated",
          email: user.email,
          app_metadata: {},
          user_metadata: { role: user.role, full_name: user.name, bes_dsa: user.besDsa === true },
          created_at: new Date().toISOString(),
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/auth/v1/token")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { email, password } = JSON.parse(body) as { email: string; password: string };
      const ok = [...users.values()].some((u) => u.email === email && (u.password ?? "password-giusta") === password);
      res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { access_token: "x" } : { error_code: "invalid_credentials" }));
      return;
    }
    const download = req.method === "GET" && /^\/storage\/v1\/object\/(?:authenticated\/)?materials\/([^?]+)/.exec(req.url ?? "");
    if (download && storedFiles.has(decodeURIComponent(download[1]))) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("contenuto di prova");
      return;
    }
    if (req.method === "DELETE" && req.url?.startsWith("/storage/v1/object/materials")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { prefixes } = JSON.parse(body) as { prefixes: string[] };
      if (!storageFailing) removedFiles.push(...prefixes);
      res.writeHead(storageFailing ? 500 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(storageFailing ? { message: "deposito guasto" } : prefixes.map((name) => ({ name }))));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => gotrue.listen(0, "127.0.0.1", resolve));
  const gotruePort = (gotrue.address() as AddressInfo).port;

  // Anthropic finto: l'SDK rispetta ANTHROPIC_BASE_URL, quindi l'API vera
  // parla con questo server senza saperlo.
  let reply: ((request: { system?: string; messages: unknown[] }) => string | unknown[]) | null = null;
  const anthropicRequests: Array<{ system?: string; messages: unknown[] }> = [];
  const anthropic = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(404);
        res.end();
        return;
      }
      const parsed = JSON.parse(body || "{}") as { system?: string; messages: unknown[] };
      anthropicRequests.push(parsed);
      if (!reply) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "nessuna risposta impostata nel test" } }));
        return;
      }
      const out = reply(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_test",
          type: "message",
          role: "assistant",
          model: "test",
          // Una stringa e' una risposta di testo; un array sono blocchi (es. tool_use).
          content: typeof out === "string" ? [{ type: "text", text: out }] : out,
          stop_reason: typeof out !== "string" && out.some((b) => (b as { type?: string }).type === "tool_use") ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => anthropic.listen(0, "127.0.0.1", resolve));
  const anthropicPort = (anthropic.address() as AddressInfo).port;

  process.env.SUPABASE_URL = `http://127.0.0.1:${gotruePort}`;
  process.env.SUPABASE_ANON_KEY = "test-anon-key";
  process.env.DATABASE_URL = databaseUrl;
  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${anthropicPort}`;

  // Import dinamico: le variabili d'ambiente devono esistere PRIMA che i moduli
  // dell'API le leggano al caricamento.
  const { default: app } = await import("../../src/app");
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    tokenFor(user) {
      const token = `tok-${user.id}`;
      users.set(token, user);
      return token;
    },
    async api(path, init = {}) {
      const { token, json, headers, ...rest } = init;
      return fetch(`${baseUrl}/api${path}`, {
        ...rest,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(json !== undefined ? { "content-type": "application/json" } : {}),
          ...(headers as Record<string, string> | undefined),
        },
        body: json !== undefined ? JSON.stringify(json) : rest.body,
      });
    },
    anthropicReplies(fn) {
      reply = fn;
    },
    anthropicRequests,
    storedFiles,
    removedFiles,
    storageFails(fails) {
      storageFailing = fails;
    },
    profileFails(fails) {
      profileFailing = fails;
    },
    anthropicUsage(next) {
      usage = next;
    },
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => gotrue.close(() => resolve()));
      await new Promise<void>((resolve) => anthropic.close(() => resolve()));
      const { pool } = await import("@sillabo/db");
      await pool.end();
    },
  };
}

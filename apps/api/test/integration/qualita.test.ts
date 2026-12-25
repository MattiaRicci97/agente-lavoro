import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import esempio from "../../qualita/esempio.json";

const url = process.env.TEST_DATABASE_URL;
const API = path.resolve(__dirname, "../..");
const TSX = path.join(API, "node_modules/.bin/tsx");

describe.skipIf(!url)("il metro delle correzioni", () => {
  let server: http.Server;
  let dir: string;
  let raccolta: string;
  const ricevute: string[] = [];

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "qualita-"));
    raccolta = path.join(dir, "raccolta.json");
    fs.writeFileSync(raccolta, JSON.stringify({ ...esempio, finta: false }));
    server = http.createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      ricevute.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "m", type: "message", role: "assistant", model: "t", stop_reason: "end_turn", stop_sequence: null,
          content: [{ type: "text", text: '{"grade": 7, "feedback": "ok", "diagnosis": []}' }],
          usage: { input_tokens: 1000, output_tokens: 1000 },
        }),
      );
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  });
  afterAll(() => {
    server?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const esegui = (...args: string[]) =>
    new Promise<{ code: number; out: string }>((ok) => {
      const env = {
        ...process.env, DATABASE_URL: url, ANTHROPIC_API_KEY: "test", ANTHROPIC_MODEL: "claude-sonnet-4-6",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      };
      execFile(TSX, [path.join(API, "qualita/esegui.ts"), ...args], { env }, (err, stdout, stderr) =>
        ok({ code: err ? 1 : 0, out: stdout + stderr }),
      );
    });

  it("senza --avvia, o senza tetto, non chiama l'assistente", async () => {
    const prova = await esegui(raccolta, "--uscita", dir);
    expect(prova.out).toContain("non ho speso nulla");
    expect((await esegui(raccolta, "--avvia", "--uscita", dir)).out).toContain("serve un tetto");
    expect(ricevute).toHaveLength(0);
  });

  it("rifiuta raccolte vere e risultati dentro il repository", async () => {
    const dentro = path.join(API, "raccolta-di-prova.json");
    fs.writeFileSync(dentro, fs.readFileSync(raccolta));
    try {
      expect(await esegui(dentro, "--uscita", dir)).toMatchObject({ code: 1, out: expect.stringContaining("che e' pubblico") });
    } finally {
      fs.rmSync(dentro);
    }
    expect((await esegui(raccolta, "--uscita", path.join(API, "risultati"))).out).toContain("che e' pubblico");
  });

  it("si ferma prima del tetto, salva cio' che ha fatto e non manda voti dei docenti", async () => {
    // Ogni correzione costa 0,018 $; la peggiore possibile circa 0,05 $.
    const { code, out } = await esegui(raccolta, "--avvia", "--tetto", "0.10", "--uscita", dir);
    expect(code).toBe(0);
    expect(out).toContain("Giro incompleto");
    const file = fs.readdirSync(dir).find((f) => f.endsWith("sonnet-4-6.json"))!;
    const giro = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    expect(giro.correzioni).toBeGreaterThan(1);
    expect(giro.correzioni).toBe(ricevute.length);
    expect(giro.spesaDollari).toBeLessThanOrEqual(0.1);
    expect(giro.spesaDollari).toBeCloseTo(0.018 * ricevute.length, 5);
    expect(ricevute.join()).not.toMatch(/FINTO|scritto_dal_docente|\\"voti\\"/);
  });
});

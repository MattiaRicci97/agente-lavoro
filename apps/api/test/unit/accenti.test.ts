import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Nei testi che legge chi usa Sillabo l'accento e' un accento, non un
 * apostrofo. Commenti, registri del server, SQL e istruzioni al modello
 * restano liberi: qui si guardano solo i testi dentro il codice.
 */
const ROOT = path.resolve(import.meta.dirname, "../../../..");

/** Qui dentro ci sono solo istruzioni al modello: si controllano soltanto gli errori che ne escono. */
const PROMPTS = ["lib/ai.ts", "lib/audience.ts", "lib/recoveryPrompt.ts", "lib/materialTools.ts", "routes/assistant.ts"].map((f) => `apps/api/src/${f}`);

/** Troncamenti e imperativi che l'apostrofo ce l'hanno davvero. */
const REAL = new Set(["po", "mo", "di", "da", "fa", "va", "sta", "to", "be", "ca"]);

/** Le parole che finiscono con vocale e apostrofo; un apostrofo prima della parola e' una virgoletta, se non segue una lettera (dell'attivita'). */
export function fakeAccents(text: string): string[] {
  return [...text.matchAll(/(?<![\wÀ-ÿ-]|(?<![\wÀ-ÿ])['’])([A-Za-zÀ-ÿ]*[aeiou])['’](?![\wÀ-ÿ])/gi)].filter((m) => !REAL.has(m[1].toLowerCase())).map((m) => m[0]);
}

const isError = (n: ts.Node) =>
  (ts.isNewExpression(n) && /Error$|Refused$/.test(n.expression.getText())) || (ts.isPropertyAssignment(n) && n.name.getText() === "error");
const isLog = (n: ts.Node) => ts.isCallExpression(n) && /(^|\.)(log|logger|console)\.\w+$/.test(n.expression.getText());
const isSql = (n: ts.Node) => ts.isTaggedTemplateExpression(n) && /^sql\b/.test(n.tag.getText());

export function scan(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (n: ts.Node, shown: boolean) => {
    if (isLog(n)) return;
    if (isSql(n)) {
      // I valori dentro ${...} possono essere testi; il resto e' SQL.
      const { template } = n as ts.TaggedTemplateExpression;
      if (ts.isTemplateExpression(template)) template.templateSpans.forEach((s) => visit(s.expression, shown));
      return;
    }
    const inside = shown || isError(n);
    if (inside && (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n))) {
      for (const word of fakeAccents(n.text.replace(/&apos;|&#39;|&rsquo;/g, "'"))) {
        found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${word}`);
      }
    }
    ts.forEachChild(n, (c) => visit(c, inside));
  };
  visit(sf, !PROMPTS.includes(file));
  return found;
}

describe("accenti nei testi mostrati", () => {
  it("riconosce gli accenti finti e lascia stare gli apostrofi veri", () => {
    expect(fakeAccents("L'attivita' e' gia' finita, perche'?")).toEqual(["attivita'", "e'", "gia'", "perche'"]);
    expect(fakeAccents("Chiudi l'attivita'. E' tardi")).toEqual(["attivita'", "E'"]);
    expect(fakeAccents("Un po' d'acqua: c'è, dell'università, di' pure 'classe' o l'hanno")).toEqual([]);
  });

  it("guarda i testi, non i commenti, i registri o le istruzioni al modello", () => {
    const code = `// non e' un testo\nreq.log.error({ err }, "non e' un testo");\nconst p = "Il modello e' questo";\nres.json({ error: "Non e' riuscito" });`;
    expect(scan("apps/api/src/routes/x.ts", code)).toEqual(["apps/api/src/routes/x.ts:3 e'", "apps/api/src/routes/x.ts:4 e'"]);
    expect(scan("apps/api/src/lib/ai.ts", code)).toEqual(["apps/api/src/lib/ai.ts:4 e'"]);
    expect(scan("a.tsx", "const x = <p>Ti fara' bene</p>;")).toEqual(["a.tsx:1 fara'"]);
  });

  it("nessun accento scritto con l'apostrofo", () => {
    const files = ["apps/web/src", "apps/api/src"].flatMap((dir) =>
      (fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f)).map((f) => `${dir}/${f}`),
    );
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((f) => scan(f, fs.readFileSync(path.join(ROOT, f), "utf8")))).toEqual([]);
  });
});

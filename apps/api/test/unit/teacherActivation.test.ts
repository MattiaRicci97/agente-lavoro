import { describe, it, expect } from "vitest";
import { isActivationCode } from "../../src/lib/teacherActivation";

describe("Codice per registrarsi come docente", () => {
  it("accetta un codice configurato, senza badare a maiuscole, spazi e trattini", () => {
    expect(isActivationCode("abcd efgh jkmn", "ALTRO-CODICE-1, ABCD-EFGH-JKMN")).toBe(true);
  });
  it("rifiuta un codice sbagliato, vuoto o mancante", () => {
    for (const c of ["ABCD-EFGH-XXXX", "", undefined, 12]) expect(isActivationCode(c, "ABCD-EFGH-JKMN")).toBe(false);
  });
  it("senza codici configurati, o con codici troppo corti, non entra nessuno", () => {
    expect(isActivationCode("", "")).toBe(false);
    expect(isActivationCode("1234", "1234")).toBe(false);
  });
});

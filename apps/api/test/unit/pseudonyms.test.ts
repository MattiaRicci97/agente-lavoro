import { describe, it, expect } from "vitest";
import { pseudonyms } from "../../src/lib/pseudonyms";

describe("pseudonimi", () => {
  const p = pseudonyms([
    { id: 10, name: "Rosa Bianchi" },
    { id: 11, name: "Marco Verdi" },
    { id: 12, name: "Marco Bruni" },
  ]);

  it("nasconde nomi completi, invertiti e singoli", () => {
    expect(p.hide("Come va rosa bianchi? E Verdi Marco? E Bruni?")).toBe("Come va Studente 1? E Studente 2? E Studente 3?");
  });
  it("un nome condiviso resta ambiguo, una parola comune resta com'e'", () => {
    expect(p.hide("Marco legge Il nome della rosa")).toBe("Studente 2 o Studente 3 legge Il nome della rosa");
  });
  it("rimette i nomi e lascia i codici sconosciuti", () => {
    expect(p.reveal("Studente 1 e Studente 12")).toBe("Rosa Bianchi e Studente 12");
  });
});

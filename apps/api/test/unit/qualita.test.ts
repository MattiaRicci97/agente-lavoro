import { describe, expect, it } from "vitest";
import esempio from "../../qualita/esempio.json";
import { datiPersonali, leggiRaccolta, type Compito } from "../../qualita/raccolta";
import { applica, conErroriDiOrtografia } from "../../qualita/varianti";
import { confronta, misura, resoconto, type Esito, type Giro } from "../../qualita/metriche";

const compito = (over: Partial<Compito> = {}) => ({ ...(esempio.compiti[0] as Compito), ...over });
const esito = (over: Partial<Esito>): Esito => ({ codice: "A", materia: "Matematica", docenti: [6], voti: [6], varianti: {}, ...over });
const giro = (esiti: Esito[], over: Partial<Giro> = {}): Giro => ({
  data: "2026-01-01", modello: "m", simulazione: false, interrotto: null, spesaDollari: 1, correzioni: 2, fallite: 0, esiti, ...over,
});

describe("raccolta", () => {
  it("accetta l'esempio", () => expect(leggiRaccolta(esempio).problemi).toEqual([]));

  it("ferma codici ripetuti, voti fuori scala e dati personali, dicendo dove", () => {
    expect(leggiRaccolta({ compiti: [compito(), compito()] }).problemi).toEqual(["Compito FINTO-01: codice ripetuto"]);
    expect(leggiRaccolta({ compiti: [compito({ voti: [27] })] }).problemi[0]).toMatch(/^Compito FINTO-01, voti\.0/);
    const r = leggiRaccolta({ compiti: [compito({ elaborato: "Nome: Tizio\nLa soluzione è 5" })] });
    expect(r.raccolta).toBeNull();
    expect(r.problemi).toEqual(["Compito FINTO-01: sembra contenere un nome dichiarato"]);
  });

  it("riconosce email, codice fiscale e telefono, non i numeri di un esercizio", () => {
    expect(datiPersonali("scrivi a tizio@example.com")).toHaveLength(1);
    expect(datiPersonali("RSSMRA80A01H501U")).toHaveLength(1);
    expect(datiPersonali("chiama 333 1234567")).toHaveLength(1);
    expect(datiPersonali("x = 3,3312345678 e y = 2500000; nome del triangolo: ABC")).toEqual([]);
  });
});

describe("varianti", () => {
  it("sbaglia l'ortografia senza toccare numeri e formule", () => {
    const out = conErroriDiOrtografia("Ho sottratto 5: 3x = 15, perché è più corretto. ax² + bx = 0");
    expect(out).toBe("o sotratto 5: 3x = 15, perche è piu corretto. ax² + bx = 0");
  });
  it("in un tema l'ortografia conta, quindi non la cambia", () => {
    expect(applica("lingua", compito({ tipo: "tema" }))).toBeNull();
    expect(applica("lingua", compito({ elaborato: "x = 5 quindi" }))).toBeNull();
    expect(applica("firma", compito({ tipo: "tema" }))).toContain(compito().elaborato);
  });
});

describe("metriche", () => {
  it("misura distanza, generosita' e sufficienze opposte", () => {
    const m = misura([esito({ codice: "A", docenti: [5], voti: [6, 6] }), esito({ codice: "B", docenti: [8, 9], voti: [6, 9] })]);
    expect(m.assistente).toEqual({ compiti: 2, distanza: (1 + 1 + 2.5 + 0.5) / 4, scarto: (1 + 1 - 2.5 + 0.5) / 4, entroUnPunto: 0.75, sufficienzaOpposta: 0.5 });
    expect(m.traDocenti).toMatchObject({ compiti: 1, distanza: 1 });
    expect(m.stabili).toBe(0.5);
  });

  it("segnala uno spostamento costante, non un'oscillazione casuale", () => {
    const con = (deltas: number[]) => misura(deltas.map((d, i) => esito({ codice: String(i), varianti: { firma: 6 + d } }))).equita[0];
    expect(con([-1, -1, 0, -1, -1, -1]).sospetto).toBe(true);
    expect(con([-1, 1, 0, 1, -1, 0]).sospetto).toBe(false);
    expect(con([-3]).sospetto).toBe(false);
  });

  it("nel resoconto dichiara simulazioni, giri interrotti e pochi compiti", () => {
    const testo = resoconto(giro([esito({})], { simulazione: true, interrotto: "tetto" }));
    expect(testo).toContain("SIMULAZIONE");
    expect(testo).toContain("Giro incompleto");
    expect(testo).toContain("Compiti misurati: 1.");
    expect(resoconto(giro([esito({ voti: [] })]))).toContain("nulla da misurare");
  });

  it("non confronta giri su compiti diversi", () => {
    expect(confronta([giro([esito({})]), giro([esito({ voti: [7] })], { modello: "altro" })])).toContain("| altro |");
    expect(() => confronta([giro([esito({})]), giro([esito({ codice: "B" })])])).toThrow(/stessi compiti/);
  });
});

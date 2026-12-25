#!/usr/bin/env python3
"""La raccolta dei compiti in Excel, per i docenti.

  raccolta.py modello Compiti.xlsx            crea il foglio da compilare
  raccolta.py leggi Compiti.xlsx dati.json    lo prepara per qualita.sh

Serve openpyxl (pip install openpyxl). I file compilati non vanno mai nel
repository: il controllo vero lo fa qualita.sh, che li rifiuta.
"""
import json
import re
import sys

import openpyxl
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.worksheet.datavalidation import DataValidation

TIPI = {"Problema o esercizi": "problema", "Tema": "tema", "Versione": "versione",
        "Prima prova A": "prima_prova_a", "Prima prova B": "prima_prova_b", "Prima prova C": "prima_prova_c"}
ORIGINI = {"Scritto dal docente": "scritto_dal_docente", "Compito vero, senza nomi": "compito_vero"}
ANNI = ["1ª Superiore", "2ª Superiore", "3ª Superiore", "4ª Superiore", "5ª Superiore"]
MATERIE = ["Matematica", "Fisica", "Italiano", "Inglese"]
COLONNE = [("Codice", 10), ("Materia", 16), ("Anno", 15), ("Tipo di verifica", 20), ("Consegna", 45), ("Griglia (facoltativa)", 34),
           ("Elaborato dello studente", 70), ("Voto docente 1", 11), ("Voto docente 2", 11), ("Com'è nato", 24)]
ISTRUZIONI = [
    ("A cosa serve", "Sillabo propone una correzione, il voto lo decide il docente. Questi compiti servono a misurare quanto la proposta si avvicina al giudizio di docenti veri."),
    ("Il modo più semplice", "Scrivi tu gli elaborati, imitando gli errori che vedi più spesso. Così non ci sono dati di studenti."),
    ("Se usi compiti veri", "Solo con il permesso della scuola. Ricopia il testo e togli nomi, classe, scuola e ogni dettaglio che faccia riconoscere chi l'ha scritto."),
    ("Quali compiti", "Di tutti i livelli: qualcuno ottimo, qualcuno insufficiente e diversi vicino al 6, dove sbagliare conta di più."),
    ("I voti", "Da 1 a 10, anche con il mezzo punto. Dai il voto senza chiedere un parere a un'IA. Il secondo voto è di un collega che non ha visto il primo: vale molto, perché mostra quanto variano due docenti."),
    ("Griglia", "Se ne usi una, un criterio per riga con il suo peso, per esempio: Correttezza 60. I pesi si adattano a 100."),
    ("Formule", "Scrivile in una riga: x^2 per il quadrato, sqrt(x) per la radice, (a+b)/c per le frazioni."),
    ("Il codice", "È già scritto (C-01, C-02…): non sostituirlo con il nome di qualcuno."),
]


def modello(uscita: str, righe: int = 30) -> None:
    wb = openpyxl.Workbook()
    guida = wb.active
    guida.title = "Leggimi"
    verde, chiaro, bordo = PatternFill("solid", fgColor="24483E"), PatternFill("solid", fgColor="EDF3F0"), Side(style="thin", color="C9D6D0")
    guida["A1"] = "Compiti per misurare le correzioni di Sillabo"
    guida["A1"].font = Font(size=16, bold=True, color="24483E")
    guida["A2"] = "Compila il foglio «Compiti», una riga per elaborato. Ne servono 20-30, anche di una sola materia."
    for i, (titolo, testo) in enumerate(ISTRUZIONI, start=4):
        guida.cell(i, 1, titolo).font = Font(bold=True)
        guida.cell(i, 2, testo)
        for c in (1, 2):
            guida.cell(i, c).alignment = Alignment(wrap_text=True, vertical="top")
        guida.row_dimensions[i].height = 48
    guida.column_dimensions["A"].width, guida.column_dimensions["B"].width = 26, 95
    guida.sheet_view.showGridLines = False

    ws = wb.create_sheet("Compiti")
    for c, (nome, larghezza) in enumerate(COLONNE, start=1):
        cella = ws.cell(1, c, nome)
        cella.font, cella.fill = Font(bold=True, color="FFFFFF"), verde
        cella.alignment = Alignment(wrap_text=True, vertical="center")
        ws.column_dimensions[cella.column_letter].width = larghezza
    ws.row_dimensions[1].height = 34
    for r in range(2, righe + 2):
        ws.cell(r, 1, f"C-{r - 1:02d}")
        ws.row_dimensions[r].height = 90
        for c in range(1, len(COLONNE) + 1):
            cella = ws.cell(r, c)
            cella.alignment = Alignment(wrap_text=True, vertical="top")
            cella.border = Border(bottom=bordo)
            if r % 2:
                cella.fill = chiaro
            # Un elaborato che comincia con "=" è testo, non una formula.
            if c in (5, 6, 7):
                cella.number_format = "@"
    ultima = righe + 1

    def scelta(colonna: str, voci: list, libera: bool = False) -> None:
        dv = DataValidation(type="list", formula1=f'"{",".join(voci)}"', allow_blank=True, showErrorMessage=not libera)
        ws.add_data_validation(dv)
        dv.add(f"{colonna}2:{colonna}{ultima}")

    scelta("B", MATERIE, libera=True)
    scelta("C", ANNI)
    scelta("D", list(TIPI))
    # La virgola separa le voci dell'elenco: questa sta in celle d'appoggio.
    for i, voce in enumerate(ORIGINI, start=1):
        guida.cell(i, 8, voce).font = Font(color="FFFFFF")
    dv = DataValidation(type="list", formula1=f"Leggimi!$H$1:$H${len(ORIGINI)}", allow_blank=True)
    ws.add_data_validation(dv)
    dv.add(f"J2:J{ultima}")
    voto = DataValidation(type="decimal", operator="between", formula1="1", formula2="10", allow_blank=True, showErrorMessage=True,
                          errorTitle="Voto", error="Un numero da 1 a 10, per esempio 6,5")
    ws.add_data_validation(voto)
    voto.add(f"H2:I{ultima}")
    ws.freeze_panes = "B2"
    ws.page_setup.orientation, ws.page_setup.fitToWidth, ws.page_setup.fitToHeight = "landscape", 1, 0
    ws.sheet_properties.pageSetUpPr = openpyxl.worksheet.properties.PageSetupProperties(fitToPage=True)
    wb.save(uscita)


def leggi_griglia(testo: str, dove: str) -> list:
    criteri = []
    for riga in filter(None, (r.strip(" -•\t") for r in re.split(r"[\n;]", testo))):
        m = re.fullmatch(r"(.+?)[\s:,(]+(\d+(?:[.,]\d+)?)\s*%?\)?", riga)
        if not m:
            raise ValueError(f"{dove}: nella griglia non trovo il peso di «{riga}»")
        criteri.append({"name": m[1].strip(), "description": "", "weight": float(m[2].replace(",", "."))})
    return criteri


def leggi(entrata: str, uscita: str) -> None:
    ws = openpyxl.load_workbook(entrata, data_only=True)["Compiti"]
    compiti, problemi = [], []
    for n, riga in enumerate(ws.iter_rows(min_row=2, max_col=len(COLONNE), values_only=True), start=2):
        v = ["" if x is None else x if isinstance(x, (int, float)) else str(x).strip() for x in riga]
        if not any(x != "" for x in v[1:]):
            continue
        dove = f"Riga {n} ({v[0]})"
        mancano = [COLONNE[i][0] for i in (0, 1, 2, 3, 4, 6, 7, 9) if v[i] == ""]
        if mancano:
            problemi.append(f"{dove}: manca {', '.join(mancano)}")
            continue
        try:
            voti = [float(str(x).replace(",", ".")) for x in v[7:9] if x != ""]
            if v[3] not in TIPI or v[9] not in ORIGINI:
                raise ValueError(f"{dove}: scegli «Tipo di verifica» e «Com'è nato» dall'elenco")
            compiti.append({"codice": str(v[0]), "materia": str(v[1]), "anno": str(v[2]), "tipo": TIPI[v[3]], "traccia": str(v[4]),
                            "griglia": leggi_griglia(str(v[5]), dove), "elaborato": str(v[6]), "voti": voti, "origine": ORIGINI[v[9]]})
        except ValueError as err:
            problemi.append(str(err) if str(err).startswith("Riga") else f"{dove}: il voto non è un numero")
    if problemi or not compiti:
        sys.exit("Da sistemare nel foglio:\n- " + "\n- ".join(problemi or ["non c'è nessun compito"]))
    with open(uscita, "w", encoding="utf-8") as f:
        json.dump({"finta": False, "compiti": compiti}, f, ensure_ascii=False, indent=2)
    print(f"{len(compiti)} compiti pronti in {uscita}")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "modello":
        modello(sys.argv[2])
    elif len(sys.argv) == 4 and sys.argv[1] == "leggi":
        leggi(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)

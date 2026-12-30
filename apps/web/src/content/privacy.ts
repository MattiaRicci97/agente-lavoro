/**
 * L'informativa sui dati. Descrive cio' che il codice fa davvero: chi cambia
 * quali dati si raccolgono o a chi vanno, aggiorna anche questo testo.
 *
 * E' una BOZZA: le parti tra [parentesi quadre] e l'impostazione giuridica le
 * completa un legale. Finche' DRAFT e' vero la pagina lo dice in cima.
 */
export const DRAFT = true;
export const PRIVACY_UPDATED = "30 dicembre 2026";

export interface PrivacySection {
  title: string;
  body: string[];
  items?: string[];
}

export const PRIVACY: PrivacySection[] = [
  {
    title: "Chi tratta i tuoi dati",
    body: [
      "Se usi Sillabo con la tua scuola, università o business school, è l'istituto a decidere perché e come si usano i tuoi dati (titolare del trattamento). Sillabo li tratta per suo conto (responsabile del trattamento).",
      "Per creare e proteggere il tuo account, il titolare è [ragione sociale, sede e partita IVA]. Per ogni domanda: [indirizzo email dedicato]. Responsabile della protezione dei dati: [nome e contatto, se nominato].",
    ],
  },
  {
    title: "Quali dati raccogliamo",
    body: ["Solo quelli che servono a far funzionare il corso:"],
    items: [
      "Account: nome, email, password (è conservata cifrata; quando cancelli l'account la verifichiamo e non la conserviamo), ruolo di docente o studente.",
      "Studenti: corsi frequentati, risposte ai quiz, testi, foto dei compiti, registrazioni audio delle esposizioni, interrogazioni simulate, domande e commenti in bacheca, materiali e avvisi aperti, progressi sugli argomenti, osservazioni private che un docente scrive su di te (le vede solo chi le ha scritte).",
      "Valutazioni: proposte dell'assistente, voti e giudizi firmati dai docenti, scrutini.",
      "Docenti: materie, istituti e tipo di contratto se li inserisci, materiali caricati, osservazioni private sugli studenti.",
      "Segnalazione BES/DSA: solo se la inserisce lo studente o l'istituto. È un dato sulla salute e ha una sezione dedicata più sotto.",
      "Uso dell'assistente: quante richieste fai al giorno e quanto costano, per evitare abusi. Questo conteggio non contiene il testo delle richieste.",
      "Dati tecnici: indirizzo IP e registri di funzionamento e sicurezza, tenuti dai fornitori che ospitano il servizio.",
    ],
  },
  {
    title: "Perché li usiamo",
    body: [
      "Per gestire corsi, materiali, esercitazioni e correzioni; per mostrare a te e ai tuoi docenti i progressi; per proteggere il servizio. Non li usiamo per pubblicità e non li vendiamo.",
      "La base giuridica dipende dall'istituto: [compito di interesse pubblico per scuole e università pubbliche; contratto per gli enti privati — da confermare].",
    ],
  },
  {
    title: "L'intelligenza artificiale",
    body: [
      "Sillabo usa un modello di intelligenza artificiale di Anthropic per proporre domande, spiegazioni e correzioni. L'IA propone, il docente decide: nessun voto diventa ufficiale senza la firma di un docente.",
      "Al modello inviamo il testo necessario: il materiale del corso, la tua risposta, la foto del compito, la domanda che scrivi. Quando serve indicare una persona usiamo un codice al posto del nome. Se scrivi il tuo nome dentro un testo, o se compare in una foto, il modello può leggerlo.",
      "Non inviamo le osservazioni private dei docenti né la segnalazione BES/DSA. Chi l'ha inserita riceve testi più semplici: al modello chiediamo solo di scrivere in quel modo.",
      "Sillabo non assegna punteggi di rischio alle persone e non fa previsioni su chi andrà bene o male.",
    ],
  },
  {
    title: "La segnalazione BES/DSA",
    body: [
      "Inserirla è facoltativo. Se la inserisci tu, attiva gli aiuti per te, e scegli corso per corso se i docenti la vedono. I compagni non la vedono mai. Puoi toglierla in qualsiasi momento dal profilo.",
      "[Base giuridica per i dati sulla salute: da definire con l'istituto, in particolare per i minorenni.]",
    ],
  },
  {
    title: "Chi può vedere i tuoi dati",
    body: ["Ogni docente vede solo i corsi in cui insegna. Chi fa parte dell'istituto può vedere anche dati riassuntivi di tutti i suoi corsi, senza nomi di studenti: quanti sono, i risultati medi, gli argomenti più difficili.",
      "Fuori dall'istituto, i dati passano da questi fornitori:"],
    items: [
      "Supabase: account, database e file. I dati sono conservati a Francoforte, in Germania.",
      "Vercel: ospita il sito e i programmi che lo fanno funzionare, eseguiti a Francoforte. È una società statunitense.",
      "Anthropic: elabora i testi e le immagini inviati all'assistente. È una società statunitense e l'elaborazione può avvenire fuori dall'Unione europea.",
      "Il tuo browser o telefono: se detti a voce, la trascrizione la fa il servizio vocale del dispositivo (per esempio quello di Google o di Apple), secondo le sue regole.",
    ],
  },
  {
    title: "Dati fuori dall'Unione europea",
    body: [
      "Con i fornitori statunitensi il trasferimento si basa su [clausole contrattuali standard o Data Privacy Framework: da verificare per ciascun fornitore, insieme agli accordi sul trattamento dei dati].",
    ],
  },
  {
    title: "Per quanto tempo li conserviamo",
    body: [
      "Finché l'account è attivo e l'istituto usa Sillabo. Quando uno studente viene tolto da un corso, cancelliamo ciò che ha fatto in quel corso. Quando cancelli l'account, cancelliamo i tuoi dati da tutti i corsi, compresi i file.",
      "In entrambi i casi si cancellano anche i voti firmati dai docenti e, a scuola, le schede di scrutinio: da Sillabo non si possono recuperare.",
      "Se un docente cancella l'account, i materiali usati nei corsi, i voti già firmati, gli avvisi e le risposte in bacheca restano al corso, senza il suo nome.",
      "Copie di sicurezza: [durata]. Limite massimo di conservazione a fine corso: [da concordare con l'istituto].",
    ],
  },
  {
    title: "I tuoi diritti",
    body: [
      "Puoi chiedere di vedere i tuoi dati, correggerli, riceverne una copia, limitarne l'uso, opporti o farli cancellare. Dal profilo puoi già correggere il nome e cancellare l'account; per il resto scrivi al tuo istituto o a [indirizzo email dedicato].",
      "Se pensi che i tuoi dati non siano trattati correttamente puoi rivolgerti al Garante per la protezione dei dati personali (garanteprivacy.it).",
    ],
  },
  {
    title: "Se hai meno di 18 anni",
    body: [
      "Sillabo è pensato per essere usato con la tua scuola. [Informativa alle famiglie ed eventuale consenso: da definire con l'istituto; in Italia sotto i 14 anni il consenso ai servizi online lo danno i genitori.]",
    ],
  },
  {
    title: "Cookie",
    body: [
      "Non usiamo cookie di profilazione né strumenti di statistica. Sul tuo dispositivo salviamo solo ciò che serve a farti restare collegato, a ricordare un invito in corso e a non perdere un allenamento lasciato a metà.",
      "Per un allenamento INVALSI non ancora consegnato teniamo sul dispositivo le risposte segnate e il tempo passato sulla prova. Restano lì, non le riceviamo finché non consegni, e un altro account sullo stesso dispositivo non le vede in Sillabo. Si cancellano quando consegni, quando esci dall'account o quando lo cancelli da quel dispositivo.",
    ],
  },
];

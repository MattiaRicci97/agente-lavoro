import express, { type Express, type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { audienceContext } from "./lib/audience";
import { describeError, logger } from "./lib/logger";
import { AiError } from "./lib/ai";

const app: Express = express();

/**
 * Lo schema della rotta ("/api/invites/:token"), mai l'indirizzo, che puo'
 * contenere nomi e codici. Si conosce solo dopo che Express l'ha trovata.
 */
function routeOf(req: Request): string | undefined {
  return req.route ? `/api${String(req.route.path)}` : undefined;
}

app.use(
  pinoHttp<Request, Response>({
    logger,
    // I nostri serializzatori ricevono gli oggetti originali, non una copia gia' arricchita.
    wrapSerializers: false,
    // Chiamata all'arrivo (la rotta manca ancora) e di nuovo a richiesta finita.
    customProps: (req, res) => (res.writableEnded || res.destroyed ? { route: routeOf(req) ?? "nessuna" } : {}),
    serializers: {
      err: describeError,
      req(req) {
        return {
          id: req.id,
          method: req.method,
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(cors({ credentials: true, origin: true }));
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// Ogni richiesta porta con se' chi la fa: l'assistente scrive al livello del suo istituto.
app.use("/api", audienceContext, router);

// Rete di sicurezza: qualsiasi errore non gestito in una route torna come
// JSON pulito (non una pagina HTML) cosi' il frontend puo' mostrarlo bene.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  req.log?.error({ err, route: routeOf(req) }, "Errore non gestito");
  if (res.headersSent) return;
  if (err instanceof AiError) {
    res.status(502).json({ error: err.message });
    return;
  }
  // Richiesta malformata o troppo grande (errori di Express, 4xx).
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    res.status(status).json({ error: status === 413 ? "Il contenuto inviato e' troppo grande." : "Richiesta non valida." });
    return;
  }
  // Il dettaglio resta nel log: un errore del database contiene la query e i suoi dati.
  res.status(500).json({ error: "Qualcosa non ha funzionato. Riprova tra poco." });
});

export default app;

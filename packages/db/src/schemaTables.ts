import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schema from "./schema";

/** Tutte le tabelle dello schema: il nome e se dichiarano la protezione a livello di riga (RLS). */
export function schemaTables(): Array<{ name: string; rls: boolean }> {
  const exported: unknown[] = Object.values(schema);
  return exported.flatMap((value) => {
    if (!is(value, PgTable)) return [];
    const { name, enableRLS } = getTableConfig(value);
    return [{ name, rls: enableRLS }];
  });
}

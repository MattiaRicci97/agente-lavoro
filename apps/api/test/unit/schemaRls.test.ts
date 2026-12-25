import { describe, it, expect } from "vitest";
import { schemaTables } from "../../../../packages/db/src/schemaTables";

describe("protezione a livello di riga", () => {
  it("e' dichiarata da ogni tabella dello schema", () => {
    const tables = schemaTables();
    expect(tables.length).toBeGreaterThan(0);
    expect(tables.filter((t) => !t.rls).map((t) => t.name)).toEqual([]);
  });
});

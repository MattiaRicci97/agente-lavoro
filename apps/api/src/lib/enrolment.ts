import { and, eq, isNull } from "drizzle-orm";
import {
  db,
  diagnosisItemsTable,
  oralSessionsTable,
  photoCorrectionsTable,
  quizAttemptsTable,
  writtenExamSubmissionsTable,
} from "@sillabo/db";

/**
 * Lega alla classe le prove piu' vecchie, salvate senza dire di quale classe
 * fossero. Finche' lo studente ne ha una sola non c'e' ambiguita'; va fatto
 * prima che entri nella seconda, altrimenti il nuovo docente vedrebbe voti
 * presi in un altro corso.
 */
export async function anchorLooseWork(authUserId: string, classId: number): Promise<void> {
  for (const table of [
    quizAttemptsTable,
    oralSessionsTable,
    photoCorrectionsTable,
    writtenExamSubmissionsTable,
    diagnosisItemsTable,
  ]) {
    await db.update(table).set({ classId }).where(and(eq(table.authUserId, authUserId), isNull(table.classId)));
  }
}

import type { Request } from "express";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db, materialClassesTable, studentsTable } from "@sillabo/db";
import { currentAudience } from "./audience";
import { PROFILES } from "./institutionProfile";

/** L'iscrizione di uno studente a un corso. */
export interface Enrolment {
  id: number;
  name: string;
  classId: number;
}

const columns = { id: studentsTable.id, name: studentsTable.name, classId: studentsTable.classId };

/** Le iscrizioni dello studente ai corsi che usano il materiale, dalla piu' vecchia. */
export async function enrolmentsForMaterial(authUserId: string, materialId: number): Promise<Enrolment[]> {
  const classes = db
    .select({ classId: materialClassesTable.classId })
    .from(materialClassesTable)
    .where(eq(materialClassesTable.materialId, materialId));
  return db
    .select(columns)
    .from(studentsTable)
    .where(and(eq(studentsTable.authUserId, authUserId), inArray(studentsTable.classId, classes)))
    .orderBy(asc(studentsTable.id));
}

/** Tutte le iscrizioni dello studente: per una prova senza materiale collegato. */
export async function allEnrolments(authUserId: string): Promise<Enrolment[]> {
  return db.select(columns).from(studentsTable).where(eq(studentsTable.authUserId, authUserId)).orderBy(asc(studentsTable.id));
}

/**
 * A quale corso va una prova: quiz, interrogazione, compito scritto o foto.
 *
 * Se il corso possibile e' uno solo, e' quello. Se sono di piu' lo dice lo
 * studente con `classId` nella richiesta: non si tira a indovinare, perche' la
 * prova arriverebbe al docente sbagliato. Va chiamata prima di interpellare
 * l'assistente.
 *
 * `classId` non fa parte degli schemi generati, che lo scarterebbero: si legge
 * dal corpo della richiesta.
 */
export async function chooseCourse(
  req: Request,
  options: Enrolment[],
): Promise<{ student: Enrolment; error?: undefined } | { student?: undefined; error: string }> {
  const wanted = (req.body as { classId?: unknown } | undefined)?.classId ?? null;
  if (wanted === null && options.length === 1) return { student: options[0] };
  const student = options.find((o) => o.classId === wanted);
  if (student) return { student };
  const course = PROFILES[await currentAudience()].terms.group === "corso";
  if (wanted === null) return { error: `Scegli ${course ? "il corso" : "la classe"} a cui mandare questa prova.` };
  return {
    error: course
      ? "Questa prova non fa parte del corso scelto. Scegli il corso giusto e riprova."
      : "Questa prova non fa parte della classe scelta. Scegli la classe giusta e riprova.",
  };
}

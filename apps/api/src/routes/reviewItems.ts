import { Router, type IRouter } from "express";
import { eq, and, asc, inArray } from "drizzle-orm";
import { db, reviewItemsTable, studentsTable, teachersTable, type ReviewItem } from "@sillabo/db";
import {
  ListReviewItemsParams,
  ListReviewItemsResponse,
  UpdateReviewItemParams,
  UpdateReviewItemBody,
  UpdateReviewItemResponse,
} from "@sillabo/api-zod";
import { requireAuth, findApprovedStudentForMaterial } from "../middlewares/auth";
import { enrolmentIds, teacherClassIds } from "../lib/classAccess";
import { teacherCanManageMaterial } from "../lib/materialAccess";

/**
 * Di chi sono i ripassi da mostrare: lo studente vede i propri, di tutte le sue
 * iscrizioni; il docente quelli dello studente con quel nome nelle sue classi.
 * Null se chi chiede non ha accesso al materiale.
 */
async function reviewOwners(authUserId: string, materialId: number, studentName: string): Promise<number[] | null> {
  if (await findApprovedStudentForMaterial(authUserId, materialId)) return enrolmentIds(authUserId);
  const [teacher] = await db
    .select({ id: teachersTable.id })
    .from(teachersTable)
    .where(eq(teachersTable.authUserId, authUserId));
  if (!teacher || !(await teacherCanManageMaterial(teacher.id, materialId))) return null;
  const students = await db
    .select({ id: studentsTable.id })
    .from(studentsTable)
    .where(and(inArray(studentsTable.classId, await teacherClassIds(teacher.id)), eq(studentsTable.name, studentName)));
  return students.map((s) => s.id);
}

/**
 * Chi segue due corsi con lo stesso materiale puo' avere lo stesso richiamo
 * (argomento e giorno) in entrambi: se ne mostra uno, quello ancora da fare se c'e'.
 */
function withoutTwins(rows: ReviewItem[]): ReviewItem[] {
  const shown = new Map<string, ReviewItem>();
  for (const r of rows) {
    const key = JSON.stringify([r.topic, r.dueDate]);
    if (!shown.has(key) || (shown.get(key)!.status !== "da_fare" && r.status === "da_fare")) shown.set(key, r);
  }
  return rows.filter((r) => shown.get(JSON.stringify([r.topic, r.dueDate])) === r);
}

const router: IRouter = Router();

router.get("/materials/:id/review-items/:studentName", requireAuth, async (req, res): Promise<void> => {
  const params = ListReviewItemsParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const owners = await reviewOwners(req.authUserId!, params.data.id, params.data.studentName);
  if (owners === null) {
    res.status(404).json({ error: "Materiale non trovato" });
    return;
  }

  const rows = await db
    .select()
    .from(reviewItemsTable)
    .where(
      and(
        eq(reviewItemsTable.materialId, params.data.id),
        inArray(reviewItemsTable.studentId, owners),
      ),
    )
    .orderBy(asc(reviewItemsTable.dueDate), asc(reviewItemsTable.id));

  res.json(ListReviewItemsResponse.parse(withoutTwins(rows)));
});

router.patch("/review-items/:id", requireAuth, async (req, res): Promise<void> => {
  const params = UpdateReviewItemParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const parsed = UpdateReviewItemBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const [item] = await db.select().from(reviewItemsTable).where(eq(reviewItemsTable.id, params.data.id));
  if (!item) {
    res.status(404).json({ error: "Elemento di ripasso non trovato" });
    return;
  }
  // Solo lo studente a cui appartiene il ripasso puo' segnarlo come fatto.
  const mine = await enrolmentIds(req.authUserId!);
  if (item.studentId === null || !mine.includes(item.studentId) || !(await findApprovedStudentForMaterial(req.authUserId!, item.materialId))) {
    res.status(404).json({ error: "Elemento di ripasso non trovato" });
    return;
  }

  // Lo stesso richiamo in un altro suo corso segue: lo studente ne vede uno solo.
  const updated = await db
    .update(reviewItemsTable)
    .set({ status: parsed.data.status })
    .where(
      and(
        inArray(reviewItemsTable.studentId, mine),
        eq(reviewItemsTable.materialId, item.materialId),
        eq(reviewItemsTable.topic, item.topic),
        eq(reviewItemsTable.dueDate, item.dueDate),
      ),
    )
    .returning();

  res.json(UpdateReviewItemResponse.parse(updated.find((r) => r.id === item.id) ?? { ...item, status: parsed.data.status }));
});

export default router;

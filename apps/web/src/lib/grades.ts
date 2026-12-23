import { SCALE_RANGE, type GradeScale } from "@/lib/gradeScale";

/** Colore del voto rispetto alla sufficienza della sua scala. */
export function gradeTone(grade: number, scale: GradeScale = "decimi"): string {
  const { pass, max } = SCALE_RANGE[scale];
  if (grade >= max * 0.8) return "text-emerald-700";
  if (grade >= pass) return "text-foreground";
  if (grade >= pass - max * 0.1) return "text-amber-700";
  return "text-destructive";
}

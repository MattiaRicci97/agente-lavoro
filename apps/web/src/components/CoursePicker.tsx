import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getGetMaterialQueryKey } from "@sillabo/api-client-react";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { useInstitutionProfile } from "@/lib/institutionProfile";
import { MY_CLASSES_KEY, useMyClassesQuery, type MyClass } from "@/lib/myClasses";

const FIELD_ID = "delivery-course";

/**
 * A quale corso va una prova su un materiale. Se i corsi possibili sono piu'
 * d'uno lo decide lo studente, e nessuno e' gia' scelto: la prova arriva al
 * docente di quel corso.
 */
export function useDeliveryCourse(materialId: number, allowedClassIds: number[] | undefined, preset: number | null = null) {
  const { classes, isLoading } = useMyClassesQuery();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { terms } = useInstitutionProfile();
  const [picked, setPicked] = useState<number | null>(preset);

  const options = classes.filter((c) => allowedClassIds?.includes(c.classId));
  const classId = options.find((c) => c.classId === picked)?.classId ?? null;
  const needed = options.length > 1;

  return {
    options,
    classId,
    onChange: setPicked,
    needed,
    isLoading,
    /** Vero se si puo' procedere; altrimenti lo dice e porta al menu. `work`: lo studente ha gia' scritto qualcosa. */
    confirm(work = false): boolean {
      if (!needed || classId !== null) return true;
      toast({
        title: terms.group === "corso" ? "Manca il corso" : "Manca la classe",
        description: `Scegli a quale ${terms.group} mandare questa prova.${work ? " Il tuo lavoro resta qui." : ""}`,
        variant: "destructive",
      });
      document.getElementById(FIELD_ID)?.focus();
      return false;
    },
    /**
     * Dopo un rifiuto del server: i corsi possono essere cambiati mentre lo
     * studente lavorava. Si rileggono, cosi' il menu compare o si aggiorna.
     */
    refresh() {
      void queryClient.invalidateQueries({ queryKey: MY_CLASSES_KEY });
      void queryClient.invalidateQueries({ queryKey: getGetMaterialQueryKey(materialId) });
    },
  };
}

/** Il menu dei corsi, con il nome del corso e di chi lo tiene. */
export function CoursePicker({
  action,
  options,
  value,
  onChange,
  hint,
}: {
  /** Come continua la domanda: "A quale corso ...?" */
  action: string;
  options: MyClass[];
  value: number | null;
  onChange: (classId: number | null) => void;
  hint?: string;
}) {
  const { terms } = useInstitutionProfile();
  return (
    <div className="space-y-2 text-left">
      <Label htmlFor={FIELD_ID}>
        A quale {terms.group} {action}? *
      </Label>
      <select
        id={FIELD_ID}
        className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
      >
        <option value="">Scegli {terms.group === "corso" ? "il corso" : "la classe"}</option>
        {options.map((c) => (
          <option key={c.classId} value={c.classId}>
            {c.name} — {c.teacherName}
          </option>
        ))}
      </select>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

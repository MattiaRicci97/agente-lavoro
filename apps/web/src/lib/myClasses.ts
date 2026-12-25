import { useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch, getListMaterialsQueryKey } from "@sillabo/api-client-react";

export interface MyClass {
  classId: number;
  name: string;
  gradeLevel: string;
  teacherName: string;
  /** I docenti di questo corso vedono la segnalazione BES/DSA. */
  besDsaShared: boolean;
}

export const MY_CLASSES_KEY = ["myClasses"];

/**
 * I corsi (o le classi) a cui lo studente e' iscritto.
 *
 * L'approvazione la da' il docente, da un altro computer: l'elenco si rilegge a
 * ogni pagina. Se e' cambiato si rileggono anche i materiali, altrimenti il
 * corso nuovo sembrerebbe vuoto.
 */
export function useMyClassesQuery(): { classes: MyClass[]; isLoading: boolean } {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: MY_CLASSES_KEY,
    staleTime: 0,
    queryFn: async () => {
      const before = queryClient.getQueryData<{ classes: MyClass[] }>(MY_CLASSES_KEY);
      const now = await customFetch<{ classes: MyClass[] }>("/api/me/classes", { responseType: "json" });
      if (before && ids(before.classes) !== ids(now.classes)) {
        void queryClient.invalidateQueries({ queryKey: getListMaterialsQueryKey() });
      }
      return now;
    },
  });
  return { classes: data?.classes ?? [], isLoading };
}

export function useMyClasses(): MyClass[] {
  return useMyClassesQuery().classes;
}

const ids = (classes: MyClass[]) => classes.map((c) => c.classId).sort((a, b) => a - b).join();

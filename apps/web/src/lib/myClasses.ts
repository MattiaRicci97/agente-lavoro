import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@sillabo/api-client-react";

export interface MyClass {
  classId: number;
  name: string;
  gradeLevel: string;
  teacherName: string;
}

export const MY_CLASSES_KEY = ["myClasses"];

/** I corsi (o le classi) a cui lo studente e' iscritto. */
export function useMyClasses(): MyClass[] {
  const { data } = useQuery({
    queryKey: MY_CLASSES_KEY,
    queryFn: () => customFetch<{ classes: MyClass[] }>("/api/me/classes", { responseType: "json" }),
  });
  return data?.classes ?? [];
}

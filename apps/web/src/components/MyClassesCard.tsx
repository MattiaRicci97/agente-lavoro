import { useState } from "react";
import { customFetch, useCreateJoinRequest, useGetMe, getGetMeQueryKey } from "@sillabo/api-client-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { MY_CLASSES_KEY, useMyClasses, type MyClass } from "@/lib/myClasses";
import { useInstitutionProfile } from "@/lib/institutionProfile";
import { GraduationCap, Loader2 } from "lucide-react";

/**
 * I corsi dello studente e il modo per chiedere di entrare in un altro. Chi ha
 * una certificazione BES/DSA decide qui, corso per corso, se dirlo ai docenti.
 */
export function MyClassesCard({ certified }: { certified: boolean }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: me } = useGetMe();
  const classes = useMyClasses();
  const join = useCreateJoinRequest();
  const { terms } = useInstitutionProfile();
  const course = terms.group === "corso";
  const [code, setCode] = useState("");
  const pending = (me?.joinRequests ?? []).filter((r) => r.status === "pending");

  const share = useMutation({
    mutationFn: ({ c, on }: { c: MyClass; on: boolean }) =>
      customFetch(`/api/me/classes/${c.classId}`, {
        method: "PATCH",
        body: JSON.stringify({ besDsaShared: on }),
        responseType: "json",
      }),
    onSuccess: async (_data, { c, on }) => {
      await queryClient.invalidateQueries({ queryKey: MY_CLASSES_KEY });
      toast({ title: on ? `Ora i docenti di ${c.name} lo sanno` : `I docenti di ${c.name} non lo vedono più` });
    },
    onError: (err: any) =>
      toast({ title: "Scelta non salvata", description: err?.data?.error ?? "Riprova.", variant: "destructive" }),
  });

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    join.mutate(
      { data: { joinCode: code.trim().toUpperCase(), studentName: me?.studentMemberships?.[0]?.name ?? "" } },
      {
        onSuccess: () => {
          setCode("");
          queryClient.invalidateQueries({ queryKey: getGetMeQueryKey() });
          toast({ title: "Richiesta inviata", description: "Entrerai appena il docente l'approva." });
        },
        onError: (err: any) =>
          toast({ title: "Richiesta non inviata", description: err?.data?.error ?? "Controlla il codice e riprova.", variant: "destructive" }),
      },
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{course ? "I miei corsi" : "Le mie classi"}</CardTitle>
        <CardDescription>
          {course ? "Puoi seguire più corsi" : "Puoi far parte di più classi"} con lo stesso account. Ogni docente vede solo i lavori
          {course ? " del proprio corso." : " della propria classe."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <ul className="divide-y rounded-lg border">
          {classes.map((c) => (
            <li key={c.classId} className="space-y-3 px-4 py-3">
              <div className="flex items-center gap-3">
                <GraduationCap className="h-4 w-4 shrink-0 text-secondary" />
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{c.name}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {c.gradeLevel} · {c.teacherName}
                  </div>
                </div>
              </div>
              {(certified || c.besDsaShared) && (
                <div className="flex items-center justify-between gap-3 pl-7 text-sm">
                  <span className="text-muted-foreground">
                    {c.besDsaShared ? "I docenti sanno della certificazione BES/DSA" : "I docenti non sanno della certificazione BES/DSA"}
                  </span>
                  <Switch
                    checked={c.besDsaShared}
                    disabled={share.isPending}
                    onCheckedChange={(on) => share.mutate({ c, on })}
                    aria-label={`Comunica la certificazione BES/DSA ai docenti di ${c.name}`}
                  />
                </div>
              )}
            </li>
          ))}
          {pending.map((r) => (
            <li key={`r-${r.id}`} className="flex items-center gap-3 px-4 py-3 text-muted-foreground">
              <GraduationCap className="h-4 w-4 shrink-0" />
              <span className="flex-1">{r.className}</span>
              <Badge variant="outline">In attesa del docente</Badge>
            </li>
          ))}
        </ul>
        <form onSubmit={onSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-2">
            <Label htmlFor="join-code">{course ? "Aggiungi un corso" : "Aggiungi una classe"}</Label>
            <Input
              id="join-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Il codice che ti ha dato il docente"
              className="uppercase placeholder:normal-case"
            />
          </div>
          <Button type="submit" variant="outline" disabled={join.isPending || code.trim().length < 4}>
            {join.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Chiedi di entrare
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

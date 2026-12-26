import { useState } from "react";
import { Link, useLocation } from "wouter";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@sillabo/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useInstitutionProfile } from "@/lib/institutionProfile";
import { useToast } from "@/hooks/use-toast";
import { Loader2 } from "lucide-react";

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Il coordinatore toglie uno studente dal corso. Si riscrive il nome: non si annulla. */
export function RemoveStudentCard({ student }: { student: { id: number; name: string; className: string } }) {
  const [, setLocation] = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { shows } = useInstitutionProfile();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);

  const remove = useMutation({
    mutationFn: () => customFetch<void>(`/api/students/${student.id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast({ title: `${student.name} non fa più parte di ${student.className}` });
      setLocation("/cattedra/registro");
      // Compare in molte schermate (registro, mappa, validazioni...): si rilegge tutto.
      // Tranne la sua scheda, che non esiste piu'.
      void queryClient.invalidateQueries({ predicate: (q) => q.queryKey[1] !== student.id });
    },
    onError: (err: any) => setError(err?.data?.error ?? "Non è stato possibile togliere lo studente. Riprova."),
  });

  return (
    <div className="flex justify-end">
      <AlertDialog
        onOpenChange={() => {
          setTyped("");
          setError(null);
        }}
      >
        <AlertDialogTrigger asChild>
          <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive">
            Togli dal corso
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Togliere {student.name} da {student.className}?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>
                  Si cancella tutto ciò che ha fatto in questo corso: consegne, progressi{shows("scrutinio") && ", schede di scrutinio"},
                  voti firmati e osservazioni, compresi quelli degli altri docenti. Da Sillabo non si possono recuperare.
                </p>
                <p>
                  Se i voti ti servono, scaricali prima dal{" "}
                  <Link href="/cattedra/registro" className="text-primary underline">
                    registro
                  </Link>
                  . Gli altri suoi corsi non cambiano.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              remove.mutate();
            }}
            className="space-y-4"
          >
            <div className="space-y-2">
              <Label htmlFor="remove-name">Per confermare scrivi «{student.name}»</Label>
              <Input id="remove-name" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={remove.isPending}>Annulla</AlertDialogCancel>
              <Button type="submit" variant="destructive" disabled={remove.isPending || !same(typed, student.name)}>
                {remove.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Togli dal corso
              </Button>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

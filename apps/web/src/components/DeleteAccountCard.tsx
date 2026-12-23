import { useState } from "react";
import { Link } from "wouter";
import { useMutation } from "@tanstack/react-query";
import { customFetch } from "@sillabo/api-client-react";
import { useAuth } from "@/lib/auth";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { Loader2 } from "lucide-react";

const WHAT_GOES = {
  studente:
    "Spariscono da tutti i corsi il tuo nome, i compiti, le foto, le registrazioni, i quiz, i progressi e anche i voti firmati dai docenti.",
  docente:
    "Spariscono il tuo profilo, le osservazioni private e i materiali che non hai condiviso. I materiali dei corsi e i voti già firmati restano ai corsi, senza il tuo nome.",
};

export function DeleteAccountCard({ role }: { role: "studente" | "docente" }) {
  const { signOut } = useAuth();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const remove = useMutation({
    mutationFn: () => customFetch<void>("/api/me/delete", { method: "POST", body: JSON.stringify({ password }) }),
    onSuccess: () => signOut({ redirectUrl: "/" }),
    onError: (err: any) => setError(err?.data?.error ?? "La cancellazione non è riuscita. Riprova."),
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle>I tuoi dati</CardTitle>
        <CardDescription>
          Leggi{" "}
          <Link href="/privacy" className="text-primary hover:underline">
            come li trattiamo
          </Link>
          , oppure cancella il tuo account.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <AlertDialog
          onOpenChange={() => {
            setPassword("");
            setError(null);
          }}
        >
          <AlertDialogTrigger asChild>
            <Button variant="outline" className="text-destructive hover:text-destructive">
              Cancella il mio account
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancellare il tuo account?</AlertDialogTitle>
              <AlertDialogDescription>{WHAT_GOES[role]} Non si può tornare indietro.</AlertDialogDescription>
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
                <Label htmlFor="delete-password">Scrivi la tua password per confermare</Label>
                <Input
                  id="delete-password"
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={remove.isPending}>Annulla</AlertDialogCancel>
                <Button type="submit" variant="destructive" disabled={remove.isPending || !password}>
                  {remove.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Cancella per sempre
                </Button>
              </AlertDialogFooter>
            </form>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}

import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { useAuth } from "@/lib/auth";
import { forgetRecovery, isRecoverySession, recoveryChecked } from "@/lib/passwordRecovery";
import { AuthCard } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Loader2 } from "lucide-react";

/** Ci si arriva dal link ricevuto per email, che fa gia' entrare nell'account. */
export default function NuovaPassword() {
  const { isLoaded, session, user, changePassword, closeOtherSessions } = useAuth();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [checked, setChecked] = useState(false);
  const [password, setPassword] = useState("");
  const [repeated, setRepeated] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [changed, setChanged] = useState(false);

  useEffect(() => {
    void recoveryChecked.then(() => setChecked(true));
  }, []);

  async function closeOthers() {
    setLoading(true);
    const { error } = await closeOtherSessions();
    setLoading(false);
    if (error) {
      setError(error);
      return;
    }
    toast({ title: "Password cambiata", description: "Sugli altri dispositivi dovrai accedere di nuovo." });
    setLocation("/");
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== repeated) {
      setError("Le due password non coincidono.");
      return;
    }
    setLoading(true);
    const { error } = await changePassword(password);
    if (error) {
      setLoading(false);
      setError(error);
      return;
    }
    // Il link ha fatto il suo lavoro: per cambiarla ancora ne serve un altro.
    forgetRecovery();
    setChanged(true);
    await closeOthers();
  }

  if (!isLoaded || !checked) return <AuthCard title="Nuova password">{null}</AuthCard>;

  if (changed) {
    return (
      <AuthCard
        title="Password cambiata"
        description={error ? "Ma gli altri dispositivi potrebbero essere ancora collegati al tuo account." : "Scolleghiamo gli altri dispositivi..."}
      >
        {error && (
          <div className="space-y-3">
            <p className="text-sm text-destructive">{error}</p>
            <Button className="w-full" onClick={closeOthers} disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Riprova a scollegarli
            </Button>
            <Button variant="outline" className="w-full" onClick={() => setLocation("/")}>
              Continua senza scollegarli
            </Button>
          </div>
        )}
      </AuthCard>
    );
  }

  if (!isRecoverySession(session)) {
    return (
      <AuthCard
        title="Link non valido o scaduto"
        description="Per scegliere una nuova password serve il link che mandiamo per email. Vale per poco tempo e si usa una volta sola."
      >
        <Button asChild className="w-full">
          <Link href="/password-dimenticata">Chiedi un altro link</Link>
        </Button>
        <p className="mt-4 text-center text-sm">
          <Link href="/" className="text-primary hover:underline">
            Torna a Sillabo
          </Link>
        </p>
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Nuova password" description={<>Per l'account {user?.email}</>}>
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="new-password">Nuova password</Label>
          <Input
            id="new-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={6}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">Almeno 6 caratteri.</p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="repeat-password">Ripeti la password</Label>
          <Input
            id="repeat-password"
            type="password"
            autoComplete="new-password"
            required
            value={repeated}
            onChange={(e) => setRepeated(e.target.value)}
          />
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={loading}>
          {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Salva la password
        </Button>
      </form>
    </AuthCard>
  );
}

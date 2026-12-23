import { useState } from "react";
import { Link, useLocation } from "wouter";
import { useAuth } from "@/lib/auth";
import { AuthCard } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Loader2 } from "lucide-react";

/** Ci si arriva dal link ricevuto per email, che fa gia' entrare nell'account. */
export default function NuovaPassword() {
  const { isLoaded, isSignedIn, user, changePassword } = useAuth();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    const { error } = await changePassword(password);
    setLoading(false);
    if (error) {
      setError(error);
      return;
    }
    toast({ title: "Password cambiata", description: "Sugli altri dispositivi dovrai accedere di nuovo." });
    setLocation("/");
  }

  if (!isLoaded) return <AuthCard title="Nuova password">{null}</AuthCard>;
  if (!isSignedIn) {
    return (
      <AuthCard title="Link scaduto" description="Il link vale per poco tempo e si usa una volta sola.">
        <Button asChild className="w-full">
          <Link href="/password-dimenticata">Chiedi un altro link</Link>
        </Button>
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
        {error && <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={loading}>
          {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Salva la password
        </Button>
      </form>
    </AuthCard>
  );
}

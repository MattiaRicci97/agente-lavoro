import { useState } from "react";
import { Link } from "wouter";
import { useAuth } from "@/lib/auth";
import { AuthCard } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2 } from "lucide-react";

export default function PasswordDimenticata() {
  const { requestPasswordReset } = useAuth();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    const { error } = await requestPasswordReset(email.trim());
    setLoading(false);
    if (error) setError(error);
    else setSent(true);
  }

  const back = (
    <p className="mt-4 text-center text-sm">
      <Link href="/sign-in" className="text-primary hover:underline">
        Torna all'accesso
      </Link>
    </p>
  );

  if (sent) {
    return (
      <AuthCard title="Controlla la tua email">
        {/* Non si dice se l'account esiste: lo scoprirebbe chiunque provi un indirizzo. */}
        <p className="text-center text-sm text-muted-foreground">
          Se <strong>{email}</strong> è registrato su Sillabo, riceverai un link per scegliere una nuova password. Guarda
          anche nella posta indesiderata.
        </p>
        {back}
      </AuthCard>
    );
  }

  return (
    <AuthCard title="Password dimenticata" description="Ti mandiamo un link per sceglierne una nuova.">
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={loading}>
          {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
          Mandami il link
        </Button>
      </form>
      {back}
    </AuthCard>
  );
}

import { Link } from "wouter";
import { AuthCard } from "@/components/AuthCard";
import { Button } from "@/components/ui/button";

/** Ci si arriva dopo aver cancellato l'account: conferma che e' avvenuto. */
export default function AccountCancellato() {
  return (
    <AuthCard title="Account cancellato" description="Il tuo account non esiste più. Per tornare su Sillabo dovrai crearne uno nuovo.">
      <Button asChild className="w-full">
        <Link href="/">Vai alla pagina iniziale</Link>
      </Button>
    </AuthCard>
  );
}

import { useLayoutEffect } from "react";
import { Link } from "wouter";
import { Logo } from "@/components/Logo";
import { DRAFT, PRIVACY, PRIVACY_UPDATED } from "@/content/privacy";

export default function Privacy() {
  // Ci si arriva anche dal pie' di pagina: senza, si aprirebbe a meta' testo.
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  return (
    <div className="min-h-[100dvh] bg-background">
      <header className="mx-auto max-w-2xl px-6 py-6">
        <Link href="/" aria-label="Torna a Sillabo">
          <Logo className="text-primary" size="md" />
        </Link>
      </header>
      <main className="mx-auto max-w-2xl px-6 pb-16">
        <h1 className="font-display text-3xl font-semibold tracking-tight text-primary">Come trattiamo i tuoi dati</h1>
        <p className="mt-2 text-sm text-muted-foreground">Aggiornata il {PRIVACY_UPDATED}</p>
        {DRAFT && (
          <p className="mt-6 rounded-lg border border-amber-300/60 bg-amber-50/60 p-4 text-sm text-amber-900">
            Questa è una bozza in attesa di revisione legale. Le parti tra parentesi quadre sono da completare.
          </p>
        )}
        {PRIVACY.map((s) => (
          <section key={s.title} className="mt-8 space-y-3 leading-relaxed">
            <h2 className="font-display text-xl font-semibold text-primary">{s.title}</h2>
            {s.body.map((p) => (
              <p key={p}>{p}</p>
            ))}
            {s.items && (
              <ul className="list-disc space-y-2 pl-5">
                {s.items.map((i) => (
                  <li key={i}>{i}</li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </main>
    </div>
  );
}

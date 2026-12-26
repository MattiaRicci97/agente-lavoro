import { NativeBridge } from "@/lib/nativeBridge";
import { useEffect, useRef } from "react";
import { Switch, Route, Redirect } from "wouter";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { useGetMe, getGetMeQueryKey } from "@sillabo/api-client-react";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/lib/auth";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import NotFound from "@/pages/not-found";
import Home from "./pages/Home";
import SignIn from "./pages/SignIn";
import SignUp from "./pages/SignUp";
import PasswordDimenticata from "./pages/PasswordDimenticata";
import NuovaPassword from "./pages/NuovaPassword";
import AccountCancellato from "./pages/AccountCancellato";
import Privacy from "./pages/Privacy";
import Onboarding from "./pages/Onboarding";
import Invito, { PENDING_INVITE_KEY } from "./pages/Invito";
import JoinClass from "./pages/JoinClass";
import CattedraDashboard from "./pages/CattedraDashboard";
import CattedraObiettivi from "./pages/CattedraObiettivi";
import CattedraRecupero from "./pages/CattedraRecupero";
import CattedraMappa from "./pages/CattedraMappa";
import CattedraEfficacia from "./pages/CattedraEfficacia";
import StudioCorso from "./pages/StudioCorso";
import StudioAttivita from "./pages/StudioAttivita";
import StudioStrumenti from "./pages/StudioStrumenti";
import StudioProva from "./pages/StudioProva";
import CattedraInvalsi from "./pages/CattedraInvalsi";
import CattedraAttivita from "./pages/CattedraAttivita";
import CattedraClassi from "./pages/CattedraClassi";
import CattedraProfilo from "./pages/CattedraProfilo";
import CattedraAssistente from "./pages/CattedraAssistente";
import CattedraValidazioni from "./pages/CattedraValidazioni";
import CattedraNuovo from "./pages/CattedraNuovo";
import CattedraMaterial from "./pages/CattedraMaterial";
import CattedraDomande from "./pages/CattedraDomande";
import CattedraBacheca from "./pages/CattedraBacheca";
import CattedraRegistro from "./pages/CattedraRegistro";
import CattedraScrutinio from "./pages/CattedraScrutinio";
import CattedraStudente from "./pages/CattedraStudente";
import CattedraIstituto from "./pages/CattedraIstituto";
import CattedraLicenza from "./pages/CattedraLicenza";
import CattedraModuli from "./pages/CattedraModuli";
import CattedraRichieste from "./pages/CattedraRichieste";
import StudioDashboard from "./pages/StudioDashboard";
import StudioBacheca from "./pages/StudioBacheca";
import StudioQuiz from "./pages/StudioQuiz";
import StudioOrale from "./pages/StudioOrale";
import StudioScritto from "./pages/StudioScritto";
import StudioTutor from "./pages/StudioTutor";
import StudioFoto from "./pages/StudioFoto";
import StudioRipasso from "./pages/StudioRipasso";
import StudioProfilo from "./pages/StudioProfilo";
import StudioLampo from "./pages/StudioLampo";
import StudioFinEd from "./pages/StudioFinEd";
import StudioFinEdLesson from "./pages/StudioFinEdLesson";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * Con le impostazioni predefinite ogni dato e' considerato scaduto subito:
 * cambiando sezione l'app rifaceva TUTTE le chiamate, comprese quelle delle
 * pastiglie presenti in ogni pagina, e ogni schermata ripartiva dallo
 * scheletro grigio. Trenta secondi di validita' bastano perche' la
 * navigazione sia immediata, restando dati freschi: chi scrive invalida
 * comunque le proprie query subito dopo aver salvato.
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

function AuthQueryCacheInvalidator() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const userId = user?.id ?? null;
    if (prevUserIdRef.current !== undefined && prevUserIdRef.current !== userId) {
      queryClient.clear();
    }
    prevUserIdRef.current = userId;
  }, [user?.id, queryClient]);

  return null;
}

function FullScreenLoader() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background">
      <Skeleton className="h-10 w-40" />
    </div>
  );
}

function GateError() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-6">
      <div className="max-w-md w-full text-center space-y-4">
        <h1 className="font-display text-2xl font-semibold text-primary">Server non raggiungibile</h1>
        <p className="text-muted-foreground">
          Non riesco a contattare il server di Sillabo. Potrebbe essere un problema temporaneo:
          riprova tra qualche istante.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="inline-flex items-center justify-center rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground"
        >
          Riprova
        </button>
      </div>
    </div>
  );
}

function TeacherGate({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { data: me, isLoading, isError } = useGetMe({ query: { enabled: isSignedIn, queryKey: getGetMeQueryKey() } });

  if (!isLoaded || (isSignedIn && isLoading)) return <FullScreenLoader />;
  if (!isSignedIn) return <Redirect to="/" />;
  if (isError) return <GateError />;
  if (!me) return <FullScreenLoader />;
  if (!me.role) return <Redirect to="/onboarding" />;
  if (me.role !== "docente") return <Redirect to="/studio" />;

  return <>{children}</>;
}

function StudentGate({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { data: me, isLoading, isError } = useGetMe({ query: { enabled: isSignedIn, queryKey: getGetMeQueryKey() } });

  if (!isLoaded || (isSignedIn && isLoading)) return <FullScreenLoader />;
  if (!isSignedIn) return <Redirect to="/" />;
  if (isError) return <GateError />;
  if (!me) return <FullScreenLoader />;
  if (!me.role) return <Redirect to="/onboarding" />;
  if (me.role !== "studente") return <Redirect to="/cattedra" />;
  if (me.studentMemberships.length === 0) return <Redirect to="/entra-in-classe" />;

  return <>{children}</>;
}

function HomeRedirect() {
  const { isLoaded, isSignedIn } = useAuth();

  if (!isLoaded) return <FullScreenLoader />;
  if (!isSignedIn) return <Home />;
  return <PostLoginRedirect />;
}

function PostLoginRedirect() {
  const { data: me, isLoading, isError } = useGetMe();

  // Chi arriva da un link d'invito torna alla pagina dell'invito per accettarlo,
  // prima ancora di passare dall'onboarding: e' l'invito a dargli ruolo e classe.
  const pendingInvite =
    typeof window !== "undefined" ? localStorage.getItem(PENDING_INVITE_KEY) : null;
  if (pendingInvite) return <Redirect to={`/invito/${pendingInvite}`} />;

  if (isError) return <GateError />;
  if (isLoading || !me) return <FullScreenLoader />;
  if (!me.role) return <Redirect to="/onboarding" />;
  if (me.role === "docente") return <Redirect to="/cattedra" />;
  if (me.studentMemberships.length > 0) return <Redirect to="/studio" />;
  return <Redirect to="/entra-in-classe" />;
}

function Router() {
  return (
    <Switch>
      <Route path="/" component={HomeRedirect} />
      <Route path="/sign-in" component={SignIn} />
      <Route path="/sign-up" component={SignUp} />
      <Route path="/password-dimenticata" component={PasswordDimenticata} />
      <Route path="/nuova-password" component={NuovaPassword} />
      <Route path="/privacy" component={Privacy} />
      <Route path="/account-cancellato" component={AccountCancellato} />

      <Route path="/onboarding">
        <AuthedAllowUnroledGate>
          <Onboarding />
        </AuthedAllowUnroledGate>
      </Route>

      <Route path="/invito/:token" component={Invito} />

      <Route path="/entra-in-classe">
        <StudentJoinGate>
          <JoinClass />
        </StudentJoinGate>
      </Route>

      <Route path="/cattedra">
        <TeacherGate>
          <CattedraDashboard />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/classi">
        <TeacherGate>
          <CattedraClassi />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/profilo">
        <TeacherGate>
          <CattedraProfilo />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/assistente">
        <TeacherGate>
          <CattedraAssistente />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/validazioni">
        <TeacherGate>
          <CattedraValidazioni />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/bacheca">
        <TeacherGate>
          <CattedraBacheca />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/registro/studente/:id">
        <TeacherGate>
          <CattedraStudente />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/scrutinio">
        <TeacherGate>
          <CattedraScrutinio />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/efficacia">
        <TeacherGate>
          <CattedraEfficacia />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/invalsi">
        <TeacherGate>
          <CattedraInvalsi />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/attivita">
        <TeacherGate>
          <CattedraAttivita />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/mappa">
        <TeacherGate>
          <CattedraMappa />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/recupero">
        <TeacherGate>
          <CattedraRecupero />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/obiettivi">
        <TeacherGate>
          <CattedraObiettivi />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/registro">
        <TeacherGate>
          <CattedraRegistro />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/nuovo">
        <TeacherGate>
          <CattedraNuovo />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/material/:id/domande">
        <TeacherGate>
          <CattedraDomande />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/material/:id">
        <TeacherGate>
          <CattedraMaterial />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/istituto">
        <TeacherGate>
          <CattedraIstituto />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/licenza">
        <TeacherGate>
          <CattedraLicenza />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/moduli">
        <TeacherGate>
          <CattedraModuli />
        </TeacherGate>
      </Route>
      <Route path="/cattedra/richieste">
        <TeacherGate>
          <CattedraRichieste />
        </TeacherGate>
      </Route>

      <Route path="/studio">
        <StudentGate>
          <StudioDashboard />
        </StudentGate>
      </Route>
      <Route path="/studio/prova/:id">
        <StudentGate>
          <StudioProva />
        </StudentGate>
      </Route>
      <Route path="/studio/attivita/:id">
        <StudentGate>
          <StudioAttivita />
        </StudentGate>
      </Route>
      <Route path="/studio/corso">
        <StudentGate>
          <StudioCorso />
        </StudentGate>
      </Route>
      <Route path="/studio/bacheca">
        <StudentGate>
          <StudioBacheca />
        </StudentGate>
      </Route>
      <Route path="/studio/ripasso">
        <StudentGate>
          <StudioRipasso />
        </StudentGate>
      </Route>
      <Route path="/studio/profilo">
        <StudentGate>
          <StudioProfilo />
        </StudentGate>
      </Route>
      <Route path="/studio/lampo">
        <StudentGate>
          <StudioLampo />
        </StudentGate>
      </Route>
      <Route path="/studio/foto">
        <StudentGate>
          <StudioFoto />
        </StudentGate>
      </Route>
      <Route path="/studio/finanza">
        <StudentGate>
          <StudioFinEd />
        </StudentGate>
      </Route>
      <Route path="/studio/finanza/:id">
        <StudentGate>
          <StudioFinEdLesson />
        </StudentGate>
      </Route>
      <Route path="/studio/material/:id/strumenti">
        <StudentGate>
          <StudioStrumenti />
        </StudentGate>
      </Route>
      <Route path="/studio/material/:id/quiz">
        <StudentGate>
          <StudioQuiz />
        </StudentGate>
      </Route>
      <Route path="/studio/material/:id/orale">
        <StudentGate>
          <StudioOrale />
        </StudentGate>
      </Route>
      <Route path="/studio/material/:id/scritto">
        <StudentGate>
          <StudioScritto />
        </StudentGate>
      </Route>
      <Route path="/studio/material/:id/tutor">
        <StudentGate>
          <StudioTutor />
        </StudentGate>
      </Route>

      <Route component={NotFound} />
    </Switch>
  );
}

function AuthedAllowUnroledGate({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { data: me, isLoading, isError } = useGetMe({ query: { enabled: isSignedIn, queryKey: getGetMeQueryKey() } });

  if (!isLoaded || (isSignedIn && isLoading)) return <FullScreenLoader />;
  if (!isSignedIn) return <Redirect to="/" />;
  if (isError) return <GateError />;
  if (me?.role) return <Redirect to="/" />;

  return <>{children}</>;
}

function StudentJoinGate({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  const { data: me, isLoading, isError } = useGetMe({ query: { enabled: isSignedIn, queryKey: getGetMeQueryKey() } });

  if (!isLoaded || (isSignedIn && isLoading)) return <FullScreenLoader />;
  if (!isSignedIn) return <Redirect to="/" />;
  if (isError) return <GateError />;
  if (!me) return <FullScreenLoader />;
  if (!me.role) return <Redirect to="/onboarding" />;
  if (me.role !== "studente") return <Redirect to="/cattedra" />;
  if (me.studentMemberships.length > 0) return <Redirect to="/studio" />;

  return <>{children}</>;
}

function App() {
  return (
    <AuthProvider>
      <QueryClientProvider client={queryClient}>
        <AuthQueryCacheInvalidator />
        <NativeBridge />
        <TooltipProvider>
          <ErrorBoundary>
            <Router />
          </ErrorBoundary>
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </AuthProvider>
  );
}

export default App;

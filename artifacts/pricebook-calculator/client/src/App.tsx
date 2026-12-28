import WorkspaceChangeGate from "@/components/WorkspaceChangeGate";
import { resetPageWorkspace } from "@/lib/workspaceContext";
import { Switch, Route, useLocation, Redirect } from "wouter";
import { Router as WouterRouter } from "wouter";
import { ClerkProvider, SignIn, SignUp, useAuth as useClerkAuth } from "@clerk/react";
import { useEffect, useState } from "react";
import { publishableKeyFromHost } from "@clerk/react/internal";
import { shadcn } from "@clerk/themes";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import SubscriptionAccess from "@/pages/SubscriptionAccess";
import { customerBillingRequest } from "@/lib/billing";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Navigation } from "@/components/Navigation";
import { CalculatorProvider } from "@/contexts/CalculatorContext";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { VersionCheck } from "@/components/VersionCheck";
import { InactivityTimeout } from "@/components/InactivityTimeout";
import { usePrefetchTechRates } from "@/hooks/use-prefetch-tech-rates";
import { Loader2 } from "lucide-react";
import NotFound, { AccessDenied } from "@/pages/not-found";
import Calculator from "@/pages/Calculator";
import AutoMECalculator from "@/pages/AutoMECalculator";
import RepairCalculator from "@/pages/RepairCalculator";
import RepairGMCalculator from "@/pages/RepairGMCalculator";
import ReverseCalculator from "@/pages/ReverseCalculator";
import Settings from "@/pages/Settings";
import History from "@/pages/History";
import Tenants from "@/pages/Tenants";
import Locations from "@/pages/Locations";
import PushToServiceTitan from "@/pages/PushToServiceTitan";
import PushHistory from "@/pages/PushHistory";
import AdminUsers from "@/pages/AdminUsers";
import AdminHistory from "@/pages/AdminHistory";
import AdminDashboard from "@/pages/AdminDashboard";
import Login from "@/pages/Login";
import Pricing from "@/pages/Pricing";
import Onboarding from "@/pages/Onboarding";
import WorkspaceTeam from "@/pages/WorkspaceTeam";
import AcceptInvitation from "@/pages/AcceptInvitation";
import PlatformAdmin from "@/pages/PlatformAdmin";
import { AccountBlocked } from "@/pages/AccountGates";

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");
const clerkPubKey = publishableKeyFromHost(
  window.location.hostname,
  import.meta.env.VITE_CLERK_PUBLISHABLE_KEY,
);
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;

if (!clerkPubKey) {
  throw new Error("Missing Clerk publishable key for Pricebook Calc.");
}

const clerkAppearance = {
  theme: shadcn,
  options: {
    logoPlacement: "inside" as const,
    logoLinkUrl: basePath || "/",
    logoImageUrl: `${window.location.origin}${basePath}/logo.svg`,
    socialButtonsPlacement: "top" as const,
    socialButtonsVariant: "blockButton" as const,
  },
  variables: {
    colorPrimary: "#1d4ed8",
    colorForeground: "#0f172a",
    colorMutedForeground: "#64748b",
    colorDanger: "#b91c1c",
    colorBackground: "#ffffff",
    colorInput: "#ffffff",
    colorInputForeground: "#0f172a",
    colorNeutral: "#cbd5e1",
    fontFamily: "Inter, sans-serif",
    borderRadius: "0.75rem",
  },
  elements: {
    rootBox: "w-full flex justify-center",
    cardBox: "bg-white rounded-2xl w-[440px] max-w-full overflow-hidden",
    card: "!shadow-none !border-0 !bg-transparent !rounded-none",
    footer: "!shadow-none !border-0 !bg-transparent !rounded-none",
    headerTitle: "text-slate-950",
    headerSubtitle: "text-slate-600",
    socialButtonsBlockButtonText: "text-slate-800",
    formFieldLabel: "text-slate-700",
    footerActionLink: "text-blue-700",
    footerActionText: "text-slate-500",
    dividerText: "text-slate-500",
    identityPreviewEditButton: "text-blue-700",
    formFieldSuccessText: "text-emerald-700",
    alertText: "text-red-800",
    logoBox: "flex items-center justify-center",
    logoImage: "max-h-10",
    socialButtonsBlockButton: "border-slate-300",
    formButtonPrimary: "bg-blue-700 text-white hover:bg-blue-800",
    formFieldInput: "border-slate-300 focus:border-blue-600",
    footerAction: "text-slate-500",
    dividerLine: "bg-slate-200",
    alert: "border-red-200 bg-red-50",
    otpCodeFieldInput: "border-slate-300",
    formFieldRow: "space-y-1.5",
    main: "text-slate-900",
  },
};

const signInAppearance = {
  ...clerkAppearance,
  elements: {
    ...clerkAppearance.elements,
    footerAction: "hidden",
  },
};

function SignInPage() {
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-slate-50 px-4 py-10">
      <SignIn
        routing="path"
        path={`${basePath}/sign-in`}
        signUpUrl={`${basePath}/sign-up`}
        appearance={signInAppearance}
      />
    </div>
  );
}

function CustomerPreviewIndicator(){
  const {user}=useAuth();
  const [failure,setFailure]=useState("");
  if(!user?.entitlements?.customerPreview||user.platformRole!=="super_admin")return null;
  return <aside className="fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm shadow-lg" role="status">
    <p className="font-semibold text-amber-950">Customer preview active</p>
    <p className="mt-1 text-amber-900">Subscription restrictions apply only to the selected workspace.</p>
    <button className="mt-2 font-semibold underline" onClick={async()=>{
      try{await customerBillingRequest("/preview",{enabled:false});window.location.assign(basePath||"/");}
      catch(error){setFailure(error instanceof Error?error.message:"Could not end preview.");}
    }}>End customer preview</button>
    {failure&&<p role="alert">{failure}</p>}
  </aside>;
}

function SignUpPage() {
  const launch=useQuery<{publicRegistrationOpen:boolean}>({
    queryKey:["/api/launch-status"],
    queryFn:async()=>{const r=await fetch(`${basePath}/api/launch-status`);if(!r.ok)throw new Error("Registration status unavailable.");return r.json();},
  });
  if(launch.isLoading)return <div className="min-h-screen grid place-items-center"><Loader2 className="animate-spin" /></div>;
  if(!launch.data?.publicRegistrationOpen)return (
    <div className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <div className="max-w-md rounded-2xl border bg-white p-8 shadow-sm space-y-4">
        <h1 className="text-2xl font-semibold">Pricebook Calc is preparing for launch</h1>
        <p className="text-slate-600">New registration is not open yet. Existing accounts can still sign in. Live billing and public launch require the platform owner's approval.</p>
        <a className="inline-block font-semibold text-blue-700" href={`${basePath}/sign-in`}>Sign in to an existing account</a>
      </div>
    </div>
  );
  return (
    <div className="flex min-h-[100dvh] items-center justify-center bg-slate-50 px-4 py-10">
      <SignUp
        routing="path"
        path={`${basePath}/sign-up`}
        signInUrl={`${basePath}/sign-in`}
      />
    </div>
  );
}

function AppRouter() {
  const { isAdmin, hasPushAccess, isReporting, isEveryone } = useAuth();

  return (
    <div className="flex flex-col lg:flex-row h-[100dvh] overflow-hidden bg-background text-foreground font-body">
      <InactivityTimeout />
      <Navigation />
      <main className="flex-1 min-w-0 w-full p-4 md:p-8 lg:p-12 overflow-y-auto">
        <Switch>
          <Route path="/" component={AutoMECalculator} />
          <Route path="/repair-gm" component={RepairGMCalculator} />
          <Route path="/system-me">
            {isEveryone ? <AccessDenied /> : <Calculator />}
          </Route>
          <Route path="/reverse">
            {isEveryone ? <AccessDenied /> : <ReverseCalculator />}
          </Route>
          <Route path="/repair">
            {isEveryone ? <AccessDenied /> : <RepairCalculator />}
          </Route>
          <Route path="/history" component={History} />

          {/* ServiceTitan — requires explicit push permission */}
          <Route path="/push">
            {hasPushAccess ? <PushToServiceTitan /> : <AccessDenied />}
          </Route>
          <Route path="/push-history">
            {hasPushAccess ? <PushHistory /> : <AccessDenied />}
          </Route>

          {/* Admin-only pages */}
          <Route path="/tenants">
            {isAdmin ? <Tenants /> : <AccessDenied />}
          </Route>
          <Route path="/locations">
            {isAdmin ? <Locations /> : <AccessDenied />}
          </Route>
          <Route path="/settings">
            <Settings />
          </Route>
          <Route path="/admin/users">
            {isAdmin ? <AdminUsers /> : <AccessDenied />}
          </Route>

          {/* Reporting — admin or manager */}
          <Route path="/reporting/dashboard">
            {isReporting ? <AdminDashboard /> : <AccessDenied />}
          </Route>
          <Route path="/reporting/activity">
            {isReporting ? <AdminHistory /> : <AccessDenied />}
          </Route>

          <Route component={NotFound} />
        </Switch>
      </main>
    </div>
  );
}

function Router() {
  const { user, isLoading, authCheckFailed, authErrorMessage } = useAuth();
  const [location] = useLocation();
  usePrefetchTechRates(user?.entitlements?.hasAccess ? user.id : undefined);

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  if (location === "/accept-invitation") {
    return <AcceptInvitation />;
  }

  if (location === "/pricing") {
    return <Pricing />;
  }

  if (!user) {
    return (
      <Switch>
        <Route path="/pricing" component={Pricing} />
        <Route path="/sign-in/*?" component={SignInPage} />
        <Route path="/sign-up/*?" component={SignUpPage} />
        <Route path="/login">
          <Login authCheckFailed={authCheckFailed} authErrorMessage={authErrorMessage} />
        </Route>
        <Route>
          <Login authCheckFailed={authCheckFailed} authErrorMessage={authErrorMessage} />
        </Route>
      </Switch>
    );
  }

  const isSuperAdmin = user.platformRole === "super_admin" && user.appStatus === "active";
  if (location === "/platform-admin" || location.startsWith("/platform-admin/")) {
    return isSuperAdmin ? <PlatformAdmin /> : <AccessDenied />;
  }
  if (user.appStatus === "suspended") {
    return <AccountBlocked kind="account" />;
  }
  if (user.workspace?.status === "suspended") {
    if(location!=="/subscription")return <AccountBlocked kind="workspace" />;
  }

  if (!user.workspace) {
    if (
      isSuperAdmin &&
      (location === "/" ||
        location === "/login" ||
        location === "/sign-in" ||
        location.startsWith("/sign-in/"))
    ) {
      return <Redirect to="/platform-admin" />;
    }
    return <div className="min-h-screen grid place-items-center bg-slate-50 p-6">
      <section className="max-w-md rounded-2xl border bg-white p-8 space-y-3">
        <h1 className="text-xl font-semibold">No workspace access</h1>
        <p>You are signed in, but do not currently belong to a workspace. Open a valid invitation link or contact your workspace owner. Public workspace registration remains closed.</p>
        {isSuperAdmin && (
          <a
            href={`${basePath}/platform-admin`}
            className="block font-semibold text-blue-700 underline"
            data-testid="link-open-platform-admin"
          >
            Open Platform Administration
          </a>
        )}
        <button className="font-semibold text-blue-700 underline" onClick={()=>window.location.reload()}>Check access again</button>
      </section>
    </div>;
  }

  if (location === "/workspace-team") {
    const canManageTeam = user.role === "admin" || user.workspaceRole === "owner" || user.workspaceRole === "admin";
    return canManageTeam ? <div className="min-h-screen bg-background p-4 md:p-8"><WorkspaceTeam /></div> : <AccessDenied />;
  }

  if(location==="/subscription"||!user.entitlements?.hasAccess){
    return <div>
      {user.entitlements?.customerPreview&&isSuperAdmin&&(
        <div className="bg-amber-100 p-3 text-center text-sm">
          Customer preview is enforcing this workspace's normal subscription restrictions.{" "}
          <button className="font-semibold underline" onClick={async()=>{
            await customerBillingRequest("/preview",{enabled:false});
            window.location.assign(basePath||"/");
          }}>End customer preview</button>
        </div>
      )}
      <SubscriptionAccess />
    </div>;
  }

  if (user.workspace?.onboardingStatus !== "complete") {
    return location === "/onboarding" ? <Onboarding /> : <Redirect to="/onboarding" />;
  }
  if (location === "/onboarding") {
    return <Redirect to="/" />;
  }

  return (
    <Switch>
      <Route path="/sign-in/*?">
        <Redirect to="/" />
      </Route>
      <Route path="/sign-up/*?">
        <Redirect to="/" />
      </Route>
      <Route path="/login">
        <Redirect to="/" />
      </Route>
      <Route component={AppRouter} />
    </Switch>
  );
}

function SessionProviders() {
  const { userId, isLoaded } = useClerkAuth();
  const identity = userId ?? null;
  const [readyIdentity, setReadyIdentity] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!isLoaded) return;
    // No cached workspace data or calculator state survives an identity change.
    queryClient.clear();
    resetPageWorkspace();
    setReadyIdentity(identity);
  }, [identity, isLoaded]);

  if (!isLoaded || readyIdentity !== identity) {
    return <div className="flex min-h-screen items-center justify-center"><Loader2 className="h-8 w-8 animate-spin" /></div>;
  }
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AuthProvider key={identity ?? "signed-out"}>
          <CalculatorProvider>
            <VersionCheck />
            <CustomerPreviewIndicator />
            <Toaster />
            <WorkspaceChangeGate />
            <Router />
          </CalculatorProvider>
        </AuthProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

function ClerkApp() {
  const [, setLocation] = useLocation();

  return (
    <ClerkProvider
      publishableKey={clerkPubKey}
      proxyUrl={clerkProxyUrl}
      appearance={clerkAppearance}
      signInUrl={`${basePath}/sign-in`}
      signUpUrl={`${basePath}/sign-up`}
      localization={{
        signIn: {
          start: {
            title: "Welcome back",
            subtitle: "Sign in to access Pricebook Calc",
          },
        },
        signUp: {
          start: {
            title: "Create a Pricebook Calc account",
            subtitle: "Your workspace setup starts after you sign in",
          },
        },
      }}
      routerPush={(to) => setLocation(stripBase(to))}
      routerReplace={(to) => setLocation(stripBase(to), { replace: true })}
    >
      <SessionProviders />
    </ClerkProvider>
  );
}

function stripBase(path: string): string {
  return basePath && path.startsWith(basePath)
    ? path.slice(basePath.length) || "/"
    : path;
}

function App() {
  return (
    <WouterRouter base={basePath}>
      <ClerkApp />
    </WouterRouter>
  );
}

export default App;

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, sendPasswordResetEmail, signOut, updateProfile, type User } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { ArrowRight, Building2, Eye, EyeOff, LoaderCircle, ShieldCheck, Users } from "lucide-react";
import { auth, db, firebaseConfigured, functions } from "./lib/firebase";

type Props = { children: ReactNode };
type WorkspaceProfile = { organizationId?: string; organizationName?: string; role?: string; displayName?: string };

export default function AuthGate({ children }: Props) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<WorkspaceProfile | null>(null);
  const [checking, setChecking] = useState(true);
  const [mode, setMode] = useState<"signin" | "signup" | "workspace">("signin");
  const [fullName, setFullName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!firebaseConfigured) { setChecking(false); return; }
    return onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      setProfile(null);
      if (!nextUser) { setMode("signin"); setChecking(false); return; }
      try {
        const snapshot = await getDoc(doc(db, "users", nextUser.uid));
        const nextProfile = snapshot.exists() ? snapshot.data() as WorkspaceProfile : null;
        setProfile(nextProfile);
        setMode(nextProfile?.organizationId ? "signin" : "workspace");
      } catch {
        setError("We could not load your workspace profile. Check your connection and Firebase permissions.");
      } finally { setChecking(false); }
    });
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setMessage(""); setBusy(true);
    try {
      if (!firebaseConfigured) throw new Error("Firebase is not configured yet. Add the VITE_FIREBASE_* web app variables to your deployment.");
      if (mode === "signup") {
        if (fullName.trim().length < 2) throw new Error("Enter your full name.");
        const credential = await createUserWithEmailAndPassword(auth, email.trim(), password);
        await updateProfile(credential.user, { displayName: fullName.trim() });
        setUser(credential.user); setMode("workspace");
        setMessage("Account created. Now create your organization's workspace.");
      } else if (mode === "signin") {
        await signInWithEmailAndPassword(auth, email.trim(), password);
      } else {
        if (!user) throw new Error("Sign in or create an account before setting up a workspace.");
        const createOrganization = httpsCallable<{ organizationName: string; ownerName: string }, { organizationId: string; organizationName: string; role: string }>(functions, "createOrganization");
        await createOrganization({ organizationName: organizationName.trim(), ownerName: fullName.trim() || user.displayName || email.split("@")[0] });
        const snapshot = await getDoc(doc(db, "users", user.uid));
        setProfile(snapshot.exists() ? snapshot.data() as WorkspaceProfile : null);
        setMessage("Workspace created successfully.");
      }
    } catch (cause) {
      const code = (cause as { code?: string })?.code;
      const detail = cause instanceof Error ? cause.message : "Something went wrong. Please try again.";
      const friendly: Record<string, string> = {
        "auth/email-already-in-use": "An account already uses this email. Try signing in.",
        "auth/invalid-email": "Enter a valid email address.",
        "auth/invalid-credential": "Email or password is incorrect.",
        "auth/weak-password": "Choose a password with at least 6 characters.",
        "auth/network-request-failed": "Network error. Check your connection and try again.",
        "functions/not-found": "The organization setup function is not deployed to Firebase yet.",
        "functions/unauthenticated": "Your session expired. Sign in again."
      };
      setError((code && friendly[code]) || detail);
    } finally { setBusy(false); }
  }

  async function resetPassword() {
    setError(""); setMessage("");
    if (!email.trim()) { setError("Enter your email address first."); return; }
    try { await sendPasswordResetEmail(auth, email.trim()); setMessage("Password reset email sent. Check your inbox."); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not send the reset email."); }
  }

  if (!firebaseConfigured) return <main className="auth-screen"><section className="auth-card setup-card"><Brand/><span className="auth-kicker">SETUP REQUIRED</span><h1>Connect your workspace.</h1><p>Nexora is ready for Firebase Authentication and Firestore, but this deployment does not have the required web app configuration yet.</p><div className="setup-steps"><strong>Configure these Vercel environment variables:</strong><code>VITE_FIREBASE_API_KEY</code><code>VITE_FIREBASE_AUTH_DOMAIN</code><code>VITE_FIREBASE_PROJECT_ID</code><code>VITE_FIREBASE_APP_ID</code><p>Then redeploy. Never add service-account secrets to frontend variables.</p></div></section></main>;
  if (checking) return <main className="auth-screen"><div className="auth-loading"><LoaderCircle className="spin" size={25}/><span>Securing your workspace…</span></div></main>;
  if (user && profile?.organizationId) return <>{children}</>;
  return <main className="auth-screen"><section className="auth-card"><Brand/><span className="auth-kicker">{mode === "workspace" ? "YOUR ORGANIZATION" : "NEXORA WORKFORCE"}</span><h1>{mode === "signup" ? "Create your account." : mode === "workspace" ? "Set up your workspace." : "Welcome back."}</h1><p>{mode === "signup" ? "Start managing your people in one secure place." : mode === "workspace" ? "Give your organization its own private HR workspace." : "Sign in to continue to your people and operations."}</p>
    <div className="auth-benefits"><span><ShieldCheck size={15}/> Private organization data</span><span><Users size={15}/> People-first workforce tools</span></div>
    {error && <div className="auth-message error" role="alert">{error}</div>}{message && <div className="auth-message success" role="status">{message}</div>}
    <form onSubmit={handleSubmit}>
      {mode === "signup" && <label>Full name<input value={fullName} onChange={e=>setFullName(e.target.value)} autoComplete="name" placeholder="Your full name" required minLength={2}/></label>}
      {mode === "workspace" && <><label>Your name<input value={fullName || user?.displayName || ""} onChange={e=>setFullName(e.target.value)} autoComplete="name" placeholder="Workspace owner name" required minLength={2}/></label><label>Organization name<input value={organizationName} onChange={e=>setOrganizationName(e.target.value)} placeholder="e.g. Acme Technologies" required minLength={2} maxLength={100}/></label></>}
      {mode !== "workspace" && <label>Email address<input value={email} onChange={e=>setEmail(e.target.value)} type="email" autoComplete="email" placeholder="you@company.com" required/></label>}
      {mode !== "workspace" && <label>Password<span className="password-wrap"><input value={password} onChange={e=>setPassword(e.target.value)} type={showPassword?"text":"password"} autoComplete={mode==="signup"?"new-password":"current-password"} placeholder="At least 6 characters" required minLength={6}/><button type="button" aria-label={showPassword?"Hide password":"Show password"} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={16}/>:<Eye size={16}/>}</button></span></label>}
      {mode === "signin" && <button className="auth-forgot" type="button" onClick={resetPassword}>Forgot password?</button>}
      <button className="auth-submit" type="submit" disabled={busy}>{busy?<LoaderCircle size={17} className="spin"/>:mode==="workspace"?<Building2 size={17}/>:<ArrowRight size={17}/>}<span>{busy?"Please wait…":mode==="signup"?"Create account":mode==="workspace"?"Create workspace":"Sign in securely"}</span></button>
    </form>
    {user && mode === "workspace" && <button className="auth-switch" onClick={()=>signOut(auth)}>Sign out of this account</button>}
    {!user && <div className="auth-switch">{mode==="signin"?"New to Nexora?":"Already have an account?"} <button onClick={()=>{setError("");setMessage("");setMode(mode==="signin"?"signup":"signin")}}>{mode==="signin"?"Create an account":"Sign in"}</button></div>}
    <div className="auth-foot"><ShieldCheck size={14}/> Your organization role is assigned securely by the server.</div>
  </section></main>;
}

function Brand() { return <div className="auth-brand"><img src="/nexora-mark.svg" width="44" height="44" alt=""/><span>Nexora<small>WORKFORCE</small></span></div>; }

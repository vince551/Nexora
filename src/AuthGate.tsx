import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowRight, Eye, EyeOff, LoaderCircle, MessageCircle, ShieldCheck, Users } from "lucide-react";
import nexoraLogo from "../logo.jpg";
import { AuthProvider, useAuth } from "./lib/auth";
import { apiRequest } from "./lib/api";

type Props = { children: ReactNode };
export default function AuthGate({ children }: Props) {
  return <AuthProvider><AuthScreen>{children}</AuthScreen></AuthProvider>;
}

function AuthScreen({ children }: Props) {
  const { user, activeOrganization, loading, login, register, acceptInvitation, acceptExistingInvitation, logout } = useAuth();
  const invitationToken = new URLSearchParams(window.location.search).get("token") ?? "";
  const [mode, setMode] = useState<"signin" | "signup" | "invite">(invitationToken ? "invite" : "signin");
  const [name, setName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Platform administrators may not belong to a customer workspace. Restore their
  // dedicated console when an existing session is resumed instead of showing
  // the ordinary employee "no workspace" screen.
  useEffect(() => {
    if (!user || activeOrganization) return;
    let current = true;
    apiRequest<{ isPlatformAdmin: boolean }>("/api/platform/me")
      .then(access => {
        if (current && access.isPlatformAdmin) window.location.replace("/platform");
      })
      .catch(() => {
        // A failed platform check must not interfere with the normal account flow.
      });
    return () => { current = false; };
  }, [user?.id, activeOrganization?.id]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setBusy(true);
    try {
      if (mode === "invite") { await acceptInvitation(invitationToken, name.trim(), password); window.history.replaceState({}, "", window.location.pathname); }
      else if (mode === "signup") await register(name.trim(), email.trim(), password, organizationName.trim());
      else {
        await login(email.trim(), password);
        try {
          const platform = await apiRequest<{ isPlatformAdmin: boolean }>("/api/platform/me");
          if (platform.isPlatformAdmin) {
            window.location.assign("/platform");
            return;
          }
        } catch {
          // Platform detection must never block an ordinary organization sign-in.
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Something went wrong. Please try again.");
    } finally { setBusy(false); }
  }

  if (loading) return <main className="nexora-boot-screen" aria-label="Loading Nexora">
    <div className="nexora-boot-content">
      <div className="nexora-boot-emblem" aria-hidden="true"><span>N</span><i /><b /></div>
      <div className="nexora-boot-wordmark">NEXORA</div>
      <p>People, moving forward.</p>
      <div className="nexora-boot-progress" aria-hidden="true"><span /></div>
      <small>Preparing your workspace</small>
    </div>
  </main>;
  if (user && invitationToken) return <main className="auth-screen"><section className="auth-card"><Brand/><span className="auth-kicker">EMPLOYEE INVITATION</span><h1>Join your team.</h1><p>You are signed in as {user.email}. Accept this invitation only if this is the email address registered for the employee record.</p>{error && <div className="auth-message error" role="alert">{error}</div>}<button className="auth-submit" disabled={busy} onClick={async()=>{setError("");setBusy(true);try{await acceptExistingInvitation(invitationToken);window.history.replaceState({}, "", window.location.pathname);}catch(cause){setError(cause instanceof Error?cause.message:"Could not accept this invitation.");}finally{setBusy(false);}}}>{busy?<LoaderCircle size={17} className="spin"/>:<ArrowRight size={17}/>}<span>{busy?"Accepting invitation…":"Accept invitation"}</span></button><button className="auth-switch" onClick={()=>void logout()}>Sign out and use a different account</button></section></main>;
  if (user && activeOrganization) return <Fragment key={activeOrganization.id}>{children}</Fragment>;
  if (user && !activeOrganization) return <main className="auth-screen"><section className="auth-card"><Brand/><h1>No workspace access.</h1><p>Your account is not currently a member of an organization. Ask an organization owner to invite you.</p><button className="auth-submit" onClick={() => void logout()}>Sign out</button></section></main>;

  return <main className="auth-screen"><section className="auth-card">
    <Brand/><span className="auth-kicker">NEXORA WORKFORCE</span>
    <h1>{mode === "invite" ? "Join your team." : mode === "signup" ? "Create your workspace." : "Welcome back."}</h1>
    <p>{mode === "invite" ? "Create your employee account to join your organization’s Nexora workspace." : mode === "signup" ? "Create your account and your organization's private HR workspace." : "Sign in to continue to your people and operations."}</p>
    <div className="auth-benefits"><span><ShieldCheck size={15}/> Private organization data</span><span><Users size={15}/> People-first workforce tools</span></div>
    {error && <div className="auth-message error" role="alert">{error}</div>}
    <form onSubmit={submit}>
      {mode !== "signin" && <>
        <label>Full name<input value={name} onChange={e=>setName(e.target.value)} autoComplete="name" placeholder="Your full name" required minLength={2}/></label>
        {mode === "signup" && <label>Organization name<input value={organizationName} onChange={e=>setOrganizationName(e.target.value)} placeholder="e.g. Acme Technologies" required minLength={2} maxLength={120}/></label>}
      </>}
      {mode !== "invite" && <label>Email address<input value={email} onChange={e=>setEmail(e.target.value)} type="email" autoComplete="email" placeholder="you@company.com" required/></label>}
      <label>Password<span className="password-wrap"><input value={password} onChange={e=>setPassword(e.target.value)} type={showPassword?"text":"password"} autoComplete={mode!=="signin"?"new-password":"current-password"} placeholder={mode!=="signin"?"At least 10 characters":"Your password"} required minLength={mode!=="signin"?10:1}/><button type="button" aria-label={showPassword?"Hide password":"Show password"} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={16}/>:<Eye size={16}/>}</button></span></label>
      <button className="auth-submit" type="submit" disabled={busy}>{busy?<LoaderCircle size={17} className="spin"/>:<ArrowRight size={17}/>}<span>{busy?"Please wait…":mode==="invite"?"Create employee account":mode==="signup"?"Create account & workspace":"Sign in securely"}</span></button>
    </form>
    {mode !== "invite" && <div className="auth-switch">{mode==="signin"?"New to Nexora?":"Already have an account?"} <button onClick={()=>{setError("");setMode(mode==="signin"?"signup":"signin")}}>{mode==="signin"?"Create an account":"Sign in"}</button></div>}
    {mode === "invite" && <div className="auth-switch">Already have a Nexora account? <button onClick={()=>{setError("");setMode("signin")}}>Sign in to accept this invitation</button></div>}
    {mode === "invite" && <div className="auth-foot"><ShieldCheck size={14}/> Invitation links are single-use and expire after 7 days.</div>}
    <a className="auth-channel-link" href="https://whatsapp.com/channel/0029VbDkxZqCHDyeqVUgsE1q" target="_blank" rel="noopener noreferrer"><MessageCircle size={16}/><span><strong>Join Nexora on WhatsApp</strong><small>Join our official channel for product news, launches and service updates</small></span><ArrowRight size={15}/></a>
    <div className="auth-foot"><ShieldCheck size={14}/> Organization ownership is assigned by the server.</div>
  </section></main>;
}

function Brand() { return <div className="auth-brand"><img src={nexoraLogo} alt="Nexora Workforce" /></div>; }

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
  const joinCodeFromUrl = new URLSearchParams(window.location.search).get("code") ?? "";
  const verificationToken = new URLSearchParams(window.location.search).get("token") ?? "";
  const isJoinPath = window.location.pathname === "/join";
  const isVerifyPath = window.location.pathname === "/join/verify";
  const isResetPath = window.location.pathname === "/reset-password";
  const resetToken = new URLSearchParams(window.location.search).get("token") ?? "";
  const [mode, setMode] = useState<"signin" | "signup" | "invite" | "join">(invitationToken ? "invite" : isJoinPath ? "join" : "signin");
  const [name, setName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [joinCode, setJoinCode] = useState(joinCodeFromUrl);
  const [joinOrganization, setJoinOrganization] = useState("");
  const [joinMessage, setJoinMessage] = useState("");
  const [joinChecking, setJoinChecking] = useState(false);
  useEffect(() => {
    if (!isJoinPath || !joinCode) return;
    setJoinChecking(true);
    apiRequest<{ organization: { name: string } }>("/api/employee-join/info?code=" + encodeURIComponent(joinCode))
      .then(result => setJoinOrganization(result.organization.name))
      .catch(cause => setError(cause instanceof Error ? cause.message : "This organisation join link is unavailable."))
      .finally(() => setJoinChecking(false));
  }, [isJoinPath, joinCode]);
  useEffect(() => {
    if (!isVerifyPath || !verificationToken) return;
    setBusy(true);
    apiRequest<{ message: string }>("/api/employee-join/verify?token=" + encodeURIComponent(verificationToken))
      .then(result => setJoinMessage(result.message))
      .catch(cause => setError(cause instanceof Error ? cause.message : "Email verification failed."))
      .finally(() => setBusy(false));
  }, [isVerifyPath, verificationToken]);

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
      if (mode === "join") {
        const result = await apiRequest<{ message: string }>("/api/employee-join/request", { method: "POST", body: JSON.stringify({ code: joinCode.trim(), name: name.trim(), email: email.trim(), password }) });
        setJoinMessage(result.message);
      } else if (mode === "invite") { await acceptInvitation(invitationToken, name.trim(), password); window.history.replaceState({}, "", window.location.pathname); }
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
      <div className="nexora-boot-logo-wrap"><img className="nexora-boot-logo" src={nexoraLogo} alt="Nexora" /></div>
      <p className="nexora-boot-slogan">People, moving forward.</p>
      <div className="nexora-boot-progress" aria-hidden="true"><span /></div>
      <small>Preparing your workspace</small>
    </div>
  </main>;
  if (isResetPath) return <PasswordResetScreen token={resetToken}/>;
  if (user && invitationToken && !isVerifyPath) return <main className="auth-screen"><section className="auth-card"><Brand/><span className="auth-kicker">EMPLOYEE INVITATION</span><h1>Join your team.</h1><p>You are signed in as {user.email}. Accept this invitation only if this is the email address registered for the employee record.</p>{error && <div className="auth-message error" role="alert">{error}</div>}<button className="auth-submit" disabled={busy} onClick={async()=>{setError("");setBusy(true);try{await acceptExistingInvitation(invitationToken);window.history.replaceState({}, "", window.location.pathname);}catch(cause){setError(cause instanceof Error?cause.message:"Could not accept this invitation.");}finally{setBusy(false);}}}>{busy?<LoaderCircle size={17} className="spin"/>:<ArrowRight size={17}/>}<span>{busy?"Accepting invitation…":"Accept invitation"}</span></button><button className="auth-switch" onClick={()=>void logout()}>Sign out and use a different account</button></section></main>;
  if (isVerifyPath) return <main className="auth-screen"><section className="auth-card"><Brand/><span className="auth-kicker">EMPLOYEE EMAIL VERIFICATION</span><h1>{joinMessage ? "Email verified." : error ? "Verification unavailable." : "Verifying your email…"}</h1><p>{joinMessage || error || "Please wait while Nexora verifies your work email address."}</p><button className="auth-submit" onClick={() => window.location.assign("/")}>Continue to Nexora sign in</button></section></main>;
  if (user && activeOrganization) return <Fragment key={activeOrganization.id}>{children}</Fragment>;
  if (user && !activeOrganization) return <main className="auth-screen"><section className="auth-card"><Brand/><h1>No workspace access.</h1><p>Your account is not currently a member of an organization. Ask an organization owner to invite you.</p><button className="auth-submit" onClick={() => void logout()}>Sign out</button></section></main>;

  return <main className="auth-screen auth-split-screen"><aside className="auth-showcase" aria-label="About Nexora">
      <div className="auth-showcase-top"><div className="auth-showcase-brand"><Brand/></div><span className="auth-live-pill"><i/> WORKFORCE, IN SYNC</span></div>
      <div className="auth-showcase-main">
        <div className="auth-showcase-copy">
          <span className="auth-showcase-eyebrow">A CLEARER WAY TO WORK</span>
          <h2>People first.<br/><span>Progress always.</span></h2>
          <p>Bring your people, teams and everyday operations together in one beautifully organised workspace.</p>
        </div>
        <div className="auth-workspace-preview" aria-label="Illustrative workforce dashboard preview">
          <div className="auth-preview-head"><div><small>YOUR WORKSPACE</small><strong>Team overview</strong></div><span className="auth-preview-dots">•••</span></div>
          <div className="auth-preview-stats">
            <div><small>TEAM MEMBERS</small><strong>248</strong><em>Across your organisation</em></div>
            <div><small>AT WORK TODAY</small><strong>92%</strong><em><b/> Team is active</em></div>
          </div>
          <div className="auth-preview-lower"><div className="auth-preview-activity"><small>TEAM ACTIVITY</small><div className="auth-preview-bars"><i/><i/><i/><i/><i/><i/><i/><i/><i/><i/><i/><i/></div><div className="auth-preview-days"><span>MON</span><span>TUE</span><span>WED</span><span>THU</span><span>FRI</span><span>SAT</span></div></div><div className="auth-preview-ring"><span>92<small>%</small></span></div></div>
          <div className="auth-preview-foot"><span><i/> All systems operational</span><small>UPDATED JUST NOW</small></div>
        </div>
      </div>
      <div className="auth-showcase-bottom"><span className="auth-showcase-orbit" aria-hidden="true"/><span>PEOPLE, MOVING FORWARD.</span><small>SECURE · CONNECTED · HUMAN</small></div>
    </aside><section className="auth-card">
    <Brand/><span className="auth-kicker">NEXORA WORKFORCE</span>
    <h1>{mode === "invite" || mode === "join" ? "Join your team." : mode === "signup" ? "Create your workspace." : "Welcome back."}</h1>
    <p>{mode === "join" ? (joinOrganization ? "Request employee access to " + joinOrganization + ". HR approval is required before you can sign in." : "Use the organisation join link provided by your HR team.") : mode === "invite" ? "Create your employee account to join your organization’s Nexora workspace." : mode === "signup" ? "Create your account and your organization's private HR workspace." : "Sign in to continue to your people and operations."}</p>
    <div className="auth-benefits"><span><ShieldCheck size={15}/> Private organization data</span><span><Users size={15}/> People-first workforce tools</span></div>
    {error && <div className="auth-message error" role="alert">{error}</div>}
    {joinMessage && mode === "join" && <div className="auth-message success" role="status">{joinMessage}</div>}
    <form onSubmit={submit}>
      {mode !== "signin" && <>
        <label>Full name<input value={name} onChange={e=>setName(e.target.value)} autoComplete="name" placeholder="Your full name" required minLength={2}/></label>
        {mode === "signup" && <label>Organization name<input value={organizationName} onChange={e=>setOrganizationName(e.target.value)} placeholder="e.g. Acme Technologies" required minLength={2} maxLength={120}/></label>}
        {mode === "join" && <label>Organisation join code<input value={joinCode} onChange={e=>setJoinCode(e.target.value)} placeholder="Enter the code from your HR team" required minLength={16}/></label>}
      </>}
      {mode !== "invite" && <label>Email address<input value={email} onChange={e=>setEmail(e.target.value)} type="email" autoComplete="email" placeholder="you@company.com" required/></label>}
      <label>Password<span className="password-wrap"><input value={password} onChange={e=>setPassword(e.target.value)} type={showPassword?"text":"password"} autoComplete={mode!=="signin"?"new-password":"current-password"} placeholder={mode==="join"?"Use your existing password or create one":"At least 10 characters"} required minLength={mode!=="signin"?10:1}/><button type="button" aria-label={showPassword?"Hide password":"Show password"} onClick={()=>setShowPassword(!showPassword)}>{showPassword?<EyeOff size={16}/>:<Eye size={16}/>}</button></span>{mode === "signin" && <button className="auth-forgot" type="button" onClick={async()=>{const resetEmail=window.prompt("Enter the email address on your Nexora account");if(!resetEmail)return;setError("");try{const result=await apiRequest<{message:string}>("/api/auth/password-reset/request",{method:"POST",body:JSON.stringify({email:resetEmail.trim()})});window.alert(result.message);}catch(cause){setError(cause instanceof Error?cause.message:"Could not request a password reset.");}}}>Forgot password?</button>}</label>
      <button className="auth-submit" type="submit" disabled={busy || (mode === "join" && (!joinCode.trim() || joinChecking || !!joinMessage))}>{busy?<LoaderCircle size={17} className="spin"/>:<ArrowRight size={17}/>}<span>{busy?"Please wait…":mode==="invite"?"Create employee account":mode==="join"?"Request employee access":mode==="signup"?"Create account & workspace":"Sign in securely"}</span></button>
    </form>
    {mode === "signin" && <div className="auth-entry-actions">
      <button type="button" onClick={()=>{setError("");setMode("signup")}}><strong>Create an account</strong><small>Start a new workspace</small></button>
      <button type="button" onClick={()=>{setError("");setMode("join")}}><strong>Join an organisation</strong><small>Use your workplace invite</small></button>
    </div>}
    {mode !== "invite" && mode !== "join" && mode !== "signin" && <div className="auth-switch">Already have an account? <button onClick={()=>{setError("");setMode("signin")}}>Sign in</button></div>}
    {mode === "join" && <div className="auth-switch">Already have a Nexora account? <button onClick={()=>{setError("");setMode("signin")}}>Sign in instead</button></div>}
    {mode === "invite" && <div className="auth-switch">Already have a Nexora account? <button onClick={()=>{setError("");setMode("signin")}}>Sign in to accept this invitation</button></div>}
    {mode === "invite" && <div className="auth-foot"><ShieldCheck size={14}/> Invitation links are single-use and expire after 7 days.</div>}
    {mode === "join" && <div className="auth-foot"><ShieldCheck size={14}/> Work email verification and HR approval are required. Use your existing Nexora password if you already have an account.</div>}
    <a className="auth-channel-link" href="https://whatsapp.com/channel/0029VbDkxZqCHDyeqVUgsE1q" target="_blank" rel="noopener noreferrer"><MessageCircle size={16}/><span><strong>Join Nexora on WhatsApp</strong><small>Join our official channel for product news, launches and service updates</small></span><ArrowRight size={15}/></a>
    <div className="auth-foot"><ShieldCheck size={14}/> Organization ownership is assigned by the server.</div>
  </section></main>;
}


function PasswordResetScreen({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setMessage("");
    if (!token) { setError("This reset link is missing its token. Request a new link."); return; }
    if (password !== confirmPassword) { setError("The passwords do not match."); return; }
    setBusy(true);
    try { const result = await apiRequest<{message:string}>("/api/auth/password-reset/confirm",{method:"POST",body:JSON.stringify({token,password})}); setMessage(result.message); }
    catch(cause) { setError(cause instanceof Error?cause.message:"The password could not be changed."); }
    finally { setBusy(false); }
  }
  return <main className="auth-screen"><section className="auth-card"><Brand/><span className="auth-kicker">ACCOUNT SECURITY</span><h1>Choose a new password.</h1><p>Use at least 10 characters. Changing your password signs out other active sessions.</p>
    {error && <div className="auth-message error" role="alert">{error}</div>}{message && <div className="auth-message success" role="status">{message}</div>}
    {!message && <form onSubmit={submit}><label>New password<input type="password" value={password} onChange={event=>setPassword(event.target.value)} autoComplete="new-password" minLength={10} maxLength={128} required/></label><label>Confirm new password<input type="password" value={confirmPassword} onChange={event=>setConfirmPassword(event.target.value)} autoComplete="new-password" minLength={10} maxLength={128} required/></label><button className="auth-submit" type="submit" disabled={busy || !token}>{busy?<LoaderCircle size={17} className="spin"/>:<ShieldCheck size={17}/>}<span>{busy?"Updating password…":"Update password"}</span></button></form>}
    {message && <button className="auth-submit" onClick={()=>window.location.assign("/")}>Return to sign in</button>}
  </section></main>;
}

function Brand() { return <div className="auth-brand"><img src={nexoraLogo} alt="Nexora Workforce" /></div>; }

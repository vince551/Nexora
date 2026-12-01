import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Activity, ArrowLeft, Building2, CheckCircle2, Eye, EyeOff, LoaderCircle, LogOut, Search, ShieldCheck, Users, UserRound, X, XCircle } from "lucide-react";
import nexoraLogo from "../logo.jpg";
import "./platform-original.css";
import PlatformModules from "./PlatformModules";
import { apiRequest, authRequest, refreshAccessToken, setAccessToken } from "./lib/api";

type User = { id: string; name: string; email: string };
type PlatformUser = { id: string; name: string; email: string; createdAt: string; isSuspended: boolean; suspendedAt: string | null; suspensionReason: string | null; isPlatformAdmin: boolean; membershipsCount: number; employeeLinksCount: number; memberships: Array<{ role: string; organization: { id: string; name: string; slug: string } }> };
type Overview = { metrics: { organizations: number; users: number; employees: number; activeSubscriptions: number }; plans: Array<{ id: string; code: string; name: string; isActive: boolean; monthlyPrice: string | null; yearlyPrice: string | null; maxEmployees: number | null; maxStorageMb: number | null; features: Record<string, unknown>; subscribers: number }>; recentOrganizations: Organization[] };
type Organization = { id: string; name: string; slug: string; createdAt: string; employees: number; members: number; plan: string; planCode: string | null; subscriptionStatus: string; isSuspended: boolean; suspendedAt: string | null; suspensionReason: string | null };
type LoginResponse = { accessToken: string; user: User };
type PlatformInvoice = { id: string; invoiceNumber: string; status: string; currency: string; total: string; issueDate: string; dueDate: string; organization: { id: string; name: string; slug: string }; payments: Array<{ id: string; amount: string; provider: string; providerReference: string | null; createdAt: string }> };

export default function PlatformPortal() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [platformUsers, setPlatformUsers] = useState<PlatformUser[]>([]);
  const [billingInvoices, setBillingInvoices] = useState<PlatformInvoice[]>([]);
  const [search, setSearch] = useState("");
  const [userSearch, setUserSearch] = useState("");
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  async function loadPortal() {
    const access = await apiRequest<{ isPlatformAdmin: boolean }>("/api/platform/me");
    if (!access.isPlatformAdmin) {
      setUser(null);
      setError("This account does not have Nexora platform administrator privileges.");
      return;
    }
    const [summary, customers, accounts] = await Promise.all([
      apiRequest<Overview>("/api/platform/overview"),
      apiRequest<{ organizations: Organization[] }>("/api/platform/organizations"),
      apiRequest<{ users: PlatformUser[] }>("/api/platform/users?limit=100"),
    ]);
    const billing = await apiRequest<{ invoices: PlatformInvoice[] }>("/api/platform/billing/invoices").catch(() => ({ invoices: [] }));
    setOverview(summary);
    setOrganizations(customers.organizations);
    setPlatformUsers(accounts.users);
    setBillingInvoices(billing.invoices);
  }

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const token = await refreshAccessToken();
        if (!token || !alive) return;
        const session = await apiRequest<{ user: User }>("/api/auth/me");
        if (!alive) return;
        setUser(session.user);
        await loadPortal();
      } catch (cause) {
        if (alive) {
          setAccessToken(null);
          setError(cause instanceof Error && !/authentication required|session expired/i.test(cause.message) ? cause.message : "");
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const session = await authRequest<LoginResponse>("/api/auth/login", { email: email.trim(), password });
      setAccessToken(session.accessToken);
      setUser(session.user);
      await loadPortal();
    } catch (cause) {
      setUser(null);
      setOverview(null);
      setOrganizations([]);
      setError(cause instanceof Error ? cause.message : "Sign in failed. Please try again.");
    } finally {
      setBusy(false);
      setPassword("");
    }
  }

  async function signOut() {
    try { await authRequest("/api/auth/logout"); } catch { /* Clear the local session even if the network is unavailable. */ }
    setAccessToken(null);
    setUser(null);
    setOverview(null);
    setOrganizations([]);
    setPlatformUsers([]);
    setBillingInvoices([]);
    setExpandedUserId(null);
    setError("");
  }

  const visibleOrganizations = organizations.filter(org => [org.name, org.slug, org.plan, org.subscriptionStatus, org.isSuspended ? "suspended" : "active"].some(value => value.toLowerCase().includes(search.toLowerCase())));
  const visibleUsers = platformUsers.filter(account => [account.name, account.email, ...account.memberships.map(m => m.organization.name), ...account.memberships.map(m => m.role)].some(value => value.toLowerCase().includes(userSearch.toLowerCase())));

  async function recordInvoicePayment(invoice: PlatformInvoice) {
    if (invoice.status === "PAID" || invoice.status === "VOID") return;
    const reference = window.prompt("Enter the verified M-Pesa / bank / card reference for " + invoice.invoiceNumber + ":");
    if (!reference) return;
    const amount = window.prompt("Confirm the exact payment amount in " + invoice.currency + ":", invoice.total);
    if (amount === null) return;
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) { setActionError("Enter a valid payment amount."); return; }
    const notes = window.prompt("Add a verification note (optional):") ?? "";
    setActionBusy(invoice.id); setActionError("");
    try {
      await apiRequest("/api/platform/billing/invoices/" + invoice.id + "/record-payment", {
        method: "POST", body: JSON.stringify({ providerReference: reference.trim(), amount: numericAmount, notes: notes.trim() }),
      });
      await loadPortal();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not record the payment."); }
    finally { setActionBusy(null); }
  }
  async function changeUserStatus(account: PlatformUser) {
    const suspend = !account.isSuspended;
    const reason = window.prompt(suspend ? `Reason for suspending ${account.name} (minimum 5 characters):` : `Reason for reactivating ${account.name} (minimum 5 characters):`);
    if (reason === null) return;
    if (reason.trim().length < 5) { setActionError("Please provide a reason of at least 5 characters."); return; }
    setActionBusy(account.id); setActionError("");
    try {
      await apiRequest(`/api/platform/users/${account.id}/status`, { method: "PATCH", body: JSON.stringify({ action: suspend ? "SUSPEND" : "REACTIVATE", reason: reason.trim() }) });
      await loadPortal();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not update user status."); }
    finally { setActionBusy(null); }
  }

  async function changeOrganizationStatus(org: Organization) {
    const suspend = !org.isSuspended;
    const reason = window.prompt(suspend ? `Reason for suspending ${org.name} (minimum 5 characters):` : `Reason for reactivating ${org.name} (minimum 5 characters):`);
    if (reason === null) return;
    if (reason.trim().length < 5) { setActionError("Please provide a reason of at least 5 characters."); return; }
    setActionBusy(org.id); setActionError("");
    try {
      await apiRequest(`/api/platform/organizations/${org.id}/status`, { method: "PATCH", body: JSON.stringify({ action: suspend ? "SUSPEND" : "REACTIVATE", reason: reason.trim() }) });
      await loadPortal();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not update organization status."); }
    finally { setActionBusy(null); }
  }

  if (loading) return <main className="platform-screen"><div className="platform-loading"><LoaderCircle className="spin" size={24}/> Checking secure platform session…</div></main>;

  if (!user || !overview) return <main className="platform-screen"><section className="platform-auth-card">
    <a className="platform-back" href="/"><ArrowLeft size={15}/> Back to Nexora</a>
    <div className="platform-brand"><img src={nexoraLogo} alt="Nexora"/><span>PLATFORM CONTROL</span></div>
    <div className="platform-shield"><ShieldCheck size={25}/></div>
    <p className="platform-eyebrow">RESTRICTED ADMINISTRATOR ACCESS</p>
    <h1>Platform sign in</h1>
    <p className="platform-muted">Sign in with your Nexora account. Access is granted only when the account has an active platform administrator record.</p>
    {error && <div className="platform-alert"><XCircle size={17}/><span>{error}</span></div>}
    <form onSubmit={signIn} className="platform-login-form">
      <label>Email address<input type="email" value={email} onChange={event=>setEmail(event.target.value)} autoComplete="username" placeholder="admin@example.com" required/></label>
      <label>Password<span className="platform-password"><input type={showPassword?"text":"password"} value={password} onChange={event=>setPassword(event.target.value)} autoComplete="current-password" placeholder="Enter your password" required/><button type="button" onClick={()=>setShowPassword(value=>!value)} aria-label={showPassword?"Hide password":"Show password"}>{showPassword?<EyeOff size={17}/>:<Eye size={17}/>}</button></span></label>
      <button className="platform-primary" type="submit" disabled={busy}>{busy?<LoaderCircle className="spin" size={17}/>:<ShieldCheck size={17}/>} {busy?"Verifying access…":"Sign in to platform"}</button>
    </form>
    <div className="platform-security-note"><CheckCircle2 size={15}/> Protected by Nexora platform-level authorization</div>
  </section></main>;

  return <main className="platform-console">
    <header className="platform-topbar"><a className="platform-brand compact" href="/"><img src={nexoraLogo} alt="Nexora"/><span>PLATFORM CONTROL</span></a><div className="platform-session"><span className="platform-session-dot"/><span>{user.name}</span><button onClick={()=>void signOut()}><LogOut size={16}/> Sign out</button></div></header>
    <div className="platform-content">
      <div className="platform-heading"><div><p className="platform-eyebrow">NEXORA / PLATFORM ADMINISTRATION</p><h1>Platform overview</h1><p className="platform-muted">A central view of customer workspaces and platform adoption.</p></div><span className="platform-admin-pill"><ShieldCheck size={15}/> Platform administrator</span></div>
      <section className="platform-metrics">
        <Metric icon={<Building2 size={19}/>} label="Organizations" value={overview.metrics.organizations}/>
        <Metric icon={<Users size={19}/>} label="Registered users" value={overview.metrics.users}/>
        <Metric icon={<UserRound size={19}/>} label="Employees" value={overview.metrics.employees}/>
        <Metric icon={<Activity size={19}/>} label="Active subscriptions" value={overview.metrics.activeSubscriptions}/>
      </section>
      <section className="platform-section"><div className="platform-section-head"><div><h2>Customer organizations</h2><p>Search and review registered Nexora workspaces.</p></div><label className="platform-search"><Search size={17}/><input value={search} onChange={event=>setSearch(event.target.value)} placeholder="Search organizations…"/>{search&&<button onClick={()=>setSearch("")} aria-label="Clear search"><X size={15}/></button>}</label></div>
        <>{actionError&&<div className="platform-alert platform-action-alert"><XCircle size={16}/><span>{actionError}</span></div>}<div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Organization</th><th>Members</th><th>Employees</th><th>Plan</th><th>Status</th><th>Action</th></tr></thead><tbody>{visibleOrganizations.map(org=><tr key={org.id}><td><strong>{org.name}</strong><small>{org.slug}</small>{org.isSuspended&&org.suspensionReason&&<small className="platform-suspension-reason">Reason: {org.suspensionReason}</small>}</td><td>{org.members}</td><td>{org.employees}</td><td>{org.plan}</td><td><span className={`platform-status ${org.isSuspended?"inactive":"active"}`}>{org.isSuspended?"Suspended":"Active"}</span><small>{org.subscriptionStatus.replace("_"," ")}</small></td><td><button className={`platform-org-action ${org.isSuspended?"reactivate":"suspend"}`} disabled={actionBusy===org.id} onClick={()=>void changeOrganizationStatus(org)}>{actionBusy===org.id?"Saving…":org.isSuspended?"Reactivate":"Suspend"}</button></td></tr>)}{!visibleOrganizations.length&&<tr><td colSpan={6} className="platform-empty">No organizations match your search.</td></tr>}</tbody></table></div></>
      </section>
      <section className="platform-section"><div className="platform-section-head"><div><h2>Platform users</h2><p>Review account access, workspace memberships and user status.</p></div><label className="platform-search"><Search size={17}/><input value={userSearch} onChange={event=>setUserSearch(event.target.value)} placeholder="Search users, email or workspace…"/>{userSearch&&<button onClick={()=>setUserSearch("")} aria-label="Clear user search"><X size={15}/></button>}</label></div>
        <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>User</th><th>Workspace memberships</th><th>Account type</th><th>Status</th><th>Joined</th><th>Actions</th></tr></thead><tbody>{visibleUsers.map(account=><Fragment key={account.id}><tr><td><strong>{account.name}</strong><small>{account.email}</small></td><td>{account.membershipsCount}<small>{account.memberships.slice(0,2).map(m=>m.organization.name).join(", ")}{account.membershipsCount>2?"…":""}</small></td><td><span className="platform-user-type">{account.isPlatformAdmin?"Platform admin":account.memberships.some(m=>m.role==="OWNER")?"Workspace owner":"Workspace member"}</span><small>{account.employeeLinksCount} employee link{account.employeeLinksCount===1?"":"s"}</small></td><td><span className={`platform-status ${account.isSuspended?"inactive":"active"}`}>{account.isSuspended?"Suspended":"Active"}</span>{account.isSuspended&&account.suspensionReason&&<small className="platform-suspension-reason">Reason: {account.suspensionReason}</small>}</td><td>{new Date(account.createdAt).toLocaleDateString()}</td><td><div className="platform-user-actions"><button className="platform-user-details" onClick={()=>setExpandedUserId(expandedUserId===account.id?null:account.id)}>{expandedUserId===account.id?"Hide":"Details"}</button><button className={`platform-org-action ${account.isSuspended?"reactivate":"suspend"}`} disabled={actionBusy===account.id||account.isPlatformAdmin} title={account.isPlatformAdmin?"Platform administrator accounts are protected":""} onClick={()=>void changeUserStatus(account)}>{actionBusy===account.id?"Saving…":account.isSuspended?"Reactivate":"Suspend"}</button></div></td></tr>{expandedUserId===account.id&&<tr key={account.id+"-details"}><td colSpan={6} className="platform-user-expanded"><strong>Workspace access</strong>{account.memberships.length?account.memberships.map(m=><span key={m.organization.id}>{m.organization.name} <em>{m.role.replace("_"," ")}</em></span>):<small>This account has no workspace memberships.</small>}</td></tr>}</Fragment>)}{!visibleUsers.length&&<tr><td colSpan={6} className="platform-empty">No users match your search.</td></tr>}</tbody></table></div>
      </section>
      <section className="platform-section"><div className="platform-section-head"><div><h2>Configured subscription plans</h2><p>Plan capacity, feature entitlements, pricing and current subscriber counts.</p></div></div><div className="platform-plan-grid">{overview.plans.map(plan=><article className="platform-plan" key={plan.id}><div><span className="platform-plan-code">{plan.code}</span><span className={`platform-status ${plan.isActive?"active":"inactive"}`}>{plan.isActive?"Active":"Inactive"}</span></div><h3>{plan.name}</h3><p>{plan.subscribers} workspace{plan.subscribers===1?"":"s"} assigned</p><p>{plan.maxEmployees===null?"Unlimited employees":`Up to ${plan.maxEmployees} employees`} · {plan.maxStorageMb===null?"Unlimited storage":plan.maxStorageMb>=1024?`${(plan.maxStorageMb/1024).toFixed(plan.maxStorageMb%1024?1:0)} GB storage`:`${plan.maxStorageMb} MB storage`}</p><div className="platform-prices"><strong>{plan.monthlyPrice===null?"Custom":`KES ${Number(plan.monthlyPrice).toLocaleString()}`}</strong><span>/ month</span></div>{plan.yearlyPrice!==null&&<p>KES {Number(plan.yearlyPrice).toLocaleString()} / year</p>}<small>{Object.entries(plan.features).filter(([key,value])=>["employeeSelfService","recruitment","shiftScheduling","timesheets","advancedAttendance","payroll","payslips","performance","documents","onboarding","offboarding","assets","auditLogs"].includes(key)&&(value===true||(typeof value==="string"&&value!=="none"))).length} available modules</small></article>)}</div></section>
      <section className="platform-section"><div className="platform-section-head"><div><h2>Billing & invoices</h2><p>Review customer invoices and record payments only after independently verifying the transaction.</p></div></div><div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Invoice</th><th>Customer</th><th>Issued / Due</th><th>Amount</th><th>Status</th><th>Payment</th></tr></thead><tbody>{billingInvoices.map(invoice=><tr key={invoice.id}><td><strong>{invoice.invoiceNumber}</strong><small>{invoice.payments.length} payment record{invoice.payments.length===1?"":"s"}</small></td><td><strong>{invoice.organization.name}</strong><small>{invoice.organization.slug}</small></td><td>{new Date(invoice.issueDate).toLocaleDateString()}<small>Due {new Date(invoice.dueDate).toLocaleDateString()}</small></td><td>{invoice.currency} {Number(invoice.total).toLocaleString("en-KE",{minimumFractionDigits:2})}</td><td><span className={"platform-status " + (invoice.status==="PAID"?"active":invoice.status==="VOID"?"inactive":"pending")}>{invoice.status}</span></td><td><button className="platform-org-action reactivate" disabled={actionBusy===invoice.id||invoice.status==="PAID"||invoice.status==="VOID"} onClick={()=>void recordInvoicePayment(invoice)}>{actionBusy===invoice.id?"Saving…":"Record verified payment"}</button></td></tr>)}{!billingInvoices.length&&<tr><td colSpan={6} className="platform-empty">No invoices have been generated yet.</td></tr>}</tbody></table></div></section>
      <PlatformModules />
      <footer className="platform-footer">Nexora Platform Control <span>•</span> Administrative actions are recorded and permission-checked by the API.</footer>
    </div>
  </main>;
}

function Metric({icon,label,value}:{icon:ReactNode;label:string;value:number}) {
  return <article className="platform-metric"><span className="platform-metric-icon">{icon}</span><span className="platform-metric-label">{label}</span><strong>{value.toLocaleString()}</strong></article>;
}

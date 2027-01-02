import { Fragment, lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { Activity, Building2, LogOut, Search, ShieldCheck, Users, UserRound, X, XCircle, CreditCard, LayoutDashboard, ReceiptText, Server, Menu } from "lucide-react";
import nexoraLogo from "../logo.jpg";
import "./platform-original.css";
const PlatformModules = lazy(() => import("./PlatformModules"));
import { CompanyIdentity, EmployeeIdentity } from "./Identity";
import { apiRequest, authRequest, refreshAccessToken, setAccessToken } from "./lib/api";
import PlatformAnnouncements from "./PlatformAnnouncements";

type User = { id: string; name: string; email: string; profileImageData?: string | null };
type PlatformUser = { id: string; name: string; email: string; profileImageData?: string | null; createdAt: string; isSuspended: boolean; suspendedAt: string | null; suspensionReason: string | null; isPlatformAdmin: boolean; membershipsCount: number; employeeLinksCount: number; memberships: Array<{ role: string; organization: { id: string; name: string; logoData?: string | null; slug: string } }> };
type Overview = { metrics: { organizations: number; users: number; employees: number; activeSubscriptions: number }; plans: Array<{ id: string; code: string; name: string; isActive: boolean; monthlyPrice: string | null; yearlyPrice: string | null; currency: string; maxEmployees: number | null; maxStorageMb: number | null; features: Record<string, unknown>; subscribers: number }>; recentOrganizations: Organization[] };
type Organization = { id: string; name: string; logoData?: string | null; slug: string; createdAt: string; employees: number; members: number; plan: string; planCode: string | null; subscriptionStatus: string; isSuspended: boolean; suspendedAt: string | null; suspensionReason: string | null };
type PlatformInvoice = { id: string; invoiceNumber: string; status: string; currency: string; total: string; issueDate: string; dueDate: string; billingSnapshot?: { legalName?: string; billingEmail?: string; billingPhone?: string }; organization: { id: string; name: string; logoData?: string | null; slug: string }; payments: Array<{ id: string; amount: string; provider: string; status: string; providerReference: string | null; metadata?: Record<string, unknown> | null; createdAt: string }> };
type Pagination = { page: number; limit: number; total: number; pages: number };
type VerificationRequest = { id: string; name: string; slug: string; verificationLegalName: string | null; verificationRegistrationNumber: string | null; verificationEvidenceUrl: string | null; verificationSubmittedAt: string | null };

export default function PlatformPortal() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState("");
  const [retryCount, setRetryCount] = useState(0);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [verificationRequests, setVerificationRequests] = useState<VerificationRequest[]>([]);
  const [platformUsers, setPlatformUsers] = useState<PlatformUser[]>([]);
  const [billingInvoices, setBillingInvoices] = useState<PlatformInvoice[]>([]);
  const [paymentAlertId, setPaymentAlertId] = useState<string | null>(null);
  const [dismissedPaymentIds, setDismissedPaymentIds] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [userSearch, setUserSearch] = useState("");
  const [organizationPage, setOrganizationPage] = useState(1);
  const [userPage, setUserPage] = useState(1);
  const [organizationPagination, setOrganizationPagination] = useState<Pagination>({ page: 1, limit: 25, total: 0, pages: 1 });
  const [userPagination, setUserPagination] = useState<Pagination>({ page: 1, limit: 25, total: 0, pages: 1 });
  const [directoryLoading, setDirectoryLoading] = useState(true);
  const [directoryRefresh, setDirectoryRefresh] = useState(0);
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [planDrafts, setPlanDrafts] = useState<Record<string, { monthlyPrice: string; yearlyPrice: string }>>({});
  const [activePage, setActivePage] = useState("overview");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  function navigatePage(page: string) { setActivePage(page); setMobileNavOpen(false); window.scrollTo({ top: 0, behavior: "instant" }); }

  async function publishPlanPricing(plan: Overview["plans"][number]) {
    const draft = planDrafts[plan.id] ?? { monthlyPrice: plan.monthlyPrice ?? "", yearlyPrice: plan.yearlyPrice ?? "" };
    const monthlyPrice = draft.monthlyPrice.trim() === "" ? null : Number(draft.monthlyPrice);
    const yearlyPrice = draft.yearlyPrice.trim() === "" ? null : Number(draft.yearlyPrice);
    if ((monthlyPrice !== null && (!Number.isFinite(monthlyPrice) || monthlyPrice < 0)) ||
        (yearlyPrice !== null && (!Number.isFinite(yearlyPrice) || yearlyPrice < 0))) {
      setActionError("Enter valid non-negative monthly and yearly prices.");
      return;
    }
    setActionBusy("plan:" + plan.id);
    setActionError("");
    try {
      await apiRequest("/api/platform/plans/" + plan.id, {
        method: "PATCH",
        body: JSON.stringify({ monthlyPrice, yearlyPrice, reason: "Published subscription plan pricing from platform administration." }),
      });
      await loadPortal();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Plan pricing could not be published.");
    } finally {
      setActionBusy(null);
    }
  }

  async function loadPortal() {
    const access = await apiRequest<{ isPlatformAdmin: boolean }>("/api/platform/me");
    if (!access.isPlatformAdmin) {
      // Keep the platform console restricted to the designated admin account.
      setBootError("This account does not currently have platform administrator access.");
      return;
    }
    const [summary, billing] = await Promise.all([
      apiRequest<Overview>("/api/platform/overview"),
      apiRequest<{ invoices: PlatformInvoice[] }>("/api/platform/billing/invoices").catch(() => ({ invoices: [] })),
    ]);
    setOverview(summary);
    setPlanDrafts(Object.fromEntries(summary.plans.map(plan => [plan.id, { monthlyPrice: plan.monthlyPrice ?? "", yearlyPrice: plan.yearlyPrice ?? "" }])));
    setBillingInvoices(billing.invoices);
  }

  useEffect(() => {
    if (!user) return;
    const refresh = window.setInterval(() => { void loadPortal().catch(() => undefined); }, 30000);
    return () => window.clearInterval(refresh);
  }, [user]);

  useEffect(() => {
    if (!user || !["organizations", "users"].includes(activePage)) return;
    let alive = true;
    setDirectoryLoading(true);
    if (activePage === "organizations") {
      apiRequest<{ organizations: VerificationRequest[] }>("/api/platform/organization-verifications").then(result => setVerificationRequests(result.organizations)).catch(cause => setActionError(cause instanceof Error ? cause.message : "Could not load verification requests."));
    }
    const organizationQuery = new URLSearchParams({ page: String(organizationPage), limit: "25", search });
    const userQuery = new URLSearchParams({ page: String(userPage), limit: "25", search: userSearch });
    Promise.all([
      apiRequest<{ organizations: Organization[]; pagination: Pagination }>(`/api/platform/organizations?${organizationQuery}`),
      apiRequest<{ users: PlatformUser[]; pagination: Pagination }>(`/api/platform/users?${userQuery}`),
    ]).then(([customers, accounts]) => {
      if (!alive) return;
      setOrganizations(customers.organizations);
      setOrganizationPagination(customers.pagination);
      setPlatformUsers(accounts.users);
      setUserPagination(accounts.pagination);
      setExpandedUserId(null);
    }).catch(cause => {
      if (alive) setActionError(cause instanceof Error ? cause.message : "Could not load platform directories.");
    }).finally(() => {
      if (alive) setDirectoryLoading(false);
    });
    return () => { alive = false; };
  }, [user, activePage, organizationPage, userPage, search, userSearch, directoryRefresh]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const token = await refreshAccessToken();
        if (!alive) return;
        if (!token) {
          setBootError("Your admin session could not be restored. Please sign in again.");
          return;
        }
        const session = await apiRequest<{ user: User }>("/api/auth/me");
        if (!alive) return;
        setUser(session.user);
        await loadPortal();
      } catch (cause) {
        if (alive) setBootError(cause instanceof Error ? cause.message : "Nexora could not prepare the admin workspace.");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [retryCount]);

  async function signOut() {
    try { await authRequest("/api/auth/logout"); } catch { /* Clear the local session even if the network is unavailable. */ }
    setAccessToken(null);
    setUser(null);
    setOverview(null);
    setOrganizations([]);
    setPlatformUsers([]);
    setBillingInvoices([]);
    setExpandedUserId(null);
  }

  const visibleOrganizations = organizations;
  const visibleUsers = platformUsers;
  const pendingManualInvoices = billingInvoices
    .filter(invoice => invoice.payments.some(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA"))
    .sort((a, b) => {
      const aDate = a.payments.find(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA")?.createdAt ?? "";
      const bDate = b.payments.find(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA")?.createdAt ?? "";
      return bDate.localeCompare(aDate);
    });

  useEffect(() => {
    const activeIds = new Set(pendingManualInvoices.map(invoice => invoice.id));
    if (paymentAlertId && !activeIds.has(paymentAlertId)) setPaymentAlertId(null);
    if (!paymentAlertId) {
      const next = pendingManualInvoices.find(invoice => !dismissedPaymentIds.includes(invoice.id));
      if (next) setPaymentAlertId(next.id);
    }
  }, [billingInvoices, dismissedPaymentIds, paymentAlertId]);

  async function recordInvoicePayment(invoice: PlatformInvoice) {
    if (invoice.status === "PAID" || invoice.status === "VOID") return;
    const submission = invoice.payments.find(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA");
    const reference = submission?.providerReference ?? window.prompt("Enter the independently verified M-Pesa / bank / card reference for " + invoice.invoiceNumber + ":");
    if (!reference) return;
    const amount = window.prompt("Confirm the exact amount actually received in " + invoice.currency + ":", invoice.total);
    if (amount === null) return;
    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) { setActionError("Enter a valid payment amount."); return; }
    const notes = window.prompt("Add a verification note (optional):", submission ? "Verified against the M-Pesa transaction on the receiving phone." : "") ?? "";
    setActionBusy(invoice.id); setActionError("");
    try {
      await apiRequest("/api/platform/billing/invoices/" + invoice.id + "/record-payment", {
        method: "POST", body: JSON.stringify({ providerReference: reference.trim(), amount: numericAmount, notes: notes.trim() }),
      });
      await loadPortal();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not record the payment."); }
    finally { setActionBusy(null); }
  }

  async function rejectInvoicePayment(invoice: PlatformInvoice) {
    const submission = invoice.payments.find(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA");
    if (!submission?.providerReference) return;
    const reason = window.prompt("Reason for rejecting M-Pesa reference " + submission.providerReference + ":");
    if (reason === null) return;
    if (reason.trim().length < 5) { setActionError("Provide a rejection reason of at least 5 characters."); return; }
    setActionBusy(invoice.id); setActionError("");
    try {
      await apiRequest("/api/platform/billing/invoices/" + invoice.id + "/reject-payment", {
        method: "POST", body: JSON.stringify({ providerReference: submission.providerReference, reason: reason.trim() }),
      });
      await loadPortal();
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not reject the payment submission."); }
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
      setDirectoryRefresh(value => value + 1);
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not update user status."); }
    finally { setActionBusy(null); }
  }

  async function reviewOrganizationVerification(request: VerificationRequest, decision: "VERIFIED" | "REJECTED") {
    const note = window.prompt(decision === "VERIFIED" ? "Add a verification note confirming what was checked:" : "Explain why this verification request is being rejected:");
    if (note === null) return;
    if (note.trim().length < 5) { setActionError("Provide a review note of at least 5 characters."); return; }
    setActionBusy("verification:" + request.id); setActionError("");
    try {
      await apiRequest("/api/platform/organization-verifications/" + request.id, { method: "PATCH", body: JSON.stringify({ decision, note: note.trim() }) });
      setVerificationRequests(current => current.filter(item => item.id !== request.id));
      setDirectoryRefresh(value => value + 1);
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Verification decision could not be saved."); }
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
      setDirectoryRefresh(value => value + 1);
    } catch (cause) { setActionError(cause instanceof Error ? cause.message : "Could not update organization status."); }
    finally { setActionBusy(null); }
  }

  if (loading) return <main className="nexora-boot-screen" aria-label="Loading Nexora"><div className="nexora-boot-content"><div className="nexora-boot-logo-wrap" role="img" aria-label="Nexora"><span className="nexora-boot-ring" aria-hidden="true" /><span className="nexora-boot-wordmark">NEXORA</span></div><p className="nexora-boot-slogan">People, moving forward.</p><div className="nexora-boot-progress" aria-hidden="true"><span /></div><small>Preparing your admin workspace…</small></div></main>;
  if (bootError || !user || !overview) return <main className="nexora-boot-screen" aria-label="Admin workspace unavailable"><section className="nexora-boot-content" role="alert"><div className="nexora-boot-logo-wrap" role="img" aria-label="Nexora"><span className="nexora-boot-wordmark">NEXORA</span></div><p className="nexora-boot-slogan">People, moving forward.</p><h2>We couldn’t open Platform Control</h2><p>{bootError || "The platform workspace did not return the information needed to continue."}</p><button type="button" className="auth-submit" onClick={() => { setBootError(""); setLoading(true); setRetryCount(value => value + 1); }}>Try again</button><a className="auth-switch" href="/">Return to sign in</a></section></main>;

  return <main className="platform-console">
    <header className="platform-topbar"><button type="button" className="platform-mobile-menu" aria-label="Open platform navigation" aria-expanded={mobileNavOpen} onClick={()=>setMobileNavOpen(true)}><Menu size={20}/></button><a className="platform-brand compact" href="/"><img src={nexoraLogo} alt="Nexora"/><span>PLATFORM CONTROL</span></a><div className="platform-session"><span className="platform-session-dot"/><EmployeeIdentity employee={user} subtitle={user.email} size="sm" /><button onClick={()=>void signOut()}><LogOut size={16}/> Sign out</button></div></header>
    <div className="platform-content">
      <div className="platform-heading" id="platform-overview"><div><p className="platform-eyebrow">NEXORA / PLATFORM ADMINISTRATION</p><h1>{({overview:"Platform overview",organizations:"Organizations",users:"Platform users",announcements:"Announcements",plans:"Subscription plans",billing:"Billing & invoices",subscriptions:"Subscription management",analytics:"Platform analytics",health:"System health",audit:"Platform audit trail"} as Record<string,string>)[activePage]}</h1><p className="platform-muted">{({overview:"A central view of customer workspaces and platform adoption.",organizations:"Review and manage customer workspaces.",users:"Manage platform accounts and access.",announcements:"Send and track platform-wide or targeted announcements.",plans:"Review plan capacity, pricing and entitlements.",billing:"Review invoices and verified customer payments.",subscriptions:"Manage subscription lifecycle and plan assignments.",analytics:"Monitor platform growth and subscription distribution.",health:"Review live API, database and process checks.",audit:"Review recorded administrative activity."} as Record<string,string>)[activePage]}</p></div><span className="platform-admin-pill"><ShieldCheck size={15}/> Platform administrator</span></div>
      {mobileNavOpen&&<button type="button" className="platform-nav-scrim" aria-label="Close navigation" onClick={()=>setMobileNavOpen(false)}/>}
      <nav className={`platform-nav ${mobileNavOpen?"mobile-open":""}`} aria-label="Platform administration pages">
        <span className="platform-nav-label">WORKSPACE</span>
        <button type="button" className={activePage==="overview"?"active":""} aria-current={activePage==="overview"?"page":undefined} onClick={()=>navigatePage("overview")}><LayoutDashboard size={16}/> Overview</button>
        <span className="platform-nav-label">MANAGEMENT</span>
        <button type="button" className={activePage==="organizations"?"active":""} aria-current={activePage==="organizations"?"page":undefined} onClick={()=>navigatePage("organizations")}><Building2 size={16}/> Organizations</button>
        <button type="button" className={activePage==="users"?"active":""} aria-current={activePage==="users"?"page":undefined} onClick={()=>navigatePage("users")}><Users size={16}/> Users</button>
        <button type="button" className={activePage==="announcements"?"active":""} aria-current={activePage==="announcements"?"page":undefined} onClick={()=>navigatePage("announcements")}><Activity size={16}/> Announcements</button>
        <button type="button" className={activePage==="plans"?"active":""} aria-current={activePage==="plans"?"page":undefined} onClick={()=>navigatePage("plans")}><CreditCard size={16}/> Plans</button>
        <button type="button" className={activePage==="billing"?"active":""} aria-current={activePage==="billing"?"page":undefined} onClick={()=>navigatePage("billing")}><ReceiptText size={16}/> Billing</button>
        <span className="platform-nav-label">INSIGHTS & SYSTEM</span>
        <button type="button" className={activePage==="subscriptions"?"active":""} aria-current={activePage==="subscriptions"?"page":undefined} onClick={()=>navigatePage("subscriptions")}><CreditCard size={16}/> Subscriptions</button>
        <button type="button" className={activePage==="analytics"?"active":""} aria-current={activePage==="analytics"?"page":undefined} onClick={()=>navigatePage("analytics")}><Activity size={16}/> Analytics</button>
        <button type="button" className={activePage==="health"?"active":""} aria-current={activePage==="health"?"page":undefined} onClick={()=>navigatePage("health")}><Server size={16}/> System health</button>
        <button type="button" className={activePage==="audit"?"active":""} aria-current={activePage==="audit"?"page":undefined} onClick={()=>navigatePage("audit")}><ShieldCheck size={16}/> Audit trail</button>
      </nav>
      {activePage === "overview" && <section className="platform-metrics">
        <Metric icon={<Building2 size={19}/>} label="Organizations" value={overview.metrics.organizations}/>
        <Metric icon={<Users size={19}/>} label="Registered users" value={overview.metrics.users}/>
        <Metric icon={<UserRound size={19}/>} label="Employees" value={overview.metrics.employees}/>
        <Metric icon={<Activity size={19}/>} label="Active subscriptions" value={overview.metrics.activeSubscriptions}/>
      </section>}
      {activePage === "organizations" && <>
      <section className="platform-section" id="platform-verification-requests">
        <div className="platform-section-head"><div><h2>Employer verification requests</h2><p>Review legal identity and supporting evidence before awarding a public trust badge.</p></div><span className="platform-admin-pill">{verificationRequests.length} pending</span></div>
        <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Organisation</th><th>Registered legal name</th><th>Registration no.</th><th>Evidence</th><th>Submitted</th><th>Decision</th></tr></thead><tbody>
          {verificationRequests.map(request=><tr key={request.id}><td><CompanyIdentity name={request.name} subtitle={request.slug}/></td><td>{request.verificationLegalName || "—"}</td><td>{request.verificationRegistrationNumber || "—"}</td><td>{request.verificationEvidenceUrl ? <a href={request.verificationEvidenceUrl} target="_blank" rel="noreferrer">Review evidence ↗</a> : "—"}</td><td>{request.verificationSubmittedAt ? new Date(request.verificationSubmittedAt).toLocaleDateString() : "—"}</td><td><div className="platform-user-actions"><button className="platform-org-action reactivate" disabled={actionBusy==="verification:"+request.id} onClick={()=>void reviewOrganizationVerification(request,"VERIFIED")}>Verify</button><button className="platform-org-action suspend" disabled={actionBusy==="verification:"+request.id} onClick={()=>void reviewOrganizationVerification(request,"REJECTED")}>Reject</button></div></td></tr>)}
          {!verificationRequests.length&&<tr><td colSpan={6} className="platform-empty">No employer verification requests are waiting for review.</td></tr>}
        </tbody></table></div>
      </section>
      <section className="platform-section" id="platform-organizations"><div className="platform-section-head"><div><h2>Customer organizations</h2><p>Search and review registered Nexora workspaces.</p></div><label className="platform-search"><Search size={17}/><input value={search} onChange={event=>{setSearch(event.target.value);setOrganizationPage(1)}} placeholder="Search all organizations…"/>{search&&<button onClick={()=>{setSearch("");setOrganizationPage(1)}} aria-label="Clear search"><X size={15}/></button>}</label></div>
        <>{actionError&&<div className="platform-alert platform-action-alert"><XCircle size={16}/><span>{actionError}</span></div>}<div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Organization</th><th>Members</th><th>Employees</th><th>Plan</th><th>Status</th><th>Action</th></tr></thead><tbody>{visibleOrganizations.map(org=><tr key={org.id}><td><CompanyIdentity name={org.name} logoData={org.logoData} subtitle={org.slug} />{org.isSuspended&&org.suspensionReason&&<small className="platform-suspension-reason">Reason: {org.suspensionReason}</small>}</td><td>{org.members}</td><td>{org.employees}</td><td>{org.plan}</td><td><span className={`platform-status ${org.isSuspended?"inactive":"active"}`}>{org.isSuspended?"Suspended":"Active"}</span><small>{org.subscriptionStatus.replace("_"," ")}</small></td><td><button className={`platform-org-action ${org.isSuspended?"reactivate":"suspend"}`} disabled={actionBusy===org.id} onClick={()=>void changeOrganizationStatus(org)}>{actionBusy===org.id?"Saving…":org.isSuspended?"Reactivate":"Suspend"}</button></td></tr>)}{!visibleOrganizations.length&&<tr><td colSpan={6} className="platform-empty">No organizations match your search.</td></tr>}</tbody></table></div>
        <div className="platform-pagination"><span>{directoryLoading?"Loading organizations…":`Showing ${organizations.length?((organizationPage-1)*organizationPagination.limit+1):0}–${Math.min(organizationPage*organizationPagination.limit,organizationPagination.total)} of ${organizationPagination.total} organizations`}</span><div><button type="button" disabled={directoryLoading||organizationPage<=1} onClick={()=>setOrganizationPage(page=>Math.max(1,page-1))}>Previous</button><strong>Page {organizationPagination.page} of {organizationPagination.pages}</strong><button type="button" disabled={directoryLoading||organizationPage>=organizationPagination.pages} onClick={()=>setOrganizationPage(page=>Math.min(organizationPagination.pages,page+1))}>Next</button></div></div></>
      </section>
      </>}
      {activePage === "users" && <>
      <section className="platform-section" id="platform-users"><div className="platform-section-head"><div><h2>Platform users</h2><p>Review account access, workspace memberships and user status.</p></div><label className="platform-search"><Search size={17}/><input value={userSearch} onChange={event=>{setUserSearch(event.target.value);setUserPage(1)}} placeholder="Search all users, email or workspace…"/>{userSearch&&<button onClick={()=>{setUserSearch("");setUserPage(1)}} aria-label="Clear user search"><X size={15}/></button>}</label></div>
        <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>User</th><th>Contact email</th><th>Workspace memberships</th><th>Account type</th><th>Status</th><th>Joined</th><th>Actions</th></tr></thead><tbody>{visibleUsers.map(account=><Fragment key={account.id}><tr><td><EmployeeIdentity employee={{name:account.name,profileImageData:account.profileImageData}} onClick={()=>setExpandedUserId(expandedUserId===account.id?null:account.id)} size="sm" /></td><td><a href={"mailto:"+account.email}>{account.email}</a></td><td>{account.membershipsCount}<div className="platform-membership-list">{account.memberships.slice(0,2).map(m=><CompanyIdentity key={m.organization.id} name={m.organization.name} logoData={m.organization.logoData} subtitle={m.role.replace("_"," ")} />)}{account.membershipsCount>2&&<small>+{account.membershipsCount-2} more</small>}</div></td><td><span className="platform-user-type">{account.isPlatformAdmin?"Platform admin":account.memberships.some(m=>m.role==="OWNER")?"Workspace owner":"Workspace member"}</span><small>{account.employeeLinksCount} employee link{account.employeeLinksCount===1?"":"s"}</small></td><td><span className={`platform-status ${account.isSuspended?"inactive":"active"}`}>{account.isSuspended?"Suspended":"Active"}</span>{account.isSuspended&&account.suspensionReason&&<small className="platform-suspension-reason">Reason: {account.suspensionReason}</small>}</td><td>{new Date(account.createdAt).toLocaleDateString()}</td><td><div className="platform-user-actions"><button className="platform-user-details" onClick={()=>setExpandedUserId(expandedUserId===account.id?null:account.id)}>{expandedUserId===account.id?"Hide":"Details"}</button><button className={`platform-org-action ${account.isSuspended?"reactivate":"suspend"}`} disabled={actionBusy===account.id||account.isPlatformAdmin} title={account.isPlatformAdmin?"Platform administrator accounts are protected":""} onClick={()=>void changeUserStatus(account)}>{actionBusy===account.id?"Saving…":account.isSuspended?"Reactivate":"Suspend"}</button></div></td></tr>{expandedUserId===account.id&&<tr key={account.id+"-details"}><td colSpan={7} className="platform-user-expanded"><strong>Workspace access</strong>{account.memberships.length?account.memberships.map(m=><span key={m.organization.id}><CompanyIdentity name={m.organization.name} logoData={m.organization.logoData} subtitle={m.role.replace("_"," ")} /></span>):<small>This account has no workspace memberships.</small>}</td></tr>}</Fragment>)}{!visibleUsers.length&&<tr><td colSpan={7} className="platform-empty">No users match your search.</td></tr>}</tbody></table></div>
        <div className="platform-pagination"><span>{directoryLoading?"Loading users…":`Showing ${platformUsers.length?((userPage-1)*userPagination.limit+1):0}–${Math.min(userPage*userPagination.limit,userPagination.total)} of ${userPagination.total} users`}</span><div><button type="button" disabled={directoryLoading||userPage<=1} onClick={()=>setUserPage(page=>Math.max(1,page-1))}>Previous</button><strong>Page {userPagination.page} of {userPagination.pages}</strong><button type="button" disabled={directoryLoading||userPage>=userPagination.pages} onClick={()=>setUserPage(page=>Math.min(userPagination.pages,page+1))}>Next</button></div></div>
      </section>
      </>}
      {activePage === "announcements" && <PlatformAnnouncements />}
      {activePage === "plans" && <>
      <section className="platform-section" id="platform-plans">
        <div className="platform-section-head"><div><h2>Subscription offers & pricing</h2><p>Edit the monthly and annual amounts, then publish them to the customer-facing plan catalogue.</p></div></div>
        {actionError&&<div className="platform-alert platform-action-alert"><XCircle size={16}/><span>{actionError}</span></div>}
        <div className="platform-plan-grid">{overview.plans.map(plan=>{
          const draft=planDrafts[plan.id]??{monthlyPrice:plan.monthlyPrice??"",yearlyPrice:plan.yearlyPrice??""};
          const busy=actionBusy==="plan:"+plan.id;
          const changed=draft.monthlyPrice!==(plan.monthlyPrice??"")||draft.yearlyPrice!==(plan.yearlyPrice??"");
          return <article className="platform-plan" key={plan.id}>
            <div><span className="platform-plan-code">{plan.code}</span><span className={`platform-status ${plan.isActive?"active":"inactive"}`}>{plan.isActive?"Published":"Inactive"}</span></div>
            <h3>{plan.name}</h3>
            <p>{plan.subscribers} workspace{plan.subscribers===1?"":"s"} currently assigned</p>
            <p>{plan.maxEmployees===null?"Unlimited employees":`Up to ${plan.maxEmployees} employees`} · {plan.maxStorageMb===null?"Unlimited storage":plan.maxStorageMb>=1024?`${(plan.maxStorageMb/1024).toFixed(plan.maxStorageMb%1024?1:0)} GB storage`:`${plan.maxStorageMb} MB storage`}</p>
            <div className="platform-plan-editor">
              <label>Monthly price ({plan.currency ?? "KES"})<input type="number" min="0" max="100000000" step="0.01" inputMode="decimal" value={draft.monthlyPrice} onChange={event=>setPlanDrafts(current=>({...current,[plan.id]:{...draft,monthlyPrice:event.target.value}}))} placeholder="Leave blank for custom pricing"/></label>
              <label>Yearly price ({plan.currency ?? "KES"})<input type="number" min="0" max="100000000" step="0.01" inputMode="decimal" value={draft.yearlyPrice} onChange={event=>setPlanDrafts(current=>({...current,[plan.id]:{...draft,yearlyPrice:event.target.value}}))} placeholder="Leave blank if unavailable"/></label>
              <button type="button" className="platform-org-action reactivate" disabled={busy||!changed} onClick={()=>void publishPlanPricing(plan)}>{busy?"Publishing…":"Publish offer"}</button>
            </div>
            <small>{Object.entries(plan.features).filter(([key,value])=>["employeeSelfService","recruitment","shiftScheduling","timesheets","advancedAttendance","payroll","payslips","performance","documents","onboarding","offboarding","assets","auditLogs"].includes(key)&&(value===true||(typeof value==="string"&&value!=="none"))).length} available modules · Existing invoices keep their issued amounts.</small>
          </article>;
        })}</div>
      </section>
      </>}
      {activePage === "billing" && <>
      <section className="platform-section" id="platform-billing">
        <div className="platform-section-head"><div><h2>Billing & invoices</h2><p>Review customer invoices and record payments only after independently verifying the transaction.</p></div><span className="platform-status pending">{pendingManualInvoices.length} awaiting verification</span></div>
        {actionError&&<div className="platform-alert platform-action-alert"><XCircle size={16}/><span>{actionError}</span></div>}
        <section className="platform-section" aria-label="Pending manual M-Pesa verification">
          <div className="platform-section-head"><div><h3>Manual M-Pesa verification queue</h3><p>Match each confirmation code against the receiving M-Pesa account before approving. A customer-submitted code alone is not proof of payment.</p></div></div>
          <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Invoice / Reference</th><th>Customer</th><th>Submitted</th><th>Amount to verify</th><th>Review</th></tr></thead><tbody>
            {pendingManualInvoices.map(invoice => { const submission = invoice.payments.find(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA"); return <tr key={"manual-"+invoice.id}>
              <td><strong>{invoice.invoiceNumber}</strong><small>{submission?.providerReference || "Reference missing"}</small></td>
              <td><CompanyIdentity name={invoice.organization.name} logoData={invoice.organization.logoData} subtitle={invoice.organization.slug}/></td>
              <td>{submission ? new Date(submission.createdAt).toLocaleString() : "—"}</td>
              <td>{invoice.currency} {Number(invoice.total).toLocaleString("en-KE",{minimumFractionDigits:2})}<small>Confirm exact amount received</small></td>
              <td><div className="platform-user-actions"><button className="platform-org-action reactivate" disabled={actionBusy===invoice.id||invoice.status==="PAID"||invoice.status==="VOID"} onClick={()=>void recordInvoicePayment(invoice)}>{actionBusy===invoice.id?"Saving…":"Verify & approve"}</button><button className="platform-org-action" disabled={actionBusy===invoice.id} onClick={()=>void rejectInvoicePayment(invoice)}>Reject</button></div></td>
            </tr>; })}
            {!pendingManualInvoices.length&&<tr><td colSpan={5} className="platform-empty">No customer M-Pesa submissions are waiting for review.</td></tr>}
          </tbody></table></div>
        </section>
        <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Invoice</th><th>Customer</th><th>Issued / Due</th><th>Amount</th><th>Status</th><th>Payment</th></tr></thead><tbody>{billingInvoices.map(invoice=><tr key={invoice.id}><td><strong>{invoice.invoiceNumber}</strong><small>{invoice.payments.length} payment record{invoice.payments.length===1?"":"s"}</small>{invoice.payments.slice(0,3).map(payment=><small key={payment.id}>{payment.provider} · {payment.status}: {payment.providerReference || (typeof payment.metadata?.api_ref==="string"?payment.metadata.api_ref:"Awaiting reference")}</small>)}</td><td><CompanyIdentity name={invoice.organization.name} logoData={invoice.organization.logoData} subtitle={invoice.organization.slug} /></td><td>{new Date(invoice.issueDate).toLocaleDateString()}<small>Due {new Date(invoice.dueDate).toLocaleDateString()}</small></td><td>{invoice.currency} {Number(invoice.total).toLocaleString("en-KE",{minimumFractionDigits:2})}</td><td><span className={"platform-status " + (invoice.status==="PAID"?"active":invoice.status==="VOID"?"inactive":"pending")}>{invoice.status}</span></td><td><div className="platform-user-actions"><button className="platform-org-action reactivate" disabled={actionBusy===invoice.id||invoice.status==="PAID"||invoice.status==="VOID"} onClick={()=>void recordInvoicePayment(invoice)}>{actionBusy===invoice.id?"Saving…":invoice.payments.some(payment=>payment.provider==="MANUAL"&&payment.status==="PENDING"&&payment.metadata?.provider==="MANUAL_MPESA")?"Verify submitted payment":"Record verified payment"}</button>{invoice.payments.some(payment=>payment.provider==="MANUAL"&&payment.status==="PENDING"&&payment.metadata?.provider==="MANUAL_MPESA")&&<button className="platform-org-action" disabled={actionBusy===invoice.id} onClick={()=>void rejectInvoicePayment(invoice)}>Reject submission</button>}</div></td></tr>)}{!billingInvoices.length&&<tr><td colSpan={6} className="platform-empty">No invoices have been generated yet.</td></tr>}</tbody></table></div></section>
      </>}
      {["subscriptions", "analytics", "health", "audit"].includes(activePage) && <Suspense fallback={<section className="platform-section"><p className="platform-muted">Loading administration module…</p></section>}><PlatformModules activePage={activePage} /></Suspense>}
      <footer className="platform-footer">Nexora Platform Control <span>•</span> Administrative actions are recorded and permission-checked by the API.</footer>
    </div>
    {paymentAlertId && (() => {
      const invoice = pendingManualInvoices.find(item => item.id === paymentAlertId);
      const submission = invoice?.payments.find(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA");
      if (!invoice || !submission) return null;
      const fullMessage = typeof submission.metadata?.fullMessage === "string" ? submission.metadata.fullMessage : "No full confirmation SMS was stored for this older submission.";
      return <div className="platform-payment-alert-wrap">
        <section className="platform-payment-alert" role="dialog" aria-modal="false" aria-labelledby="platform-payment-alert-title">
          <div className="platform-payment-alert-head"><span className="platform-payment-alert-kicker">NEW PAYMENT SUBMISSION</span><button type="button" aria-label="Review later" onClick={() => { setDismissedPaymentIds(ids => [...ids, invoice.id]); setPaymentAlertId(null); }}>×</button></div>
          <h2 id="platform-payment-alert-title">M-Pesa payment needs review</h2>
          <p><strong>{invoice.billingSnapshot?.legalName || invoice.organization.name}</strong> · {invoice.invoiceNumber}</p>
          <p className="platform-payment-alert-contact">{invoice.billingSnapshot?.billingEmail || "Billing email not provided"}{invoice.billingSnapshot?.billingPhone ? " · "+invoice.billingSnapshot.billingPhone : ""}</p>
          <div className="platform-payment-alert-facts"><span>Amount expected<strong>{invoice.currency} {Number(invoice.total).toLocaleString("en-KE",{minimumFractionDigits:2})}</strong></span><span>Transaction code<strong>{submission.providerReference || "Not extracted"}</strong></span><span>Submitted<strong>{new Date(submission.createdAt).toLocaleString()}</strong></span></div>
          <label>Customer's complete confirmation SMS<textarea readOnly rows={6} value={fullMessage}/></label>
          <p className="platform-payment-alert-note">This message is customer-submitted evidence only. Check the receiving M-Pesa account and confirm the amount actually arrived before approving.</p>
          <div className="platform-payment-alert-actions">
            <button type="button" onClick={() => { setDismissedPaymentIds(ids => [...ids, invoice.id]); setPaymentAlertId(null); }}>Review Later</button>
            <button type="button" className="reactivate" disabled={actionBusy===invoice.id || invoice.status==="PAID" || invoice.status==="VOID"} onClick={() => { void recordInvoicePayment(invoice); }}>Verify & Approve</button>
            <button type="button" className="reject" disabled={actionBusy===invoice.id} onClick={() => { void rejectInvoicePayment(invoice); }}>Reject</button>
          </div>
          <small>The pending item remains in the Billing verification queue when you close this alert.</small>
        </section>
      </div>;
    })()}
  </main>;
}

function Metric({icon,label,value}:{icon:ReactNode;label:string;value:number}) {
  return <article className="platform-metric"><span className="platform-metric-icon">{icon}</span><span className="platform-metric-label">{label}</span><strong>{value.toLocaleString()}</strong></article>;
}

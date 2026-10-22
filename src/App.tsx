import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, Bell, Building2, CalendarDays,
  ChevronDown, CircleHelp, Clock3, Command, Download, FileText,
  LayoutDashboard, LogOut, Menu, MoreHorizontal, Plus, Search, Settings2,
  ShieldCheck, Sparkles, Users, UserRoundPlus, WalletCards, X,
  CalendarCheck, TrendingUp
} from "lucide-react";
import {
  Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis,
  PieChart, Pie, Cell
} from "recharts";
import { onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, type User } from "firebase/auth";
import { addDoc, collection, doc, onSnapshot, query, serverTimestamp, where } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { auth, db, firebaseConfigured, functions } from "./lib/firebase";

type Employee = { id: string; fullName?: string; name?: string; email?: string; department?: string; jobTitle?: string; status?: string; employmentStatus?: string; avatarUrl?: string };
type Profile = { organizationId?: string; organizationName?: string; role?: string; displayName?: string };
const navItems = [
  { label: "Overview", icon: LayoutDashboard },
  { label: "Employees", icon: Users, count: "248" },
  { label: "Departments", icon: Building2 },
  { label: "Attendance", icon: CalendarCheck },
  { label: "Leave management", icon: CalendarDays, count: "8" },
  { label: "Performance", icon: TrendingUp },
  { label: "Payroll", icon: WalletCards },
];
const activitySeed = [
  { initials: "MC", name: "Maya Chen", role: "Product Designer", department: "Design", status: "Present", color: "violet" },
  { initials: "DK", name: "Daniel Kim", role: "Software Engineer", department: "Engineering", status: "Present", color: "blue" },
  { initials: "AP", name: "Aisha Patel", role: "People Partner", department: "People", status: "On leave", color: "peach" },
  { initials: "NW", name: "Noah Williams", role: "Account Executive", department: "Sales", status: "Remote", color: "green" },
];
const chartData = [
  { day: "Mon", people: 174 }, { day: "Tue", people: 190 }, { day: "Wed", people: 182 },
  { day: "Thu", people: 206 }, { day: "Fri", people: 198 }, { day: "Sat", people: 120 }, { day: "Sun", people: 92 },
];
const departmentData = [
  { name: "Engineering", value: 34, color: "#7775f7" },
  { name: "Operations", value: 28, color: "#43b9a5" },
  { name: "Sales", value: 22, color: "#f4b35e" },
  { name: "People & Culture", value: 16, color: "#f08eaa" },
];

function initials(name: string) { return name.split(/\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase(); }

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [active, setActive] = useState("Overview");
  const [search, setSearch] = useState("");
  const [mobileNav, setMobileNav] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [showEmployeeForm, setShowEmployeeForm] = useState(false);
  const [employeeForm, setEmployeeForm] = useState({ fullName: "", email: "", jobTitle: "", department: "" });
  const [authMode, setAuthMode] = useState<"login" | "register">("register");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [authError, setAuthError] = useState("");
  const [form, setForm] = useState({ name: "", organization: "", email: "", password: "" });

  useEffect(() => onAuthStateChanged(auth, setUser), []);
  useEffect(() => {
    if (!user) { setProfile(null); setEmployees([]); return; }
    // The profile is server-created and readable only by its authenticated owner.
    return onSnapshot(doc(db, "users", user.uid), (snap) => {
      setProfile(snap.exists() ? snap.data() as Profile : null);
    }, () => setNotice("Could not load your organization profile. Check Firebase configuration and rules."));
  }, [user]);
  useEffect(() => {
    if (!user || !profile?.organizationId) { setEmployees([]); return; }
    return onSnapshot(query(collection(db, "employees"), where("organizationId", "==", profile.organizationId)), (snap) => {
      setEmployees(snap.docs.map((item) => ({ id: item.id, ...item.data() } as Employee)));
    }, () => setNotice("Could not load employees. Check your Firebase rules and organization membership."));
  }, [user, profile?.organizationId]);

  const visibleEmployees = useMemo(() => {
    const q = search.toLowerCase().trim();
    if (!q) return employees;
    return employees.filter((e) => [e.fullName, e.name, e.email, e.department, e.jobTitle].some((v) => v?.toLowerCase().includes(q)));
  }, [employees, search]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault(); setBusy(true); setAuthError(""); setNotice("");
    try {
      if (!firebaseConfigured) throw new Error("Add your Firebase web configuration to the environment before signing in.");
      if (authMode === "login") {
        await signInWithEmailAndPassword(auth, form.email, form.password);
      } else {
        if (!form.name.trim() || !form.organization.trim()) throw new Error("Enter your name and organization name.");
        const credential = await createUserWithEmailAndPassword(auth, form.email, form.password);
        const createOrganization = httpsCallable(functions, "createOrganization");
        await createOrganization({ organizationName: form.organization.trim(), ownerName: form.name.trim() });
        setNotice("Your account is created. Your organization workspace is being prepared.");
        await credential.user.getIdToken(true);
      }
      setShowAuth(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Authentication failed.";
      setAuthError(message.replace("Firebase: ", "").replace(/\s*\(auth\/[^)]+\)\.?/g, ""));
    } finally { setBusy(false); }
  }

  async function handleLogout() { await signOut(auth); setNotice("You have signed out."); }

  async function saveEmployee(event: FormEvent) {
    event.preventDefault();
    if (!user || !profile?.organizationId) {
      setNotice("Create or sign in to your organization workspace before adding employees.");
      return;
    }
    setBusy(true);
    setAuthError("");
    try {
      await addDoc(collection(db, "employees"), {
        organizationId: profile.organizationId,
        fullName: employeeForm.fullName.trim(),
        email: employeeForm.email.trim().toLowerCase(),
        jobTitle: employeeForm.jobTitle.trim(),
        department: employeeForm.department.trim() || "Unassigned",
        status: "Active",
        employmentStatus: "Active",
        createdBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
      setEmployeeForm({ fullName: "", email: "", jobTitle: "", department: "" });
      setShowEmployeeForm(false);
      setNotice("Employee added to your organization.");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not add this employee.");
    } finally {
      setBusy(false);
    }
  }

  const isLive = Boolean(user && profile?.organizationId);
  const employeeCount = isLive ? employees.length : 248;
  const presentCount = isLive ? employees.filter((e) => e.status === "Present" || e.status === "present").length : 216;
  const displayName = profile?.displayName || user?.displayName || user?.email?.split("@")[0] || "Olivia";
  const orgName = profile?.organizationName || "Acme Studio";

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileNav ? "sidebar-open" : ""}`}>
        <a className="brand" href="#" onClick={(e) => { e.preventDefault(); setActive("Overview"); }}>
          <span className="brand-mark"><Command size={21} strokeWidth={2.5} /></span>
          <span className="brand-name">nexora<span>.</span><small>PEOPLE, MOVING FORWARD</small></span>
        </a>
        <button className="workspace-switcher" onClick={() => setNotice("Workspace switching will appear when you belong to multiple organizations.")}>
          <span className="workspace-icon"><Building2 size={17} /></span>
          <span className="workspace-copy"><strong>{orgName}</strong><small>{profile?.role || "Organization workspace"}</small></span>
          <ChevronDown size={15} />
        </button>
        <div className="nav-label">WORKSPACE</div>
        <nav className="main-nav">
          {navItems.map(({ label, icon: Icon, count }) => (
            <button key={label} className={`nav-item ${active === label ? "active" : ""}`} onClick={() => { setActive(label); setMobileNav(false); }}>
              <Icon size={18} strokeWidth={1.8} /><span>{label}</span>{count && <span className={`nav-count ${label === "Leave management" ? "count-highlight" : ""}`}>{count}</span>}
            </button>
          ))}
        </nav>
        <div className="nav-label tools-label">PREFERENCES</div>
        <button className={`nav-item ${active === "Settings" ? "active" : ""}`} onClick={() => setActive("Settings")}><Settings2 size={18} /><span>Settings</span></button>
        <button className="nav-item" onClick={() => setNotice("Help centre: support@nexora.app")}><CircleHelp size={18} /><span>Help & support</span><ArrowUpRight size={14} className="external-icon" /></button>
        <div className="sidebar-spacer" />
        <div className="upgrade-card">
          <span className="upgrade-icon"><Sparkles size={16} /></span>
          <strong>Make work flow.</strong>
          <p>Bring your whole team together in one workspace.</p>
          <button onClick={() => { setAuthMode("register"); setShowAuth(true); }}>Set up your workspace <ArrowUpRight size={14} /></button>
        </div>
        <div className="profile-row">
          <div className="profile-avatar">{initials(displayName)}</div>
          <div className="profile-copy"><strong>{displayName}</strong><small>{user?.email || "Organization Owner"}</small></div>
          {user ? <button className="icon-button small" aria-label="Sign out" onClick={handleLogout}><LogOut size={16} /></button> : <button className="icon-button small" aria-label="Sign in" onClick={() => { setAuthMode("login"); setShowAuth(true); }}><ArrowUpRight size={16} /></button>}
        </div>
      </aside>

      {mobileNav && <button className="mobile-scrim" aria-label="Close menu" onClick={() => setMobileNav(false)} />}
      <main className="main-area">
        <header className="topbar">
          <button className="mobile-menu icon-button" aria-label="Open navigation" onClick={() => setMobileNav(true)}><Menu size={20} /></button>
          <div className="breadcrumbs"><span>Workspace</span><span className="crumb-slash">/</span><strong>{active}</strong></div>
          <div className="topbar-actions">
            <label className="search-box"><Search size={16} /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search anything..." aria-label="Search employees" /><kbd>⌘ K</kbd></label>
            <button className="icon-button notification-button" aria-label="Notifications" onClick={() => setNotice("You're all caught up. New notifications will appear here.")}><Bell size={18} /><i /></button>
            <div className="topbar-divider" />
            <button className="top-user" onClick={() => user ? handleLogout() : (setAuthMode("login"), setShowAuth(true))}><span className="top-avatar">{initials(displayName)}</span><ChevronDown size={14} /></button>
          </div>
        </header>

        <div className="content-wrap">
          {!firebaseConfigured && <div className="setup-notice"><ShieldCheck size={17} /><span><strong>Preview mode</strong> — connect Firebase to enable secure organization registration and live data.</span><button onClick={() => { setAuthMode("register"); setShowAuth(true); }}>Create workspace <ArrowUpRight size={14} /></button></div>}
          {notice && <div className="toast"><span>{notice}</span><button onClick={() => setNotice("")} aria-label="Dismiss"><X size={15} /></button></div>}

          <section className="page-heading">
            <div>
              <div className="eyebrow"><span className="live-dot" /> YOUR PEOPLE, AT A GLANCE</div>
              <h1>{active === "Overview" ? <>Good morning, {displayName.split(" ")[0]} <span className="wave">✳</span></> : active}</h1>
              <p>{active === "Overview" ? "Here’s what’s happening with your team today." : `Your ${active.toLowerCase()} workspace, all in one place.`}</p>
            </div>
            <div className="heading-actions"><button className="button-secondary" onClick={() => setNotice("Your report is ready to export once live organization data is connected.")}><Download size={16} /> Export report</button><button className="button-primary" onClick={() => user && profile?.organizationId ? setShowEmployeeForm(true) : (setAuthMode("register"), setShowAuth(true))}><Plus size={17} /> {user && profile?.organizationId ? "Add employee" : "Get started"}</button></div>
          </section>

          <section className="metric-grid">
            <MetricCard label="Total employees" value={String(employeeCount)} delta="+12 this month" positive icon={<Users size={18} />} iconTone="purple" caption={isLive ? "Across your organization" : "Across all departments"} />
            <MetricCard label="Present today" value={String(presentCount)} delta={isLive ? "Live attendance" : "87.1% attendance"} positive icon={<Clock3 size={18} />} iconTone="mint" caption="Based on today's check-ins" />
            <MetricCard label="On leave" value={isLive ? String(employees.filter((e) => e.status?.toLowerCase() === "on leave").length) : "12"} delta="3 returning today" icon={<CalendarDays size={18} />} iconTone="amber" caption="Approved leave requests" />
            <MetricCard label="Pending requests" value="8" delta="Needs your attention" icon={<FileText size={18} />} iconTone="rose" caption="Leave & approvals" />
          </section>

          <section className="analytics-grid">
            <article className="panel workforce-panel">
              <div className="panel-heading"><div><h2>Workforce overview</h2><p>Attendance trends throughout the week</p></div><button className="select-pill" onClick={() => setNotice("Showing the last 7 days.")}>This week <ChevronDown size={14} /></button></div>
              <div className="chart-summary"><strong>{presentCount}</strong><span>people active today</span><span className="trend-chip"><ArrowUpRight size={13} /> 8.4%</span></div>
              <div className="area-chart"><ResponsiveContainer width="100%" height="100%"><AreaChart data={chartData} margin={{ top: 12, right: 4, left: -22, bottom: 0 }}><defs><linearGradient id="peopleFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#7775f7" stopOpacity={0.22} /><stop offset="95%" stopColor="#7775f7" stopOpacity={0.01} /></linearGradient></defs><CartesianGrid vertical={false} stroke="#edf0f6" strokeDasharray="4 5" /><XAxis dataKey="day" axisLine={false} tickLine={false} tick={{ fill: "#9299ac", fontSize: 11 }} dy={10} /><YAxis axisLine={false} tickLine={false} tick={{ fill: "#9299ac", fontSize: 11 }} /><Tooltip contentStyle={{ border: "1px solid #edf0f6", borderRadius: 12, boxShadow: "0 8px 24px #18264b12" }} /><Area type="monotone" dataKey="people" stroke="#7775f7" strokeWidth={2.5} fill="url(#peopleFill)" activeDot={{ r: 5, strokeWidth: 3, stroke: "#fff" }} /></AreaChart></ResponsiveContainer></div>
              <div className="chart-footer"><span><i className="legend-dot purple-dot" /> Active employees</span><span>Updated just now</span></div>
            </article>
            <article className="panel department-panel">
              <div className="panel-heading"><div><h2>Team distribution</h2><p>People by department</p></div><button className="icon-button" aria-label="More department options" onClick={() => setNotice("Department insights are ready to explore.")}><MoreHorizontal size={19} /></button></div>
              <div className="donut-wrap"><ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={departmentData} dataKey="value" nameKey="name" innerRadius="65%" outerRadius="88%" paddingAngle={4} stroke="none" startAngle={90} endAngle={-270}>{departmentData.map((entry) => <Cell key={entry.name} fill={entry.color} />)}</Pie><Tooltip formatter={(value) => [`${value}%`, "Team share"]} /></PieChart></ResponsiveContainer><div className="donut-center"><strong>{employeeCount}</strong><span>employees</span></div></div>
              <div className="department-legend">{departmentData.map((item) => <div className="legend-row" key={item.name}><span className="legend-name"><i style={{ background: item.color }} />{item.name}</span><strong>{item.value}%</strong></div>)}</div>
            </article>
          </section>

          <section className="panel employees-panel">
            <div className="panel-heading employees-heading"><div><div className="heading-title-line"><h2>{active === "Overview" ? "People at a glance" : active === "Employees" ? "All employees" : `${active} overview`}</h2><span className="soft-count">{isLive ? employees.length : 4} people</span></div><p>Stay close to the people who move your business forward.</p></div><button className="text-button" onClick={() => setActive("Employees")}>View all <ArrowUpRight size={15} /></button></div>
            <div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EMPLOYMENT STATUS</th><th>TODAY</th><th /></tr></thead><tbody>
              {(isLive ? visibleEmployees.slice(0, 6).map((e) => ({ initials: initials(e.fullName || e.name || e.email || "N"), name: e.fullName || e.name || "New employee", role: e.jobTitle || "Team member", department: e.department || "Unassigned", status: e.status || e.employmentStatus || "Active", color: "blue", id: e.id })) : activitySeed.filter((e) => [e.name, e.role, e.department].some((v) => v.toLowerCase().includes(search.toLowerCase())))).map((person) => <tr key={"id" in person ? person.id : person.name}><td><div className="person-cell"><span className={`person-avatar avatar-${person.color}`}>{person.initials}</span><span><strong>{person.name}</strong><small>{person.role}</small></span></div></td><td><span className="department-name">{person.department}</span></td><td><span className="employment-pill"><i /> Active</span></td><td><span className={`status-pill ${person.status.toLowerCase().replace(/\s/g, "-")}`}><i />{person.status}</span></td><td><button className="row-more" aria-label={`More options for ${person.name}`} onClick={() => setNotice(`Employee profile: ${person.name}`)}><MoreHorizontal size={18} /></button></td></tr>)}
              {isLive && visibleEmployees.length === 0 && <tr><td colSpan={5} className="empty-state"><Users size={22} /><strong>No employees yet</strong><span>Add your first team member to see them here.</span></td></tr>}
            </tbody></table></div>
            <div className="table-footer"><span>Showing <strong>{isLive ? Math.min(visibleEmployees.length, 6) : 4}</strong> of <strong>{employeeCount}</strong> employees</span><button onClick={() => isLive ? setShowEmployeeForm(true) : (setAuthMode("register"), setShowAuth(true))}>Manage people <ArrowUpRight size={14} /></button></div>
          </section>

          <section className="bottom-callout"><div className="callout-icon"><UserRoundPlus size={21} /></div><div><strong>Your workspace, your way.</strong><p>Bring everyone together. Invite your team and make Nexora yours.</p></div><button onClick={() => { setAuthMode("register"); setShowAuth(true); }}>Set up your workspace <ArrowUpRight size={15} /></button><button className="callout-close" aria-label="Dismiss" onClick={(e) => (e.currentTarget.parentElement as HTMLElement).remove()}><X size={16} /></button></section>
          <footer className="page-footer"><span>© 2026 Nexora Technologies</span><span><i className="live-dot" /> All systems operational</span><a href="mailto:support@nexora.app">Need a hand?</a></footer>
        </div>
      </main>

      {showEmployeeForm && <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowEmployeeForm(false); }}><section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="employee-title"><button className="modal-close icon-button" onClick={() => setShowEmployeeForm(false)} aria-label="Close"><X size={18} /></button><div className="modal-brand"><span className="brand-mark"><Users size={20} /></span><span>nexora<span>.</span></span></div><div className="modal-kicker">YOUR PEOPLE, IN ONE PLACE</div><h2 id="employee-title">Add an employee</h2><p className="modal-subtitle">Create an employee record in {orgName}. You can manage their details from your workspace.</p><form onSubmit={saveEmployee} className="auth-form"><label>Full name<input required autoComplete="name" value={employeeForm.fullName} onChange={(e) => setEmployeeForm({ ...employeeForm, fullName: e.target.value })} placeholder="e.g. Maya Chen" /></label><label>Work email<input required type="email" autoComplete="email" value={employeeForm.email} onChange={(e) => setEmployeeForm({ ...employeeForm, email: e.target.value })} placeholder="maya@company.com" /></label><label>Job title<input required value={employeeForm.jobTitle} onChange={(e) => setEmployeeForm({ ...employeeForm, jobTitle: e.target.value })} placeholder="e.g. Product Designer" /></label><label>Department<input value={employeeForm.department} onChange={(e) => setEmployeeForm({ ...employeeForm, department: e.target.value })} placeholder="e.g. Design" /></label>{authError && <p className="form-error">{authError}</p>}<button className="button-primary auth-submit" type="submit" disabled={busy || !isLive}>{busy ? "Saving…" : "Add employee"} <Plus size={16} /></button></form><p className="auth-legal"><ShieldCheck size={13} /> Employee records are scoped to your organization.</p></section></div>}

      {showAuth && <div className="modal-backdrop" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) setShowAuth(false); }}><section className="auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title"><button className="modal-close icon-button" onClick={() => setShowAuth(false)} aria-label="Close"><X size={18} /></button><div className="modal-brand"><span className="brand-mark"><Command size={20} /></span><span>nexora<span>.</span></span></div><div className="modal-kicker">A BETTER WAY TO WORK</div><h2 id="auth-title">{authMode === "register" ? "Create your workspace" : "Welcome back"}</h2><p className="modal-subtitle">{authMode === "register" ? "Start with your organization. Invite your team when you're ready." : "Sign in to continue to your organization."}</p>
        {!firebaseConfigured && <div className="auth-warning">Firebase is not configured yet. Add the VITE_FIREBASE_* variables to enable registration.</div>}
        <form onSubmit={submitAuth} className="auth-form">{authMode === "register" && <><label>Your full name<input required autoComplete="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Olivia Martin" /></label><label>Organization name<input required autoComplete="organization" value={form.organization} onChange={(e) => setForm({ ...form, organization: e.target.value })} placeholder="e.g. Acme Studio" /></label></>}<label>Work email<input required type="email" autoComplete="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="you@company.com" /></label><label>Password<input required minLength={8} type="password" autoComplete={authMode === "register" ? "new-password" : "current-password"} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="At least 8 characters" /></label>{authError && <p className="form-error">{authError}</p>}<button className="button-primary auth-submit" type="submit" disabled={busy || !firebaseConfigured}>{busy ? "Please wait…" : authMode === "register" ? "Create organization" : "Sign in"} <ArrowUpRight size={16} /></button></form><p className="auth-switch">{authMode === "register" ? "Already have an account?" : "New to Nexora?"} <button onClick={() => { setAuthMode(authMode === "register" ? "login" : "register"); setAuthError(""); }}>{authMode === "register" ? "Sign in" : "Create a workspace"}</button></p><p className="auth-legal"><ShieldCheck size={13} /> Your organization data stays private to your workspace.</p>
      </section></div>}
    </div>
  );
}

function MetricCard({ label, value, delta, positive, icon, iconTone, caption }: { label: string; value: string; delta: string; positive?: boolean; icon: ReactNode; iconTone: string; caption: string }) {
  return <article className="metric-card"><div className="metric-top"><span>{label}</span><span className={`metric-icon tone-${iconTone}`}>{icon}</span></div><div className="metric-value-row"><strong>{value}</strong><span className={`metric-delta ${positive ? "positive" : ""}`}>{positive ? <ArrowUpRight size={13} /> : <Activity size={13} />}{delta}</span></div><p>{caption}</p></article>;
}
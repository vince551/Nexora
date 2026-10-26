import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Activity, ArrowUpRight, Bell, Building2, CalendarDays, ChevronDown, CircleHelp, Download, LayoutDashboard, Menu, MoreHorizontal, Plus, Search, Settings2, ShieldCheck, Sparkles, Users, WalletCards, X } from "lucide-react";
import { auth, db } from "./lib/firebase";
import { addDoc, collection, doc, getDoc, getDocs, query, serverTimestamp, where } from "firebase/firestore";

type Person = { id?: string; name: string; email?: string; role: string; department: string; status: string; initials: string; color: string };
const people: Person[] = [];
const navigation = [
  { name: "Overview", icon: LayoutDashboard },
  { name: "Employees", icon: Users },
  { name: "Departments", icon: Building2 },
  { name: "Attendance", icon: CalendarDays },
  { name: "Leave management", icon: CalendarDays },
  { name: "Payroll", icon: WalletCards },
];

export default function App() {
  const [active, setActive] = useState("Overview");
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [notice, setNotice] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("");
  const [team, setTeam] = useState("General");
  const [customPeople, setCustomPeople] = useState<Person[]>([]);
  const [organizationId, setOrganizationId] = useState("");
  const [workspaceName, setWorkspaceName] = useState("Workspace");
  const [employeeLoading, setEmployeeLoading] = useState(true);
  const allPeople = useMemo(() => customPeople.filter(p => [p.name, p.email ?? "", p.role, p.department].some(v => v.toLowerCase().includes(search.toLowerCase()))), [customPeople, search]);
  const departments = useMemo(() => {
    const palette = ["#2563eb", "#16a36a", "#60a5fa", "#34a853", "#173b70", "#73c9a0"];
    const counts = customPeople.reduce<Record<string, number>>((acc, person) => { const key = person.department || "Unassigned"; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
    return Object.entries(counts).map(([name, count], index) => ({ name, count, percent: customPeople.length ? Math.round(count / customPeople.length * 100) : 0, color: palette[index % palette.length] }));
  }, [customPeople]);
  const closeNotice = () => setNotice("");
  const pageDescriptions: Record<string, string> = { Overview: "Here’s your organization’s workforce at a glance.", Employees: "Browse your people directory and manage team profiles.", Departments: "Explore how your people are organised across teams.", Attendance: "Review today’s attendance overview and sample check-ins.", "Leave management": "Review time-off requests and their current status.", Payroll: "Review payroll summaries and sample pay-run information.", Settings: "Manage workspace preferences and account settings." };
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  useEffect(() => {
    const handleKeys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
      if (event.key === "Escape") {
        setSearchOpen(false);
        setMobileMenu(false);
        setShowAdd(false);
      }
    };
    window.addEventListener("keydown", handleKeys);
    return () => window.removeEventListener("keydown", handleKeys);
  }, []);
  useEffect(() => {
    let cancelled = false;
    async function loadWorkspace() {
      const currentUser = auth.currentUser;
      if (!currentUser) { setEmployeeLoading(false); return; }
      try {
        const profileSnapshot = await getDoc(doc(db, "users", currentUser.uid));
        const profile = profileSnapshot.exists() ? profileSnapshot.data() : {};
        const orgId = typeof profile.organizationId === "string" ? profile.organizationId : "";
        if (cancelled) return;
        setOrganizationId(orgId);
        setWorkspaceName(typeof profile.organizationName === "string" ? profile.organizationName : "Workspace");
        if (!orgId) { setEmployeeLoading(false); return; }
        const records = await getDocs(query(collection(db, "employees"), where("organizationId", "==", orgId)));
        if (cancelled) return;
        const loaded: Person[] = records.docs.map((record) => {
          const data = record.data();
          const fullName = typeof data.name === "string" ? data.name : "Unnamed employee";
          return { id: record.id, name: fullName, email: typeof data.email === "string" ? data.email : "", role: typeof data.role === "string" ? data.role : "Employee", department: typeof data.department === "string" ? data.department : "Unassigned", status: typeof data.status === "string" ? data.status : "Active", initials: fullName.split(/\\s+/).slice(0, 2).map((part: string) => part[0] ?? "").join("").toUpperCase(), color: "blue" };
        }).sort((left, right) => left.name.localeCompare(right.name));
        setCustomPeople(loaded);
      } catch {
        if (!cancelled) setNotice("Could not load employee records. Check Firestore rules and network access.");
      } finally { if (!cancelled) setEmployeeLoading(false); }
    }
    void loadWorkspace();
    return () => { cancelled = true; };
  }, []);

  async function addPerson(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const currentUser = auth.currentUser;
    if (!currentUser || !organizationId) { setNotice("Your account is not connected to an organization workspace."); return; }
    const fullName = name.trim();
    try {
      const record = { name: fullName, email: email.trim(), role: role.trim(), department: team, status: "Active", organizationId, createdBy: currentUser.uid, createdAt: serverTimestamp(), updatedAt: serverTimestamp() };
      const created = await addDoc(collection(db, "employees"), record);
      const employee: Person = { id: created.id, name: fullName, email: email.trim(), role: role.trim(), department: team, status: "Active", initials: fullName.split(/\\s+/).slice(0,2).map(v => v[0] ?? "").join("").toUpperCase(), color: "blue" };
      setCustomPeople(current => [employee, ...current]);
      setName(""); setEmail(""); setRole(""); setShowAdd(false); setNotice("Employee saved to your organization workspace.");
    } catch {
      setNotice("Employee could not be saved. Confirm that your account has HR or owner permissions.");
    }
  }

  function renderWorkspaceView() {
    if (active === "Employees") return <section className="panel workspace-view"><div className="panel-title"><div><h2>Employee directory</h2><p>Search and manage employee records for your organization.</p></div><button className="btn primary" onClick={() => setShowAdd(true)}><Plus size={15}/> Add employee</button></div><div className="view-summary"><div><span>Total shown</span><strong>{allPeople.length}</strong></div><div><span>Departments</span><strong>{new Set(allPeople.map(p => p.department)).size}</strong></div><div><span>Added this session</span><strong>{customPeople.length}</strong></div></div><div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EMPLOYMENT</th><th>TODAY</th><th/></tr></thead><tbody>{allPeople.map(p => <tr key={p.name}><td><div className="person"><span className={"avatar avatar-" + p.color}>{p.initials}</span><span><strong>{p.name}</strong><small>{p.role}</small></span></div></td><td>{p.department}</td><td><span className="status active"><i/> Active</span></td><td><span className={"status " + p.status.toLowerCase().replace(" ", "-")}><i/>{p.status}</span></td><td><button className="icon-btn" aria-label={"View " + p.name} onClick={() => setNotice("Demo profile: " + p.name + " · " + p.role + " · " + p.department)}><MoreHorizontal size={17}/></button></td></tr>)}</tbody></table>{allPeople.length === 0 && <div className="empty">No employees match “{search}”.</div>}</div><p className="demo-banner"><ShieldCheck size={15}/>{employeeLoading ? "Loading organization employee records…" : allPeople.length ? "Employee records are saved to this organization’s Firestore workspace." : "No employee records yet. Add your first employee to get started."}</p></section>;
    if (active === "Departments") return <section className="workspace-view"><div className="view-intro"><div><h2>Teams and departments</h2><p>Live distribution based on saved employee records.</p></div><span className="demo-tag">LIVE WORKSPACE</span></div><div className="department-grid">{departments.map(d => <article className="panel department-card" key={d.name}><span className="department-symbol" style={{background: d.color + "20", color: d.color}}><Building2 size={20}/></span><h3>{d.name}</h3><div className="department-count">{d.count}<span> people</span></div><div className="progress-track"><i style={{width: d.percent + "%", background: d.color}}/></div><div className="department-meta"><span>{d.percent}% of workforce</span><button onClick={() => { setSearch(d.name === "People & Culture" ? "People" : d.name); setActive("Employees"); }}>View people <ArrowUpRight size={13}/></button></div></article>)}</div><div className="panel simple-panel"><h2>Department directory</h2><p>Counts are estimated from sample percentages, not live records.</p>{departments.map(d => <div className="list-row" key={d.name}><span className="list-label"><i style={{background: d.color}}/>{d.name}</span><strong>{Math.round(248 * d.percent / 100)} people</strong><span className="list-muted">{d.percent}%</span></div>)}</div></section>;
    if (active === "Attendance") return <section className="workspace-view"><div className="view-intro"><div><h2>Attendance overview</h2><p>Sample daily records, not connected to clock-in devices.</p></div><span className="demo-tag">DEMO DATA</span></div><div className="view-summary attendance-summary"><div><span>Present</span><strong>216</strong><small>87.1% of sample workforce</small></div><div><span>Remote</span><strong>18</strong><small>Working away from office</small></div><div><span>On leave</span><strong>12</strong><small>Approved leave</small></div><div><span>Not recorded</span><strong>2</strong><small>Needs follow-up</small></div></div><div className="panel simple-panel"><div className="panel-title"><div><h2>Today's check-ins</h2><p>Example records to demonstrate this view.</p></div><button className="btn secondary" onClick={() => setNotice("Attendance export is not available in this demo.")}><Download size={14}/> Export</button></div>{people.map((p, i) => <div className="list-row" key={p.name}><span className={"avatar avatar-" + p.color}>{p.initials}</span><span className="row-person"><strong>{p.name}</strong><small>{p.department}</small></span><span className={"status " + p.status.toLowerCase().replace(" ", "-")}><i/>{p.status}</span><span className="list-muted">{p.status === "Present" ? (8 + i % 2) + ":0" + (i % 6) + " AM" : p.status === "Remote" ? "Remote" : "—"}</span></div>)}</div></section>;
    if (active === "Leave management") return <section className="workspace-view"><div className="view-intro"><div><h2>Leave requests</h2><p>Review sample requests. Decisions are simulated only.</p></div><span className="demo-tag">DEMO WORKFLOW</span></div><div className="view-summary"><div><span>Pending review</span><strong>8</strong></div><div><span>Approved</span><strong>12</strong></div><div><span>Returning today</span><strong>3</strong></div></div><div className="panel simple-panel"><div className="panel-title"><div><h2>Requests awaiting review</h2><p>Example requests for the current period.</p></div></div>{[{name:"Aisha Patel",type:"Annual leave",dates:"Oct 28 – Oct 30",days:"3 days"},{name:"Daniel Kim",type:"Personal leave",dates:"Nov 03",days:"1 day"},{name:"Zara Otieno",type:"Annual leave",dates:"Nov 10 – Nov 14",days:"5 days"}].map(q => <div className="leave-row" key={q.name}><span className="avatar avatar-peach">{q.name.split(" ").map(n => n[0]).join("")}</span><span className="row-person"><strong>{q.name}</strong><small>{q.type} · {q.dates}</small></span><span className="leave-days">{q.days}</span><div className="leave-actions"><button className="btn secondary" onClick={() => setNotice("Demo only: no request record changed for " + q.name + ".")}>Review</button><button className="btn primary" onClick={() => setNotice("Demo only: approval was not saved for " + q.name + ".")}>Approve</button></div></div>)}</div></section>;
    if (active === "Payroll") return <section className="workspace-view"><div className="view-intro"><div><h2>Payroll overview</h2><p>Sample figures only. No salaries are processed or paid.</p></div><span className="demo-tag">NOT LIVE</span></div><div className="view-summary payroll-summary"><div><span>Estimated gross payroll</span><strong>KSh 12.8M</strong><small>Illustrative monthly total</small></div><div><span>Employees in sample</span><strong>248</strong><small>Not a verified headcount</small></div><div><span>Pay run status</span><strong className="payroll-status">Draft</strong><small>No payment initiated</small></div></div><div className="panel simple-panel"><div className="panel-title"><div><h2>Pay run checklist</h2><p>No payroll integration is connected.</p></div></div>{["Review employee records","Confirm allowances and deductions","Review payroll summary","Approve and process payment"].map((label, i) => <div className="list-row" key={label}><span className="check-step">{i + 1}</span><span className="row-person"><strong>{label}</strong><small>{["Example step","Not configured","Pending demo","Unavailable"][i]}</small></span><span className="status remote">Demo</span></div>)}<button className="btn secondary" onClick={() => setNotice("Payroll processing is disabled until secure payroll integrations are implemented.")}>View payroll requirements <ArrowUpRight size={14}/></button></div></section>;
    if (active === "Settings") return <section className="workspace-view"><div className="view-intro"><div><h2>Workspace settings</h2><p>Preferences are a local preview and are not persisted.</p></div><span className="demo-tag">LOCAL PREVIEW</span></div><div className="settings-layout"><div className="panel settings-nav"><strong>Workspace</strong><span className="settings-current">General</span><span>Notifications</span><span>Security</span><span>Members & roles</span></div><div className="panel simple-panel settings-form"><h2>General preferences</h2><p>These controls demonstrate the settings layout; no account configuration is changed.</p><label>Workspace name<input defaultValue="Acme Studio" aria-label="Workspace name"/></label><label>Default department<select defaultValue="Engineering" aria-label="Default department"><option>Engineering</option><option>Operations</option><option>Sales</option><option>People</option></select></label><label className="setting-toggle"><span><strong>Email notifications</strong><small>Example preference, not connected to email.</small></span><input type="checkbox" defaultChecked aria-label="Email notifications"/></label><label className="setting-toggle"><span><strong>Weekly summary</strong><small>Show a weekly digest preview.</small></span><input type="checkbox" defaultChecked aria-label="Weekly summary"/></label><button className="btn primary" onClick={() => setNotice("Settings preview only — changes are not saved.")}>Save preferences</button></div></div></section>;
    return null;
  }

  return <div className="app-shell">
    <aside className={`sidebar ${mobileMenu ? "sidebar-open" : ""}`}>
      <a className="brand" href="#overview" onClick={() => setActive("Overview")}><span className="brand-mark"><img src="/nexora-mark.svg" alt="" width="29" height="29" /></span><span className="brand-word">nexora<span>.</span><small>PEOPLE, MOVING FORWARD</small></span></a>
      <button className="workspace"><span className="workspace-icon"><Building2 size={17}/></span><span><strong>{workspaceName}</strong><small>Organization workspace</small></span><ChevronDown size={15}/></button>
      <p className="nav-caption">WORKSPACE</p>
      <nav>{navigation.map(({name,icon:Icon})=><button key={name} className={`nav-item ${active===name?"active":""}`} onClick={()=>{setActive(name);setMobileMenu(false)}}><Icon size={18}/><span>{name}</span>{name==="Leave management"&&<i className="nav-badge">8</i>}</button>)}</nav>
      <p className="nav-caption preferences">PREFERENCES</p>
      <button className={`nav-item ${active==="Settings"?"active":""}`} onClick={()=>setActive("Settings")}><Settings2 size={18}/><span>Settings</span></button>
      <button className="nav-item" onClick={()=>setNotice("Help and support: support@nexora.app")}><CircleHelp size={18}/><span>Help & support</span></button>
      <div className="sidebar-bottom"><div className="upgrade"><span className="upgrade-icon"><Sparkles size={16}/></span><strong>Make work flow.</strong><p>Bring your whole team together in one workspace.</p><button onClick={()=>setNotice("Workspace settings are available in the full Nexora release.")}>Explore workspace <ArrowUpRight size={14}/></button></div><div className="account"><span className="avatar avatar-peach">VO</span><span className="account-name"><strong>Workspace Owner</strong><small>owner@acme.studio</small></span><button className="icon-btn" aria-label="Account options" onClick={()=>setNotice("You are viewing a local demo workspace.")}><MoreHorizontal size={17}/></button></div></div>
    </aside>
    {mobileMenu&&<button className="scrim" aria-label="Close menu" onClick={()=>setMobileMenu(false)}/>}
    <main className="main-area">
      <header className="topbar"><button className="mobile-menu icon-btn" aria-label="Open menu" onClick={()=>setMobileMenu(true)}><Menu size={20}/></button><div className="breadcrumbs"><span>Workspace</span><b>/</b><strong>{active}</strong></div><div className="top-actions"><label className={`search ${searchOpen ? "search-open" : ""}`} onClick={() => setSearchOpen(true)}><Search size={16}/><input ref={searchInput} value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search people..." aria-label="Search people"/><kbd>⌘ K</kbd>{searchOpen&&<button type="button" className="search-clear" aria-label="Close search" onClick={e=>{e.preventDefault();e.stopPropagation();setSearchOpen(false);setSearch("")}}><X size={14}/></button>}</label><button className="icon-btn notification" aria-label="Notifications" onClick={()=>setNotice("You are all caught up.")}><Bell size={18}/><i/></button><span className="top-divider"/><span className="avatar avatar-lilac">VO</span></div></header>
      <div className="content">
        {notice&&<div className="notice" role="status" aria-live="polite"><span>{notice}</span><button onClick={closeNotice} aria-label="Dismiss"><X size={16}/></button></div>}
        <section className="page-heading"><div><div className="eyebrow"><i/> YOUR PEOPLE, AT A GLANCE</div><h1>{active==="Overview"?"Good morning, Vince":active}<span className="wave">✳</span></h1><p>{pageDescriptions[active] ?? "Manage your workspace."}</p></div><div className="heading-buttons"><button className="btn secondary" onClick={()=>setNotice("Your demo report is ready to export in a future release.")}><Download size={16}/> Export report</button><button className="btn primary" onClick={()=>setShowAdd(true)}><Plus size={17}/> Add employee</button></div></section>
        {active === "Overview" && <><section className="metrics">
          <article className="metric"><div className="metric-top">Total employees<span className="metric-icon purple"><Users size={18}/></span></div><div className="metric-value">{customPeople.length}</div><p>Across all departments</p></article>
          <article className="metric"><div className="metric-top">Attendance<span className="metric-icon green"><Activity size={18}/></span></div><div className="metric-value">—</div><p>Attendance workflow not connected</p></article>
          <article className="metric"><div className="metric-top">Leave requests<span className="metric-icon amber"><CalendarDays size={18}/></span></div><div className="metric-value">—</div><p>Leave workflow not connected</p></article>
          <article className="metric"><div className="metric-top">Payroll<span className="metric-icon rose"><ShieldCheck size={18}/></span></div><div className="metric-value">—</div><p>Payroll processing not connected</p></article>
        </section>
        <section className="analytics">
          <article className="panel workforce"><div className="panel-title"><div><h2>Workforce overview</h2><p>Attendance analytics will appear when attendance tracking is connected</p></div><button className="select-pill" onClick={()=>setNotice("Showing the last seven days.")}>This week <ChevronDown size={14}/></button></div><div className="chart-number"><strong>{customPeople.length}</strong><span>saved employee records</span><i><ShieldCheck size={13}/> Live</i></div><div className="chart"><div className="chart-grid"><span>240</span><span>180</span><span>120</span><span>60</span><span>0</span></div><svg viewBox="0 0 620 170" preserveAspectRatio="none" role="img" aria-label="Weekly attendance trend"><defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#7775f7" stopOpacity=".22"/><stop offset="100%" stopColor="#7775f7" stopOpacity="0"/></linearGradient></defs><path d="M0 115 C35 100 45 60 90 67 S145 90 180 49 S240 62 270 38 S330 60 360 46 S420 70 450 60 S510 100 540 112 S590 125 620 137 L620 170 L0 170 Z" fill="url(#fill)"/><path d="M0 115 C35 100 45 60 90 67 S145 90 180 49 S240 62 270 38 S330 60 360 46 S420 70 450 60 S510 100 540 112 S590 125 620 137" fill="none" stroke="#7775f7" strokeWidth="3" vectorEffect="non-scaling-stroke"/></svg></div><div className="chart-days">{["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map(d=><span key={d}>{d}</span>)}</div><div className="chart-footer"><span><i/> Active employees</span><span>Demo data · not live attendance</span></div></article>
          <article className="panel distribution"><div className="panel-title"><div><h2>Team distribution</h2><p>People by department</p></div><button className="icon-btn" aria-label="Department info" onClick={()=>setNotice("Department percentages are illustrative demo data.")}><MoreHorizontal size={18}/></button></div><div className="donut-area"><div className="donut"><div><strong>248</strong><span>employees</span></div></div></div><div className="dept-list">{departments.map(d=><div className="dept" key={d.name}><span><i style={{background:d.color}}/>{d.name}</span><strong>{d.percent}%</strong></div>)}</div></article>
        </section>
        <section className="panel people-panel"><div className="panel-title people-heading"><div><div className="title-line"><h2>{active==="Overview"?"People at a glance":active}</h2><span className="count">{allPeople.length} shown</span></div><p>Stay close to the people who move your business forward.</p></div><button className="link-btn" onClick={()=>setActive("Employees")}>View all <ArrowUpRight size={15}/></button></div><div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EMPLOYMENT</th><th>TODAY</th><th/></tr></thead><tbody>{allPeople.slice(0,7).map(p=><tr key={p.name}><td><div className="person"><span className={`avatar avatar-${p.color}`}>{p.initials}</span><span><strong>{p.name}</strong><small>{p.role}</small></span></div></td><td>{p.department}</td><td><span className="status active"><i/> Active</span></td><td><span className={`status ${p.status.toLowerCase().replace(" ","-")}`}><i/>{p.status}</span></td><td><button className="icon-btn" aria-label={`More options for ${p.name}`} onClick={()=>setNotice(`Showing demo profile for ${p.name}.`)}><MoreHorizontal size={17}/></button></td></tr>)}</tbody></table>{allPeople.length===0&&<div className="empty">No people match “{search}”. Try another search.</div>}</div><div className="table-footer"><span>Showing <strong>{Math.min(allPeople.length,7)}</strong> demo records · This is sample data</span><button onClick={()=>setShowAdd(true)}>Add a team member <Plus size={14}/></button></div></section>
        <section className="callout"><span className="callout-icon"><Sparkles size={19}/></span><div><strong>Your workspace, your way.</strong><p>Start with employee records. Attendance, leave workflows, and payroll require further implementation.</p></div><button onClick={()=>setShowAdd(true)}>Add your first employee <ArrowUpRight size={15}/></button></section></>}
        {active !== "Overview" && renderWorkspaceView()}
        <footer className="footer"><span>© 2026 Nexora Workforce</span><span><i/> Organization workspace</span><a href="mailto:support@nexora.app">Need a hand?</a></footer>
      </div>
    </main>
    {showAdd&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setShowAdd(false)}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="add-title" aria-describedby="add-description"><button className="modal-close icon-btn" onClick={()=>setShowAdd(false)} aria-label="Close"><X size={18}/></button><span className="modal-kicker">YOUR PEOPLE, IN ONE PLACE</span><h2 id="add-title">Add a team member</h2><p id="add-description">This creates a temporary record in this browser demo. It is not saved to a server.</p><form onSubmit={addPerson}><label>Full name<input required value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Maya Chen"/></label><label>Work email<input required type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="maya@company.com"/></label><label>Job title<input required value={role} onChange={e=>setRole(e.target.value)} placeholder="e.g. Product Designer"/></label><label>Department<select value={team} onChange={e=>setTeam(e.target.value)}>{["Engineering","Operations","Sales","Design","People"].map(t=><option key={t}>{t}</option>)}</select></label><button className="btn primary submit" type="submit">Add employee <Plus size={16}/></button></form><small className="demo-note"><ShieldCheck size={13}/> Demo only — Firebase is not connected.</small></section></div>}
  </div>;
}

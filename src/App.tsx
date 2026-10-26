import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Activity, ArrowUpRight, Bell, Building2, CalendarDays, ChevronDown, CircleHelp, Command, Download, LayoutDashboard, Menu, MoreHorizontal, Plus, Search, Settings2, ShieldCheck, Sparkles, Users, WalletCards, X } from "lucide-react";

const people = [
  { name: "Maya Chen", role: "Product Designer", department: "Design", status: "Present", initials: "MC", color: "lilac" },
  { name: "Daniel Kim", role: "Software Engineer", department: "Engineering", status: "Present", initials: "DK", color: "blue" },
  { name: "Aisha Patel", role: "People Partner", department: "People", status: "On leave", initials: "AP", color: "peach" },
  { name: "Noah Williams", role: "Account Executive", department: "Sales", status: "Remote", initials: "NW", color: "mint" },
  { name: "Zara Otieno", role: "Operations Lead", department: "Operations", status: "Present", initials: "ZO", color: "gold" },
];
const navigation = [
  { name: "Overview", icon: LayoutDashboard },
  { name: "Employees", icon: Users },
  { name: "Departments", icon: Building2 },
  { name: "Attendance", icon: CalendarDays },
  { name: "Leave management", icon: CalendarDays },
  { name: "Payroll", icon: WalletCards },
];
const departments = [{ name: "Engineering", percent: 34, color: "#7775f7" }, { name: "Operations", percent: 28, color: "#39b69c" }, { name: "Sales", percent: 22, color: "#f3b45f" }, { name: "People & Culture", percent: 16, color: "#ed8fac" }];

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
  const [team, setTeam] = useState("Engineering");
  const [customPeople, setCustomPeople] = useState<typeof people>([]);
  const allPeople = useMemo(() => [...customPeople, ...people].filter(p => [p.name, p.role, p.department].some(v => v.toLowerCase().includes(search.toLowerCase()))), [customPeople, search]);
  const closeNotice = () => setNotice("");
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
  function addPerson(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setCustomPeople([{ name: name.trim(), role: role.trim(), department: team, status: "New", initials: name.trim().split(/\s+/).slice(0,2).map(v => v[0]).join("").toUpperCase(), color: "lilac" }, ...customPeople]);
    setName(""); setEmail(""); setRole(""); setShowAdd(false); setNotice("Employee added to this demo workspace.");
  }
  return <div className="app-shell">
    <aside className={`sidebar ${mobileMenu ? "sidebar-open" : ""}`}>
      <a className="brand" href="#overview" onClick={() => setActive("Overview")}><span className="brand-mark"><Command size={21}/></span><span className="brand-word">nexora<span>.</span><small>PEOPLE, MOVING FORWARD</small></span></a>
      <button className="workspace"><span className="workspace-icon"><Building2 size={17}/></span><span><strong>Acme Studio</strong><small>Workspace</small></span><ChevronDown size={15}/></button>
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
        <section className="page-heading"><div><div className="eyebrow"><i/> YOUR PEOPLE, AT A GLANCE</div><h1>{active==="Overview"?"Good morning, Vince":active}<span className="wave">✳</span></h1><p>Here’s what’s happening with your team today.</p></div><div className="heading-buttons"><button className="btn secondary" onClick={()=>setNotice("Your demo report is ready to export in a future release.")}><Download size={16}/> Export report</button><button className="btn primary" onClick={()=>setShowAdd(true)}><Plus size={17}/> Add employee</button></div></section>
        <section className="metrics">
          <article className="metric"><div className="metric-top">Total employees<span className="metric-icon purple"><Users size={18}/></span></div><div className="metric-value">{248+customPeople.length}<span className="delta"><ArrowUpRight size={13}/> 12%</span></div><p>Across all departments</p></article>
          <article className="metric"><div className="metric-top">Present today<span className="metric-icon green"><Activity size={18}/></span></div><div className="metric-value">216<span className="delta"><ArrowUpRight size={13}/> 8.4%</span></div><p>87.1% attendance rate</p></article>
          <article className="metric"><div className="metric-top">On leave<span className="metric-icon amber"><CalendarDays size={18}/></span></div><div className="metric-value">12<span className="subtle-delta">3 returning today</span></div><p>Approved leave requests</p></article>
          <article className="metric"><div className="metric-top">Pending requests<span className="metric-icon rose"><ShieldCheck size={18}/></span></div><div className="metric-value">8<span className="subtle-delta">Needs attention</span></div><p>Leave and approvals</p></article>
        </section>
        <section className="analytics">
          <article className="panel workforce"><div className="panel-title"><div><h2>Workforce overview</h2><p>Attendance trends throughout the week</p></div><button className="select-pill" onClick={()=>setNotice("Showing the last seven days.")}>This week <ChevronDown size={14}/></button></div><div className="chart-number"><strong>216</strong><span>people active today</span><i><ArrowUpRight size={13}/> 8.4%</i></div><div className="chart"><div className="chart-grid"><span>240</span><span>180</span><span>120</span><span>60</span><span>0</span></div><svg viewBox="0 0 620 170" preserveAspectRatio="none" role="img" aria-label="Weekly attendance trend"><defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#7775f7" stopOpacity=".22"/><stop offset="100%" stopColor="#7775f7" stopOpacity="0"/></linearGradient></defs><path d="M0 115 C35 100 45 60 90 67 S145 90 180 49 S240 62 270 38 S330 60 360 46 S420 70 450 60 S510 100 540 112 S590 125 620 137 L620 170 L0 170 Z" fill="url(#fill)"/><path d="M0 115 C35 100 45 60 90 67 S145 90 180 49 S240 62 270 38 S330 60 360 46 S420 70 450 60 S510 100 540 112 S590 125 620 137" fill="none" stroke="#7775f7" strokeWidth="3" vectorEffect="non-scaling-stroke"/></svg></div><div className="chart-days">{["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map(d=><span key={d}>{d}</span>)}</div><div className="chart-footer"><span><i/> Active employees</span><span>Demo data · not live attendance</span></div></article>
          <article className="panel distribution"><div className="panel-title"><div><h2>Team distribution</h2><p>People by department</p></div><button className="icon-btn" aria-label="Department info" onClick={()=>setNotice("Department percentages are illustrative demo data.")}><MoreHorizontal size={18}/></button></div><div className="donut-area"><div className="donut"><div><strong>248</strong><span>employees</span></div></div></div><div className="dept-list">{departments.map(d=><div className="dept" key={d.name}><span><i style={{background:d.color}}/>{d.name}</span><strong>{d.percent}%</strong></div>)}</div></article>
        </section>
        <section className="panel people-panel"><div className="panel-title people-heading"><div><div className="title-line"><h2>{active==="Overview"?"People at a glance":active}</h2><span className="count">{allPeople.length} shown</span></div><p>Stay close to the people who move your business forward.</p></div><button className="link-btn" onClick={()=>setActive("Employees")}>View all <ArrowUpRight size={15}/></button></div><div className="table-scroll"><table><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EMPLOYMENT</th><th>TODAY</th><th/></tr></thead><tbody>{allPeople.slice(0,7).map(p=><tr key={p.name}><td><div className="person"><span className={`avatar avatar-${p.color}`}>{p.initials}</span><span><strong>{p.name}</strong><small>{p.role}</small></span></div></td><td>{p.department}</td><td><span className="status active"><i/> Active</span></td><td><span className={`status ${p.status.toLowerCase().replace(" ","-")}`}><i/>{p.status}</span></td><td><button className="icon-btn" aria-label={`More options for ${p.name}`} onClick={()=>setNotice(`Showing demo profile for ${p.name}.`)}><MoreHorizontal size={17}/></button></td></tr>)}</tbody></table>{allPeople.length===0&&<div className="empty">No people match “{search}”. Try another search.</div>}</div><div className="table-footer"><span>Showing <strong>{Math.min(allPeople.length,7)}</strong> demo records · This is sample data</span><button onClick={()=>setShowAdd(true)}>Add a team member <Plus size={14}/></button></div></section>
        <section className="callout"><span className="callout-icon"><Sparkles size={19}/></span><div><strong>Your workspace, your way.</strong><p>Explore the Nexora interface with this responsive interactive demo.</p></div><button onClick={()=>setShowAdd(true)}>Add your first employee <ArrowUpRight size={15}/></button></section>
        <footer className="footer"><span>© 2026 Nexora Workforce</span><span><i/> Demo interface operational</span><a href="mailto:support@nexora.app">Need a hand?</a></footer>
      </div>
    </main>
    {showAdd&&<div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)setShowAdd(false)}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="add-title" aria-describedby="add-description"><button className="modal-close icon-btn" onClick={()=>setShowAdd(false)} aria-label="Close"><X size={18}/></button><span className="modal-kicker">YOUR PEOPLE, IN ONE PLACE</span><h2 id="add-title">Add a team member</h2><p id="add-description">This creates a temporary record in this browser demo. It is not saved to a server.</p><form onSubmit={addPerson}><label>Full name<input required value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Maya Chen"/></label><label>Work email<input required type="email" value={email} onChange={e=>setEmail(e.target.value)} placeholder="maya@company.com"/></label><label>Job title<input required value={role} onChange={e=>setRole(e.target.value)} placeholder="e.g. Product Designer"/></label><label>Department<select value={team} onChange={e=>setTeam(e.target.value)}>{["Engineering","Operations","Sales","Design","People"].map(t=><option key={t}>{t}</option>)}</select></label><button className="btn primary submit" type="submit">Add employee <Plus size={16}/></button></form><small className="demo-note"><ShieldCheck size={13}/> Demo only — Firebase is not connected.</small></section></div>}
  </div>;
}

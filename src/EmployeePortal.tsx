import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Activity, CalendarDays, Clock3, FileText, WalletCards, UserRound, ArrowRight, Download, CheckCircle2, CircleAlert, RefreshCw, BriefcaseBusiness, Menu } from "lucide-react";
import { apiRequest } from "./lib/api";
import "./employee-portal.css";

type UserInfo = { name: string; email: string };
type Employee = { id: string; name: string; email: string; jobTitle: string; department: string; status: string; recordCreatedAt: string; accountLinked: boolean; accountEmail: string | null };
type Attendance = { id: string; date: string; checkInAt: string | null; checkOutAt: string | null; note: string };
type Leave = { id: string; type: string; startDate: string; endDate: string; reason: string; status: string; reviewNote: string; createdAt: string };
type Shift = { id: string; shiftDate: string; startAt: string; endAt: string; status: string; template?: { name: string; color: string } | null };
type Document = { id: string; title: string; fileName: string; mimeType: string; sizeBytes: number; category: string; expiresAt: string | null; createdAt: string };
type Statement = { id: string; grossPay: string | number; deductions: string | number; netPay: string | number; notes: string; run: { id: string; periodStart: string; periodEnd: string; currency: string; approvedAt: string | null } };
type Tab = "home" | "attendance" | "leave" | "schedule" | "documents" | "pay" | "profile";

export default function EmployeePortal({ organizationId, organizationName, user, updateProfile }: {
  organizationId: string; organizationName: string; user: UserInfo | null;
  updateProfile: (name: string, email: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<Tab>("home");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [attendance, setAttendance] = useState<Attendance[]>([]);
  const [leave, setLeave] = useState<Leave[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [statements, setStatements] = useState<Statement[]>([]);
  const [balances, setBalances] = useState<Array<{type:string; entitlement:number; usedDays:number; pendingDays:number; remainingDays:number; isPaid:boolean}>>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [leaveType, setLeaveType] = useState("ANNUAL");
  const [leaveStart, setLeaveStart] = useState(new Date().toISOString().slice(0,10));
  const [leaveEnd, setLeaveEnd] = useState(new Date().toISOString().slice(0,10));
  const [leaveReason, setLeaveReason] = useState("");
  const [profileName, setProfileName] = useState(user?.name ?? "");
  const [profileEmail, setProfileEmail] = useState(user?.email ?? "");
  const portalLoadSequence = useRef(0);

  const today = new Date().toISOString().slice(0,10);
  const monthStart = new Date(); monthStart.setDate(1);
  const from = monthStart.toISOString().slice(0,10);
  const to = new Date(monthStart.getFullYear(), monthStart.getMonth()+1, 0).toISOString().slice(0,10);
  const dateLabel = (value: string) => new Date(value).toLocaleDateString([], { day:"numeric", month:"short", year:"numeric", timeZone:"UTC" });
  const timeLabel = (value: string | null) => value ? new Date(value).toLocaleTimeString([], { hour:"2-digit", minute:"2-digit" }) : "—";
  const money = (value: string | number, currency: string) => new Intl.NumberFormat(undefined,{style:"currency",currency,maximumFractionDigits:2}).format(Number(value));

  const loadPortal = useCallback(async () => {
    const requestId = ++portalLoadSequence.current;
    setLoading(true); setError("");
    const tasks = await Promise.allSettled([
      apiRequest<{employee:Employee}>("/api/my-employee", {}, organizationId),
      apiRequest<{records:Attendance[]}>("/api/my-attendance-history?from="+from+"&to="+to, {}, organizationId),
      apiRequest<{requests:Leave[]}>("/api/leave-requests", {}, organizationId),
      apiRequest<{shifts:Shift[]}>("/api/shifts?from="+today+"&to="+new Date(Date.now()+30*86400000).toISOString().slice(0,10), {}, organizationId),
      apiRequest<{documents:Document[]}>("/api/documents", {}, organizationId),
      apiRequest<{statements:Statement[]}>("/api/my-payroll-statements", {}, organizationId),
      apiRequest<{balances:Array<{leaveTypes:Array<{type:string;entitlement:number;usedDays:number;pendingDays:number;remainingDays:number;isPaid:boolean}>}>}>("/api/leave-balances?year="+new Date().getFullYear(), {}, organizationId),
    ]);
    if (requestId !== portalLoadSequence.current) return;
    if (tasks[0].status === "fulfilled") setEmployee(tasks[0].value.employee);
    else setError(tasks[0].reason instanceof Error ? tasks[0].reason.message : "Your employee profile could not be loaded.");
    if (tasks[1].status === "fulfilled") setAttendance(tasks[1].value.records);
    if (tasks[2].status === "fulfilled") setLeave(tasks[2].value.requests);
    if (tasks[3].status === "fulfilled") setShifts(tasks[3].value.shifts);
    if (tasks[4].status === "fulfilled") setDocuments(tasks[4].value.documents);
    if (tasks[5].status === "fulfilled") setStatements(tasks[5].value.statements);
    if (tasks[6].status === "fulfilled") setBalances(tasks[6].value.balances[0]?.leaveTypes ?? []);
    setLoading(false);
  }, [organizationId, from, to, today]);

  useEffect(() => {
    setEmployee(null); setAttendance([]); setLeave([]); setShifts([]); setDocuments([]); setStatements([]); setBalances([]); setError(""); setNotice("");
  }, [organizationId]);
  useEffect(() => { void loadPortal(); return () => { portalLoadSequence.current += 1; }; }, [loadPortal]);
  useEffect(() => { setProfileName(user?.name ?? ""); setProfileEmail(user?.email ?? ""); }, [user?.name,user?.email]);

  const todayRecord = attendance.find(item => item.date.slice(0,10) === today);
  const pendingLeave = leave.filter(item => item.status === "PENDING").length;
  const upcomingShifts = useMemo(() => shifts.filter(item => item.shiftDate.slice(0,10) >= today).slice(0,4), [shifts,today]);

  async function recordAttendance(action: "check-in" | "check-out") {
    setBusy(action); setNotice(""); setError("");
    try {
      await apiRequest("/api/attendance/"+action,{method:"POST",body:JSON.stringify({note:note.trim()})},organizationId);
      setNote(""); setNotice(action === "check-in" ? "Your check-in has been recorded." : "Your check-out has been recorded.");
      await loadPortal();
    } catch (e) { setError(e instanceof Error ? e.message : "Attendance could not be recorded."); }
    finally { setBusy(""); }
  }

  async function submitLeave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy("leave"); setNotice(""); setError("");
    try {
      await apiRequest("/api/leave-requests",{method:"POST",body:JSON.stringify({type:leaveType,startDate:leaveStart,endDate:leaveEnd,reason:leaveReason.trim()})},organizationId);
      setLeaveReason(""); setNotice("Your leave request has been submitted to HR."); await loadPortal();
    } catch (e) { setError(e instanceof Error ? e.message : "Leave request could not be submitted."); }
    finally { setBusy(""); }
  }

  async function downloadDocument(document: Document) {
    setBusy(document.id); setError("");
    try {
      const result = await apiRequest<{fileName:string;mimeType:string;fileBase64:string}>("/api/documents/"+document.id+"/download",{},organizationId);
      const binary = atob(result.fileBase64); const bytes = new Uint8Array(binary.length);
      for (let i=0;i<binary.length;i++) bytes[i]=binary.charCodeAt(i);
      const url = URL.createObjectURL(new Blob([bytes],{type:result.mimeType}));
      const link = window.document.createElement("a"); link.href=url; link.download=result.fileName; link.click(); URL.revokeObjectURL(url);
    } catch (e) { setError(e instanceof Error ? e.message : "Document download failed."); }
    finally { setBusy(""); }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy("profile"); setError(""); setNotice("");
    try { await updateProfile(profileName.trim(),profileEmail.trim()); setNotice("Your sign-in profile has been updated."); }
    catch (e) { setError(e instanceof Error ? e.message : "Profile update failed."); }
    finally { setBusy(""); }
  }

  const nav: Array<{id:Tab;label:string;icon:typeof Activity}> = [
    {id:"home",label:"Home",icon:Activity},{id:"attendance",label:"Attendance",icon:Clock3},{id:"leave",label:"Leave",icon:CalendarDays},
    {id:"schedule",label:"My shifts",icon:CalendarDays},{id:"documents",label:"Documents",icon:FileText},{id:"pay",label:"Payslips",icon:WalletCards},{id:"profile",label:"Profile",icon:UserRound},
  ];

  return <section className="employee-portal">
    <aside className={"ep-sidebar " + (mobileNavOpen ? "ep-sidebar-open" : "")}>
      <div className="ep-brand"><span className="ep-brand-mark">N</span><span><strong>nexora<span>.</span></strong><small>EMPLOYEE SPACE</small></span></div>
      <div className="ep-workspace"><span className="ep-workspace-icon"><BriefcaseBusiness size={17}/></span><span><strong>{organizationName}</strong><small>Personal workspace</small></span></div>
      <div className="ep-nav-label">MY WORKSPACE</div>
      <nav className="ep-nav" aria-label="Employee portal">{nav.map(item=><button type="button" key={item.id} className={tab===item.id?"active":""} onClick={()=>{setTab(item.id);setMobileNavOpen(false)}}><item.icon size={17}/><span>{item.label}</span>{tab===item.id&&<i/>}</button>)}</nav>
      <div className="ep-sidebar-bottom"><div className="ep-account-avatar">{(employee?.name||user?.name||"E").split(" ").map(part=>part[0]||"").join("").slice(0,2).toUpperCase()}</div><div className="ep-account-copy"><strong>{employee?.name||user?.name||"Employee"}</strong><small>{employee?.jobTitle||"Team member"}</small></div><span className="ep-account-status"/></div>
      <div className="ep-sidebar-foot">SECURE EMPLOYEE SELF-SERVICE</div>
    </aside>
    {mobileNavOpen&&<button type="button" className="ep-mobile-scrim" aria-label="Close employee navigation" onClick={()=>setMobileNavOpen(false)}/>}
    <main className="ep-main">
      <header className="ep-header"><div className="ep-header-title"><button type="button" className="ep-mobile-menu" aria-label="Open employee navigation" onClick={()=>setMobileNavOpen(true)}><Menu size={19}/></button><div><span className="ep-kicker">NEXORA / EMPLOYEE SELF-SERVICE</span><h2>{tab==="home" ? "Welcome back, "+(employee?.name?.split(" ")[0] || user?.name?.split(" ")[0] || "there") : nav.find(item=>item.id===tab)?.label}</h2><p>{organizationName} · Your personal workforce workspace</p></div></div><button className="btn secondary ep-refresh" onClick={()=>void loadPortal()} disabled={loading}><RefreshCw size={15}/> <span>{loading?"Refreshing…":"Refresh"}</span></button></header>
    {notice && <div className="ep-alert success"><CheckCircle2 size={16}/>{notice}<button onClick={()=>setNotice("")}>×</button></div>}
    {error && <div className="ep-alert error"><CircleAlert size={16}/>{error}<button onClick={()=>setError("")}>×</button></div>}
    {loading && !employee ? <div className="ep-empty">Loading your employee workspace…</div> : <>
      {tab==="home" && <>
        <div className="ep-summary"><article><span>Employment status</span><strong>{employee?.status?.replaceAll("_"," ") ?? "Not linked"}</strong></article><article><span>Pending leave</span><strong>{pendingLeave}</strong></article><article><span>Documents</span><strong>{documents.length}</strong></article><article><span>Approved payslips</span><strong>{statements.length}</strong></article></div>
        <div className="ep-grid"><article className="ep-card ep-wide"><div className="ep-card-heading"><div><span className="ep-kicker">TODAY</span><h3>Attendance</h3><p>{todayRecord?.checkInAt ? "Checked in at "+timeLabel(todayRecord.checkInAt) : "You have not checked in today."}</p></div><Clock3 size={21}/></div><div className="ep-actions"><input value={note} onChange={e=>setNote(e.target.value)} placeholder="Optional attendance note"/><button className="btn primary" disabled={!!busy||!!todayRecord?.checkInAt} onClick={()=>void recordAttendance("check-in")}>{busy==="check-in"?"Saving…":"Check in"}</button><button className="btn secondary" disabled={!!busy||!todayRecord?.checkInAt||!!todayRecord?.checkOutAt} onClick={()=>void recordAttendance("check-out")}>{busy==="check-out"?"Saving…":"Check out"}</button></div></article>
        <article className="ep-card"><div className="ep-card-heading"><div><span className="ep-kicker">TIME OFF</span><h3>Leave balance</h3></div><CalendarDays size={21}/></div>{balances.length?balances.slice(0,3).map(item=><div className="ep-balance" key={item.type}><span>{item.type.replaceAll("_"," ")}</span><strong>{item.remainingDays} days left</strong></div>):<p className="ep-muted">No leave policies have been configured.</p>}<button className="ep-link" onClick={()=>setTab("leave")}>Manage leave <ArrowRight size={14}/></button></article>
        <article className="ep-card"><div className="ep-card-heading"><div><span className="ep-kicker">UP NEXT</span><h3>Upcoming shifts</h3></div><CalendarDays size={21}/></div>{upcomingShifts.length?upcomingShifts.map(shift=><div className="ep-list-row" key={shift.id}><div><strong>{dateLabel(shift.shiftDate)}</strong><small>{shift.template?.name ?? "Scheduled shift"}</small></div><span>{timeLabel(shift.startAt)} – {timeLabel(shift.endAt)}</span></div>):<p className="ep-muted">No upcoming shifts assigned.</p>}<button className="ep-link" onClick={()=>setTab("schedule")}>View schedule <ArrowRight size={14}/></button></article></div>
      </>}
      {tab==="attendance" && <article className="ep-card"><h3>My attendance history</h3><p className="ep-muted">Your recorded check-ins and check-outs for this month.</p><div className="ep-table-wrap"><table><thead><tr><th>Date</th><th>Check in</th><th>Check out</th><th>Note</th></tr></thead><tbody>{attendance.map(item=><tr key={item.id}><td>{dateLabel(item.date)}</td><td>{timeLabel(item.checkInAt)}</td><td>{timeLabel(item.checkOutAt)}</td><td>{item.note||"—"}</td></tr>)}</tbody></table>{!attendance.length&&<div className="ep-empty">No attendance records found for this month.</div>}</div></article>}
      {tab==="leave" && <div className="ep-grid"><article className="ep-card"><h3>Request time off</h3><form className="ep-form" onSubmit={submitLeave}><label>Leave type<select value={leaveType} onChange={e=>setLeaveType(e.target.value)}>{["ANNUAL","SICK","PERSONAL","MATERNITY","PATERNITY","UNPAID","OTHER"].map(type=><option key={type} value={type}>{type.replaceAll("_"," ")}</option>)}</select></label><div className="ep-form-row"><label>Start date<input type="date" value={leaveStart} onChange={e=>setLeaveStart(e.target.value)} required/></label><label>End date<input type="date" value={leaveEnd} min={leaveStart} onChange={e=>setLeaveEnd(e.target.value)} required/></label></div><label>Reason<textarea rows={3} maxLength={1000} value={leaveReason} onChange={e=>setLeaveReason(e.target.value)} placeholder="Add a short explanation (optional)"/></label><button className="btn primary" disabled={busy==="leave"}>{busy==="leave"?"Submitting…":"Submit leave request"}</button></form></article><article className="ep-card"><h3>My leave balances</h3>{balances.length?balances.map(item=><div className="ep-balance" key={item.type}><span>{item.type.replaceAll("_"," ")}</span><strong>{item.remainingDays} / {item.entitlement} days</strong></div>):<p className="ep-muted">Your HR team has not configured leave policies yet.</p>}</article><article className="ep-card ep-wide"><h3>Request history</h3><div className="ep-table-wrap"><table><thead><tr><th>Type</th><th>Dates</th><th>Status</th><th>HR note</th></tr></thead><tbody>{leave.map(item=><tr key={item.id}><td>{item.type.replaceAll("_"," ")}</td><td>{dateLabel(item.startDate)} – {dateLabel(item.endDate)}</td><td><span className={"ep-status "+item.status.toLowerCase()}>{item.status}</span></td><td>{item.reviewNote||"—"}</td></tr>)}</tbody></table>{!leave.length&&<div className="ep-empty">You have not submitted any leave requests.</div>}</div></article></div>}
      {tab==="schedule" && <article className="ep-card"><h3>My shift schedule</h3><p className="ep-muted">Shifts assigned to your employee account over the next 30 days.</p>{shifts.length?shifts.map(shift=><div className="ep-shift" key={shift.id}><div><strong>{dateLabel(shift.shiftDate)}</strong><small>{shift.template?.name??"Scheduled shift"}</small></div><div><strong>{timeLabel(shift.startAt)} – {timeLabel(shift.endAt)}</strong><small>{shift.status.replaceAll("_"," ")}</small></div></div>):<div className="ep-empty">No shifts have been assigned to you.</div>}</article>}
      {tab==="documents" && <article className="ep-card"><h3>My documents</h3><p className="ep-muted">Private documents shared with your employee record.</p>{documents.map(doc=><div className="ep-document" key={doc.id}><div className="ep-document-icon"><FileText size={19}/></div><div className="ep-document-info"><strong>{doc.title}</strong><small>{doc.fileName} · {(doc.sizeBytes/1024).toFixed(0)} KB · {doc.category.replaceAll("_"," ")}</small>{doc.expiresAt&&<small>Expires {dateLabel(doc.expiresAt)}</small>}</div><button className="btn secondary" disabled={busy===doc.id} onClick={()=>void downloadDocument(doc)}><Download size={14}/>{busy===doc.id?"Loading…":"Download"}</button></div>)}{!documents.length&&<div className="ep-empty">No documents have been shared with you yet.</div>}</article>}
      {tab==="pay" && <article className="ep-card"><h3>My payslips</h3><p className="ep-muted">Only approved payroll statements are shown here.</p>{statements.map(item=><div className="ep-pay-row" key={item.id}><div><strong>{dateLabel(item.run.periodStart)} – {dateLabel(item.run.periodEnd)}</strong><small>Approved {item.run.approvedAt?dateLabel(item.run.approvedAt):"—"}</small><small>Gross {money(item.grossPay,item.run.currency)} · Deductions {money(item.deductions,item.run.currency)}</small></div><strong>{money(item.netPay,item.run.currency)}</strong></div>)}{!statements.length&&<div className="ep-empty">No approved payslips are available yet.</div>}<p className="ep-footnote">Amounts reflect values approved and entered by your payroll team. Nexora does not independently calculate statutory deductions.</p></article>}
      {tab==="profile" && <div className="ep-grid"><article className="ep-card"><h3>Employment record</h3><div className="ep-profile-list"><span>Employee name<strong>{employee?.name??"—"}</strong></span><span>Work email<strong>{employee?.email??"—"}</strong></span><span>Job title<strong>{employee?.jobTitle??"—"}</strong></span><span>Department<strong>{employee?.department??"—"}</strong></span><span>Status<strong>{employee?.status?.replaceAll("_"," ")??"—"}</strong></span><span>Workspace<strong>{organizationName}</strong></span></div><p className="ep-footnote">Employment details are maintained by HR. Contact HR to correct your job title, department or employment status.</p></article><article className="ep-card"><h3>Sign-in account</h3><form className="ep-form" onSubmit={saveProfile}><label>Full name<input value={profileName} onChange={e=>setProfileName(e.target.value)} minLength={2} maxLength={100} required/></label><label>Email address<input type="email" value={profileEmail} onChange={e=>setProfileEmail(e.target.value)} required/></label><button className="btn primary" disabled={busy==="profile"}>{busy==="profile"?"Saving…":"Save account details"}</button></form></article></div>}
    </>}
    </main>
  </section>;
}

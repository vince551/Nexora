import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Activity, CalendarDays, Clock3, FileText, WalletCards, UserRound, ArrowRight, Download, CheckCircle2, CircleAlert, RefreshCw, Menu, Bell, ClipboardList, Target, Headset, Check, Mail, LogOut, Camera, Building2, Megaphone, Users, Pencil, ImagePlus } from "lucide-react";
import nexoraLogo from "../logo.jpg";
import { apiRequest } from "./lib/api";
import { CompanyIdentity } from "./Identity";
import "./employee-portal.css";

type UserInfo = { name: string; email: string; profileImageData?: string | null };
type Employee = { id: string; name: string; email: string; jobTitle: string; department: string; status: string; recordCreatedAt: string; accountLinked: boolean; accountEmail: string | null };
type Attendance = { id: string; date: string; checkInAt: string | null; checkOutAt: string | null; note: string };
type Leave = { id: string; type: string; startDate: string; endDate: string; reason: string; status: string; reviewNote: string; createdAt: string };
type Shift = { id: string; shiftDate: string; startAt: string; endAt: string; status: string; template?: { name: string; color: string } | null };
type ShiftSwapRequest = { id: string; shiftId: string; status: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED"; note: string; reviewNote: string };
type TimesheetDay = { date: string; checkInAt: string | null; checkOutAt: string | null; breakMinutes: number; workedMinutes: number; regularMinutes: number; overtimeMinutes: number; lateMinutes: number; earlyDepartureMinutes: number; missingCheckout: boolean };
type Timesheet = { id: string; periodStart: string; periodEnd: string; regularMinutes: number; overtimeMinutes: number; lateMinutes: number; earlyDepartureMinutes: number; missingCheckoutDays: number; dailyBreakdown: TimesheetDay[]; status: "DRAFT" | "SUBMITTED" | "APPROVED" | "REJECTED"; reviewNote: string };
type Document = { id: string; title: string; fileName: string; mimeType: string; sizeBytes: number; category: string; expiresAt: string | null; createdAt: string };
type Statement = { id: string; grossPay: string | number; deductions: string | number; netPay: string | number; notes: string; run: { id: string; periodStart: string; periodEnd: string; currency: string; approvedAt: string | null } };
type NoticeItem = { id:string; title:string; message:string; readAt:string|null; createdAt:string };
type TaskItem = { id:string; title:string; description:string; dueDate:string|null; status:string; completedAt:string|null };
type GoalItem = { id:string; title:string; description:string; dueDate:string|null; progress:number; status:string };
type ReviewItem = { id:string; reviewPeriod:string; rating:number; summary:string; strengths:string; improvements:string; nextPeriodGoals:string; publishedAt:string };
type DepartmentInfo = { id:string; name:string; description:string; profileImageData:string|null; headEmployeeId:string|null; employeeCount:number; employees:Array<{id:string;name:string;email:string;jobTitle:string;department:string;status:string;user?:{profileImageData?:string|null}|null}>; announcements:Array<{id:string;title:string;message:string;createdAt:string;author:{name:string;profileImageData?:string|null}}> };
type Tab = "home" | "department" | "attendance" | "calendar" | "leave" | "schedule" | "timesheets" | "tasks" | "performance" | "updates" | "documents" | "pay" | "help" | "profile";

export default function EmployeePortal({ organizationId, organizationName, organizationLogo, user, updateProfile, onSignOut }: {
  organizationId: string; organizationName: string; organizationLogo?: string | null; user: UserInfo | null;
  updateProfile: (name: string, email: string, profileImageData?: string | null) => Promise<void>; onSignOut: () => void;
}) {
  const [tab, setTab] = useState<Tab>("home");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [department, setDepartment] = useState<DepartmentInfo | null>(null);
  const [departmentTitle, setDepartmentTitle] = useState("");
  const [departmentMessage, setDepartmentMessage] = useState("");
  const [departmentEditName, setDepartmentEditName] = useState("");
  const [departmentEditDescription, setDepartmentEditDescription] = useState("");
  const [departmentEditPhoto, setDepartmentEditPhoto] = useState<string | null>(null);
  const [attendance, setAttendance] = useState<Attendance[]>([]);
  const [calendarAttendance, setCalendarAttendance] = useState<Attendance[]>([]);
  const [calendarShifts, setCalendarShifts] = useState<Shift[]>([]);
  const [calendarLoading, setCalendarLoading] = useState(false);
  const [leave, setLeave] = useState<Leave[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [timesheets, setTimesheets] = useState<Timesheet[]>([]);
  const [shiftSwapRequests, setShiftSwapRequests] = useState<ShiftSwapRequest[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [statements, setStatements] = useState<Statement[]>([]);
  const [balances, setBalances] = useState<Array<{type:string; entitlement:number; usedDays:number; pendingDays:number; remainingDays:number; isPaid:boolean}>>([]);
  const [notifications,setNotifications]=useState<NoticeItem[]>([]); const [tasks,setTasks]=useState<TaskItem[]>([]); const [goals,setGoals]=useState<GoalItem[]>([]); const [reviews,setReviews]=useState<ReviewItem[]>([]);
  const [calendarMonth,setCalendarMonth]=useState(`${new Date().getFullYear()}-${String(new Date().getMonth()+1).padStart(2,"0")}`); const [supportCategory,setSupportCategory]=useState("OTHER"); const [supportSubject,setSupportSubject]=useState(""); const [supportMessage,setSupportMessage]=useState("");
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
  const [profilePhoto, setProfilePhoto] = useState<string | null>(user?.profileImageData ?? null);
  const portalLoadSequence = useRef(0);

  const localDate = (value: Date) => `${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,"0")}-${String(value.getDate()).padStart(2,"0")}`;
  const localMonth = (value: Date) => `${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,"0")}`;
  const today = localDate(new Date());
  const monthStart = new Date(); monthStart.setDate(1);
  const from = localDate(monthStart);
  const to = localDate(new Date(monthStart.getFullYear(), monthStart.getMonth()+1, 0));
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
      apiRequest<{shifts:Shift[]}>("/api/shifts?from="+today+"&to="+localDate(new Date(Date.now()+30*86400000)), {}, organizationId),
      apiRequest<{documents:Document[]}>("/api/documents", {}, organizationId),
      apiRequest<{statements:Statement[]}>("/api/my-payroll-statements", {}, organizationId),
      apiRequest<{balances:Array<{leaveTypes:Array<{type:string;entitlement:number;usedDays:number;pendingDays:number;remainingDays:number;isPaid:boolean}>}>}>("/api/leave-balances?year="+new Date().getFullYear(), {}, organizationId),
      apiRequest<{notifications:NoticeItem[]}>("/api/notifications",{},organizationId),
      apiRequest<{tasks:TaskItem[]}>("/api/onboarding-tasks",{},organizationId),
      apiRequest<{goals:GoalItem[]}>("/api/performance-goals",{},organizationId),
      apiRequest<{reviews:ReviewItem[]}>("/api/performance-reviews",{},organizationId),
      apiRequest<{requests:ShiftSwapRequest[]}>("/api/shift-swaps",{},organizationId),
      apiRequest<{timesheets:Timesheet[]}>("/api/timesheets",{},organizationId),
      apiRequest<{departments:DepartmentInfo[]}>("/api/departments",{},organizationId),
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
    if (tasks[7].status === "fulfilled") setNotifications(tasks[7].value.notifications);
    if (tasks[8].status === "fulfilled") setTasks(tasks[8].value.tasks);
    if (tasks[9].status === "fulfilled") setGoals(tasks[9].value.goals);
    if (tasks[10].status === "fulfilled") setReviews(tasks[10].value.reviews);
    if (tasks[11].status === "fulfilled") setShiftSwapRequests(tasks[11].value.requests);
    if (tasks[12].status === "fulfilled") setTimesheets(tasks[12].value.timesheets);
    if (tasks[13].status === "fulfilled") { const current = tasks[13].value.departments[0] ?? null; setDepartment(current); setDepartmentEditName(current?.name ?? ""); setDepartmentEditDescription(current?.description ?? ""); setDepartmentEditPhoto(current?.profileImageData ?? null); }
    setLoading(false);
  }, [organizationId, from, to, today]);

  useEffect(() => {
    setEmployee(null); setDepartment(null); setAttendance([]); setCalendarAttendance([]); setCalendarShifts([]); setLeave([]); setShifts([]); setTimesheets([]); setShiftSwapRequests([]); setDocuments([]); setStatements([]); setBalances([]); setError(""); setNotice("");
  }, [organizationId]);
  useEffect(() => { void loadPortal(); return () => { portalLoadSequence.current += 1; }; }, [loadPortal]);
  useEffect(() => { setProfileName(user?.name ?? ""); setProfileEmail(user?.email ?? ""); }, [user?.name,user?.email]);
  useEffect(() => {
    const [year, month] = calendarMonth.split("-").map(Number);
    const start = calendarMonth + "-01";
    const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0,10);
    let active = true;
    setCalendarLoading(true);
    Promise.all([
      apiRequest<{records:Attendance[]}>("/api/my-attendance-history?from="+start+"&to="+end, {}, organizationId),
      apiRequest<{shifts:Shift[]}>("/api/shifts?from="+start+"&to="+end, {}, organizationId),
    ]).then(([attendanceResult, shiftResult]) => {
      if (!active) return;
      setCalendarAttendance(attendanceResult.records);
      setCalendarShifts(shiftResult.shifts);
    }).catch(() => { if (active) setError("Attendance calendar could not be refreshed."); })
      .finally(() => { if (active) setCalendarLoading(false); });
    return () => { active = false; };
  }, [calendarMonth, organizationId]);

  const todayRecord = attendance.find(item => item.date.slice(0,10) === today);
  const pendingLeave = leave.filter(item => item.status === "PENDING").length;
  const upcomingShifts = useMemo(() => shifts.filter(item => item.shiftDate.slice(0,10) >= today).slice(0,4), [shifts,today]);
  const unreadCount=notifications.filter(item=>!item.readAt).length;
  const calendarDays=useMemo(()=>{
    const [y,m]=calendarMonth.split("-").map(Number);
    const count=new Date(y,m,0).getDate();
    const firstWeekday=new Date(y,m-1,1).getDay();
    const shiftByDate=new Map(calendarShifts.map(shift=>[shift.shiftDate.slice(0,10),shift]));
    return Array.from({length:count},(_,i)=>{
      const key=[y,String(m).padStart(2,"0"),String(i+1).padStart(2,"0")].join("-");
      const weekday=new Date(y,m-1,i+1).getDay();
      const records=calendarAttendance.filter(item=>item.date.slice(0,10)===key);
      const record=records.find(item=>item.checkInAt) ?? records[0];
      const approvedLeave=leave.filter(item=>item.status==="APPROVED"&&item.startDate.slice(0,10)<=key&&item.endDate.slice(0,10)>=key);
      const shift=shiftByDate.get(key);
      const late=!!(record?.checkInAt&&shift?.startAt&&new Date(record.checkInAt).getTime()>new Date(shift.startAt).getTime());
      const absent=key<today&&!!shift&&!record?.checkInAt&&!approvedLeave.length;
      const status=record?.checkInAt?(late?"late":"present"):approvedLeave.length?"leave":absent?"absent":"";
      return {key,day:i+1,weekday,weekIndex:Math.floor((firstWeekday+i)/7),records,record,approvedLeave,shift,late,absent,status};
    });
  },[calendarMonth,calendarAttendance,calendarShifts,leave,today]);
  const attendanceInsights=useMemo(()=>{
    const scheduledDays=calendarDays.filter(day=>day.shift&&!day.approvedLeave.length);
    // Do not count future shifts as missed attendance in the current month's rate.
    const elapsedScheduledDays=scheduledDays.filter(day=>day.key<=today);
    const attendedDays=elapsedScheduledDays.filter(day=>day.record?.checkInAt);
    const lateDays=calendarDays.filter(day=>day.late);
    const approvedLeaveDays=calendarDays.filter(day=>day.approvedLeave.length&&new Date(day.key+"T00:00:00").getDay()!==0&&new Date(day.key+"T00:00:00").getDay()!==6);
    const completedDays=calendarAttendance.filter(item=>item.checkInAt&&item.checkOutAt).length;
    const weeks=new Map<number,{label:string;scheduled:number;attended:number;late:number}>();
    calendarDays.forEach(day=>{
      const index=day.weekIndex;
      if(!weeks.has(index))weeks.set(index,{label:"Week "+(index+1),scheduled:0,attended:0,late:0});
      const week=weeks.get(index)!;
      if(day.key<=today&&day.shift&&!day.approvedLeave.length){week.scheduled++;if(day.record?.checkInAt)week.attended++;if(day.late)week.late++;}
    });
    return {
      attendanceRate:scheduledDays.length?Math.round(attendedDays.length/scheduledDays.length*100):null,
      lateCount:lateDays.length,
      leaveDays:approvedLeaveDays.length,
      completedDays,
      weeks:Array.from(weeks.values()).filter(week=>week.scheduled>0),
    };
  },[calendarDays,calendarAttendance]);

  async function recordAttendance(action: "check-in" | "check-out") {
    setBusy(action); setNotice(""); setError("");
    try {
      await apiRequest("/api/attendance/"+action,{method:"POST",body:JSON.stringify({note:note.trim()})},organizationId);
      setNote(""); setNotice(action === "check-in" ? "Your check-in has been recorded." : "Your check-out has been recorded.");
      await loadPortal();
    } catch (e) { setError(e instanceof Error ? e.message : "Attendance could not be recorded."); }
    finally { setBusy(""); }
  }

  async function submitTimesheet(timesheet:Timesheet) {
    setBusy("timesheet:"+timesheet.id); setNotice(""); setError("");
    try {
      await apiRequest("/api/timesheets/"+timesheet.id+"/submit",{method:"POST"},organizationId);
      setNotice("Your weekly timesheet has been submitted to HR for review.");
      await loadPortal();
    } catch (e) { setError(e instanceof Error ? e.message : "Timesheet could not be submitted."); }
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
    try { await updateProfile(profileName.trim(),profileEmail.trim(),profilePhoto); setNotice("Your sign-in profile and photo have been updated."); }
    catch (e) { setError(e instanceof Error ? e.message : "Profile update failed."); }
    finally { setBusy(""); }
  }

  async function updateTaskStatus(task:TaskItem,status:string){setBusy(task.id);setError("");try{await apiRequest("/api/onboarding-tasks/"+task.id,{method:"PATCH",body:JSON.stringify({status})},organizationId);setTasks(current=>current.map(item=>item.id===task.id?{...item,status,completedAt:status==="COMPLETED"?new Date().toISOString():null}:item));setNotice("Task status updated.");}catch(e){setError(e instanceof Error?e.message:"Could not update task.");}finally{setBusy("");}}
  async function updateGoalProgress(goal:GoalItem,progress:number){setBusy(goal.id);setError("");try{await apiRequest("/api/performance-goals/"+goal.id,{method:"PATCH",body:JSON.stringify({progress})},organizationId);setGoals(current=>current.map(item=>item.id===goal.id?{...item,progress}:item));setNotice("Goal progress saved.");}catch(e){setError(e instanceof Error?e.message:"Could not update goal progress.");}finally{setBusy("");}}
  async function markNoticeRead(item:NoticeItem){try{if(!item.readAt)await apiRequest("/api/notifications/"+item.id+"/read",{method:"PATCH"},organizationId);setNotifications(current=>current.map(n=>n.id===item.id?{...n,readAt:n.readAt??new Date().toISOString()}:n));}catch(e){setError(e instanceof Error?e.message:"Could not update notification.");}}
  async function requestShiftSwap(shift: Shift) {
    const note = window.prompt("Why do you need to swap this shift?");
    if (note === null || !note.trim()) return;
    setBusy("swap:" + shift.id); setError(""); setNotice("");
    try {
      await apiRequest("/api/shift-swaps", { method: "POST", body: JSON.stringify({ shiftId: shift.id, note: note.trim() }) }, organizationId);
      const result = await apiRequest<{requests:ShiftSwapRequest[]}>("/api/shift-swaps", {}, organizationId);
      setShiftSwapRequests(result.requests);
      setNotice("Your shift swap request has been sent to HR for review.");
    } catch (e) { setError(e instanceof Error ? e.message : "Shift swap request could not be submitted."); }
    finally { setBusy(""); }
  }

  async function submitSupport(event:FormEvent<HTMLFormElement>){event.preventDefault();setBusy("support");setError("");try{const result=await apiRequest<{ticket:{reference:string}}>("/api/support/tickets",{method:"POST",body:JSON.stringify({name:employee?.name||user?.name||"Employee",email:user?.email||employee?.email||"",category:supportCategory,subject:supportSubject.trim(),message:supportMessage.trim()})},organizationId);setNotice("Support request recorded. Reference: "+result.ticket.reference);setSupportSubject("");setSupportMessage("");}catch(e){setError(e instanceof Error?e.message:"Support request could not be submitted.");}finally{setBusy("");}}

  const nav: Array<{id:Tab;label:string;icon:typeof Activity}> = [
    {id:"home",label:"Home",icon:Activity},...(department?[{id:"department" as Tab,label:"My department",icon:Building2}]:[]),{id:"attendance",label:"Attendance",icon:Clock3},{id:"calendar",label:"Attendance calendar",icon:CalendarDays},{id:"leave",label:"Leave",icon:CalendarDays},
    {id:"schedule",label:"My shifts",icon:CalendarDays},{id:"timesheets",label:"Timesheets",icon:Clock3},{id:"tasks",label:"My tasks",icon:ClipboardList},{id:"performance",label:"Performance",icon:Target},{id:"updates",label:"Updates",icon:Bell},{id:"documents",label:"Documents",icon:FileText},{id:"pay",label:"Payslips",icon:WalletCards},{id:"help",label:"Help & Support",icon:Headset},{id:"profile",label:"Profile",icon:UserRound},
  ];

  return <section className="employee-portal">
    <aside className={"ep-sidebar " + (mobileNavOpen ? "ep-sidebar-open" : "")}>
      <div className="ep-brand"><span className="ep-brand-mark"><img src={nexoraLogo} alt="Nexora" /></span><span><strong>nexora<span>.</span></strong><small>EMPLOYEE SPACE</small></span></div>
      <div className="ep-workspace"><CompanyIdentity name={organizationName} logoData={organizationLogo} subtitle="Personal workspace" /></div>
      <div className="ep-nav-label">MY WORKSPACE</div>
      <nav className="ep-nav" aria-label="Employee portal">{nav.map(item=><button type="button" key={item.id} className={tab===item.id?"active":""} onClick={()=>{setTab(item.id);setMobileNavOpen(false)}}><item.icon size={17}/><span>{item.label}</span>{tab===item.id&&<i/>}</button>)}</nav>
      <div className="ep-sidebar-bottom"><div className="ep-account-avatar">{user?.profileImageData?<img src={user.profileImageData} alt="" />:(employee?.name||user?.name||"E").split(" ").map(part=>part[0]||"").join("").slice(0,2).toUpperCase()}</div><div className="ep-account-copy"><strong>{employee?.name||user?.name||"Employee"}</strong><small>{employee?.jobTitle||"Team member"}</small></div><span className="ep-account-status"/><button type="button" className="ep-signout" onClick={onSignOut} aria-label="Sign out" title="Sign out"><LogOut size={16}/></button></div>
      <div className="ep-sidebar-foot">SECURE EMPLOYEE SELF-SERVICE</div>
    </aside>
    {mobileNavOpen&&<button type="button" className="ep-mobile-scrim" aria-label="Close employee navigation" onClick={()=>setMobileNavOpen(false)}/>}
    <main className="ep-main">
      <div className="ep-topbar"><button type="button" className="ep-topbar-menu" aria-label="Open navigation" onClick={()=>setMobileNavOpen(true)}><Menu size={19}/></button><div className="ep-breadcrumbs"><span>Workspace</span><b>/</b><strong>{nav.find(item=>item.id===tab)?.label||"Home"}</strong></div><div className="ep-topbar-actions"><div className="ep-notification-wrap"><button type="button" className="ep-topbar-icon" aria-label="Notifications" aria-expanded={notificationOpen} onClick={()=>setNotificationOpen(open=>!open)}><Bell size={17}/>{unreadCount>0&&<i/>}</button>{notificationOpen&&<><button type="button" className="ep-notification-dismiss" aria-label="Close notifications" onClick={()=>setNotificationOpen(false)}/><div className="ep-notification-menu"><div className="ep-notification-head"><div><strong>Notifications</strong><small>{unreadCount?`${unreadCount} unread update${unreadCount===1?"":"s"}`:"Your latest updates"}</small></div><button type="button" onClick={()=>setNotificationOpen(false)} aria-label="Close notifications">×</button></div>{notifications.length===0?<div className="ep-notification-empty"><Bell size={20}/><strong>You’re all caught up</strong><small>New employee updates will appear here.</small></div>:<div className="ep-notification-list">{notifications.slice(0,8).map(item=><button type="button" key={item.id} className={"ep-notification-item "+(!item.readAt?"unread":"")} onClick={()=>{void markNoticeRead(item);setTab("updates");setNotificationOpen(false)}}><span className="ep-notification-dot"/><span><strong>{item.title}</strong><small>{item.message}</small><time>{new Date(item.createdAt).toLocaleString([], {dateStyle:"short",timeStyle:"short"})}</time></span></button>)}</div>}<button type="button" className="ep-notification-footer" onClick={()=>{setTab("updates");setNotificationOpen(false)}}>View all updates <ArrowRight size={14}/></button></div></>}</div><span className="ep-topbar-divider"/><button type="button" className="ep-topbar-profile" aria-label="Open profile" onClick={()=>setTab("profile")}>{user?.profileImageData?<img src={user.profileImageData} alt="Profile"/>:<span>{(user?.name||"E").split(" ").map(part=>part[0]||"").join("").slice(0,2).toUpperCase()}</span>}</button></div></div>
      <header className="ep-header"><div className="ep-header-title"><div><span className="ep-kicker">NEXORA / EMPLOYEE SELF-SERVICE</span><h2>{tab==="home" ? "Welcome back, "+(employee?.name?.split(" ")[0] || user?.name?.split(" ")[0] || "there") : nav.find(item=>item.id===tab)?.label}</h2><p>{organizationName} · Your personal workforce workspace</p></div></div></header>
    {notice && <div className="ep-alert success"><CheckCircle2 size={16}/>{notice}<button onClick={()=>setNotice("")}>×</button></div>}
    {error && <div className="ep-alert error"><CircleAlert size={16}/>{error}<button onClick={()=>setError("")}>×</button></div>}
    {loading && !employee ? <div className="ep-empty">Loading your employee workspace…</div> : <>
      {tab==="home" && <>
        <div className="ep-summary"><article><span>Employment status</span><strong>{employee?.status?.replaceAll("_"," ") ?? "Not linked"}</strong></article><article><span>Pending leave</span><strong>{pendingLeave}</strong></article><article><span>Documents</span><strong>{documents.length}</strong></article><article><span>Approved payslips</span><strong>{statements.length}</strong></article></div>
        <div className="ep-grid"><article className="ep-card ep-wide"><div className="ep-card-heading"><div><span className="ep-kicker">TODAY</span><h3>Attendance</h3><p>{todayRecord?.checkInAt ? "Checked in at "+timeLabel(todayRecord.checkInAt) : "You have not checked in today."}</p></div><Clock3 size={21}/></div><div className="ep-actions"><input value={note} onChange={e=>setNote(e.target.value)} placeholder="Optional attendance note"/><button className="btn primary" disabled={!!busy||!!todayRecord?.checkInAt} onClick={()=>void recordAttendance("check-in")}>{busy==="check-in"?"Saving…":"Check in"}</button><button className="btn secondary" disabled={!!busy||!todayRecord?.checkInAt||!!todayRecord?.checkOutAt} onClick={()=>void recordAttendance("check-out")}>{busy==="check-out"?"Saving…":"Check out"}</button></div></article>
        <article className="ep-card"><div className="ep-card-heading"><div><span className="ep-kicker">TIME OFF</span><h3>Leave balance</h3></div><CalendarDays size={21}/></div>{balances.length?balances.slice(0,3).map(item=><div className="ep-balance" key={item.type}><span>{item.type.replaceAll("_"," ")}</span><strong>{item.remainingDays} days left</strong></div>):<p className="ep-muted">No leave policies have been configured.</p>}<button className="ep-link" onClick={()=>setTab("leave")}>Manage leave <ArrowRight size={14}/></button></article>
        <article className="ep-card"><div className="ep-card-heading"><div><span className="ep-kicker">UP NEXT</span><h3>Upcoming shifts</h3></div><CalendarDays size={21}/></div>{upcomingShifts.length?upcomingShifts.map(shift=><div className="ep-list-row" key={shift.id}><div><strong>{dateLabel(shift.shiftDate)}</strong><small>{shift.template?.name ?? "Scheduled shift"}</small></div><span>{timeLabel(shift.startAt)} – {timeLabel(shift.endAt)}</span></div>):<p className="ep-muted">No upcoming shifts assigned.</p>}<button className="ep-link" onClick={()=>setTab("schedule")}>View schedule <ArrowRight size={14}/></button></article></div>
      </>}
      {tab==="department" && department && <section className="ep-department-view">
        <article className="ep-card ep-department-hero">
          <div className="ep-department-brand">{department.profileImageData?<img src={department.profileImageData} alt={department.name}/>:<Building2 size={30}/>}</div>
          <div className="ep-department-title"><span className="ep-kicker">YOUR TEAM</span><h3>{department.name}</h3><p>{department.description||"Your department workspace and team updates."}</p><small>{department.employeeCount} team members · {department.headEmployeeId===employee?.id?"You lead this department":"Department team"}</small></div>
        </article>
        {department.headEmployeeId===employee?.id && <article className="ep-card">
          <div className="ep-card-heading"><div><h3>Department settings</h3><p>Update your department profile and information.</p></div><Pencil size={19}/></div>
          <form className="ep-department-form" onSubmit={async event=>{event.preventDefault();setBusy("department-save");setError("");try{await apiRequest("/api/departments/"+department.id,{method:"PATCH",body:JSON.stringify({name:departmentEditName.trim(),description:departmentEditDescription.trim(),profileImageData:departmentEditPhoto})},organizationId);setNotice("Department information updated.");await loadPortal();}catch(e){setError(e instanceof Error?e.message:"Department details could not be saved.");}finally{setBusy("");}}}>
            <label>Department name<input required minLength={2} maxLength={100} value={departmentEditName} onChange={e=>setDepartmentEditName(e.target.value)}/></label>
            <label>Description<textarea maxLength={500} value={departmentEditDescription} onChange={e=>setDepartmentEditDescription(e.target.value)}/></label>
            <label className="ep-department-upload"><ImagePlus size={15}/> Department profile picture<input type="file" accept="image/png,image/jpeg,image/webp" onChange={event=>{const file=event.target.files?.[0];if(!file)return;if(file.size>1024*1024){setError("Department image must be under 1 MB.");return;}const reader=new FileReader();reader.onload=()=>setDepartmentEditPhoto(typeof reader.result==="string"?reader.result:null);reader.readAsDataURL(file);}}/></label>
            {departmentEditPhoto&&<div className="ep-department-photo-preview"><img src={departmentEditPhoto} alt="Department preview"/><button type="button" className="btn secondary" onClick={()=>setDepartmentEditPhoto(null)}>Remove photo</button></div>}
            <button className="btn primary" type="submit" disabled={busy==="department-save"}>{busy==="department-save"?"Saving…":"Save department"}</button>
          </form>
        </article>}
        {department.headEmployeeId===employee?.id && <article className="ep-card">
          <div className="ep-card-heading"><div><h3>Team announcement</h3><p>Publish an update to everyone in {department.name}.</p></div><Megaphone size={20}/></div>
          <form className="ep-department-form" onSubmit={async event=>{event.preventDefault();setBusy("announcement");setError("");try{await apiRequest("/api/departments/"+department.id+"/announcements",{method:"POST",body:JSON.stringify({title:departmentTitle.trim(),message:departmentMessage.trim()})},organizationId);setDepartmentTitle("");setDepartmentMessage("");setNotice("Announcement published to department members.");await loadPortal();}catch(e){setError(e instanceof Error?e.message:"Announcement could not be published.");}finally{setBusy("");}}}>
            <label>Announcement title<input required minLength={3} maxLength={120} value={departmentTitle} onChange={e=>setDepartmentTitle(e.target.value)} placeholder="e.g. Weekly team meeting"/></label>
            <label>Message<textarea required minLength={3} maxLength={5000} value={departmentMessage} onChange={e=>setDepartmentMessage(e.target.value)} placeholder="Write an update for your team…"/></label>
            <button className="btn primary" type="submit" disabled={busy==="announcement"}>{busy==="announcement"?"Publishing…":"Publish announcement"}</button>
          </form>
        </article>}
        <article className="ep-card">
          <div className="ep-card-heading"><div><h3>Department announcements</h3><p>Updates shared with your team.</p></div><Bell size={19}/></div>
          {department.announcements.length?department.announcements.map(item=><div className="ep-department-announcement" key={item.id}><div><strong>{item.title}</strong><small>{item.author.name} · {new Date(item.createdAt).toLocaleString([], {dateStyle:"medium",timeStyle:"short"})}</small></div><p>{item.message}</p></div>):<p className="ep-muted">No announcements have been published yet.</p>}
        </article>
        <article className="ep-card">
          <div className="ep-card-heading"><div><h3>Department members</h3><p>People currently assigned to your department.</p></div><Users size={19}/></div>
          <div className="ep-department-members">{department.employees.map(person=><div className="ep-department-member" key={person.id}><span className="ep-department-member-avatar">{person.user?.profileImageData?<img src={person.user.profileImageData} alt=""/>:person.name.split(" ").map(part=>part[0]||"").join("").slice(0,2).toUpperCase()}</span><span><strong>{person.name}</strong><small>{person.jobTitle} · {person.status.replaceAll("_"," ")}</small></span>{department.headEmployeeId===employee?.id&&<button type="button" className="ep-member-edit" onClick={async()=>{const name=window.prompt("Employee name",person.name);if(name===null)return;const jobTitle=window.prompt("Job title",person.jobTitle);if(jobTitle===null)return;setBusy("member:"+person.id);try{await apiRequest("/api/departments/"+department.id+"/employees/"+person.id,{method:"PATCH",body:JSON.stringify({name:name.trim(),jobTitle:jobTitle.trim()})},organizationId);setNotice("Department member updated.");await loadPortal();}catch(e){setError(e instanceof Error?e.message:"Employee details could not be updated.");}finally{setBusy("");}}} disabled={busy==="member:"+person.id} aria-label={"Edit "+person.name}><Pencil size={15}/></button>}</div>)}</div>
        </article>
      </section>}
      {tab==="calendar" && <article className="ep-card ep-attendance-calendar-card"><div className="ep-card-heading"><div><h3>Attendance calendar</h3><p>Attendance, scheduled absences and approved time off.</p></div><CalendarDays size={21}/></div><div className="ep-calendar-tools"><button className="btn secondary" onClick={()=>{const d=new Date(calendarMonth+"-01T00:00:00");d.setMonth(d.getMonth()-1);setCalendarMonth(localMonth(d));}}>Previous</button><strong>{new Date(calendarMonth+"-01T00:00:00").toLocaleDateString([],{month:"long",year:"numeric"})}</strong><button className="btn secondary" disabled={calendarMonth>=localMonth(new Date())} onClick={()=>{const d=new Date(calendarMonth+"-01T00:00:00");d.setMonth(d.getMonth()+1);setCalendarMonth(localMonth(d));}}>Next</button></div><div className="ep-calendar-legend"><span><i className="present"/>Present</span><span><i className="late"/>Late</span><span><i className="absent"/>Absent</span><span><i className="leave"/>Approved leave</span></div>{calendarLoading?<div className="ep-attendance-empty"><RefreshCw size={20}/><span>Loading this month…</span></div>:<div className="ep-calendar"><div className="ep-calendar-week">{["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].map(day=><span key={day}>{day}</span>)}</div><div className="ep-calendar-grid">{Array.from({length:calendarDays[0]?.weekday??0},(_,i)=><span key={"blank"+i}/>)}{calendarDays.map(day=><div key={day.key} className={"ep-calendar-day "+(day.status||"")+(day.key===today?" today":"")} title={day.status==="absent"?"Scheduled shift with no check-in":day.status==="leave"?"Approved leave":day.status==="late"?"Checked in after scheduled start":day.status==="present"?"Attendance recorded":"No scheduled shift or attendance record"}><strong>{day.day}</strong>{day.status&&<small>{day.status==="leave"?"Leave":day.status==="absent"?"Absent":day.status==="late"?"Late":"Present"}</small>}</div>)}</div></div>}<p className="ep-footnote">An absence is shown only when a shift was scheduled and no check-in was recorded. Late status compares check-in time with the assigned shift start; no grace period is assumed.</p></article>}
      {tab==="attendance" && <>
        <div className="ep-summary ep-attendance-summary">
          <article><span>Attendance rate</span><strong>{attendanceInsights.attendanceRate===null?"—":attendanceInsights.attendanceRate+"%"}</strong><small>Of scheduled shifts</small></article>
          <article><span>Days recorded</span><strong>{calendarAttendance.length}</strong><small>Selected month</small></article>
          <article><span>Late arrivals</span><strong>{attendanceInsights.lateCount}</strong><small>After scheduled start</small></article>
          <article><span>Approved leave</span><strong>{attendanceInsights.leaveDays}</strong><small>Weekdays this month</small></article>
        </div>
        <article className="ep-card ep-attendance-trends"><div className="ep-card-heading"><div><h3>Attendance insights</h3><p>Weekly attendance against assigned shifts.</p></div><Activity size={21}/></div>{attendanceInsights.weeks.length?<div className="ep-weekly-trends">{attendanceInsights.weeks.map(week=><div className="ep-weekly-row" key={week.label}><div className="ep-weekly-label"><strong>{week.label}</strong><span>{week.attended}/{week.scheduled} attended · {week.late} late</span></div><div className="ep-weekly-track"><i style={{width:Math.round(week.attended/week.scheduled*100)+"%"}}/></div><b>{Math.round(week.attended/week.scheduled*100)}%</b></div>)}</div>:<div className="ep-attendance-empty"><Activity size={22}/><strong>No scheduled shifts for this month</strong><span>Attendance trends will appear when HR assigns shifts.</span></div>}<div className="ep-trend-foot"><span>Completed check-outs</span><strong>{attendanceInsights.completedDays}</strong></div></article>
        <article className="ep-card ep-attendance-punch">
          <div className="ep-card-heading"><div><span className="ep-kicker">DAILY TIME RECORD</span><h3>Today’s attendance</h3><p>{new Date().toLocaleDateString([],{weekday:"long",day:"numeric",month:"long",year:"numeric"})}</p></div><Clock3 size={22}/></div>
          <div className="ep-attendance-punch-state"><div><span className={todayRecord?.checkOutAt?"complete":todayRecord?.checkInAt?"active":"idle"}/><div><strong>{todayRecord?.checkOutAt?"Your day is complete":todayRecord?.checkInAt?"You’re checked in":"Ready when you are"}</strong><small>{todayRecord?.checkInAt?"Checked in at "+timeLabel(todayRecord.checkInAt):"Record your arrival to start today’s attendance."}</small></div></div><div className="ep-attendance-punch-actions"><button className="btn primary" disabled={!!busy||!!todayRecord?.checkInAt} onClick={()=>void recordAttendance("check-in")}>{busy==="check-in"?"Recording…":"Check in"}</button><button className="btn secondary" disabled={!!busy||!todayRecord?.checkInAt||!!todayRecord?.checkOutAt} onClick={()=>void recordAttendance("check-out")}>{busy==="check-out"?"Recording…":"Check out"}</button></div></div>
          <label className="ep-attendance-note">Attendance note <input value={note} onChange={e=>setNote(e.target.value)} maxLength={240} placeholder="Optional note for today’s record"/></label>
          <p className="ep-footnote">Check-in and check-out times are recorded by Nexora when you submit each action. If you need a correction, contact your HR team.</p>
        </article>
        <article className="ep-card ep-attendance-history">
          <div className="ep-card-heading"><div><h3>Attendance history</h3><p>Your saved check-ins and check-outs for the selected month.</p></div><div className="ep-attendance-month-tools"><button type="button" className="btn secondary" aria-label="Previous month" onClick={()=>{const d=new Date(calendarMonth+"-01T00:00:00");d.setMonth(d.getMonth()-1);setCalendarMonth(localMonth(d));}}>‹</button><span className="ep-attendance-month">{new Date(calendarMonth+"-01T00:00:00").toLocaleDateString([],{month:"long",year:"numeric"})}</span><button type="button" className="btn secondary" aria-label="Next month" disabled={calendarMonth>=localMonth(new Date())} onClick={()=>{const d=new Date(calendarMonth+"-01T00:00:00");d.setMonth(d.getMonth()+1);setCalendarMonth(localMonth(d));}}>›</button></div></div>
          {calendarAttendance.length?<>
            <div className="ep-table-wrap ep-attendance-table"><table><thead><tr><th>Date</th><th>Check in</th><th>Check out</th><th>Duration status</th><th>Note</th></tr></thead><tbody>{calendarAttendance.map(item=><tr key={item.id}><td><strong>{dateLabel(item.date)}</strong></td><td>{timeLabel(item.checkInAt)}</td><td>{timeLabel(item.checkOutAt)}</td><td><span className={"ep-status "+(item.checkOutAt?"approved":"pending")}>{item.checkOutAt?"Complete":item.checkInAt?"In progress":"No check-in"}</span></td><td>{item.note||"—"}</td></tr>)}</tbody></table></div>
            <div className="ep-attendance-mobile-list">{calendarAttendance.map(item=><div className="ep-attendance-mobile-row" key={item.id}><div className="ep-attendance-mobile-date"><strong>{new Date(item.date).toLocaleDateString([],{day:"numeric"})}</strong><span>{new Date(item.date).toLocaleDateString([],{weekday:"short",month:"short"})}</span></div><div className="ep-attendance-mobile-times"><span><small>IN</small><strong>{timeLabel(item.checkInAt)}</strong></span><span><small>OUT</small><strong>{timeLabel(item.checkOutAt)}</strong></span></div><span className={"ep-status "+(item.checkOutAt?"approved":"pending")}>{item.checkOutAt?"Complete":"Open"}</span>{item.note&&<p>{item.note}</p>}</div>)}</div>
          </>:<div className="ep-attendance-empty"><CalendarDays size={25}/><strong>No attendance records yet</strong><span>Your saved attendance entries for this month will appear here.</span></div>}
        </article>
      </>}
      {tab==="leave" && <div className="ep-grid"><article className="ep-card"><h3>Request time off</h3><form className="ep-form" onSubmit={submitLeave}><label>Leave type<select value={leaveType} onChange={e=>setLeaveType(e.target.value)}>{["ANNUAL","SICK","PERSONAL","MATERNITY","PATERNITY","UNPAID","OTHER"].map(type=><option key={type} value={type}>{type.replaceAll("_"," ")}</option>)}</select></label><div className="ep-form-row"><label>Start date<input type="date" value={leaveStart} onChange={e=>setLeaveStart(e.target.value)} required/></label><label>End date<input type="date" value={leaveEnd} min={leaveStart} onChange={e=>setLeaveEnd(e.target.value)} required/></label></div><label>Reason<textarea rows={3} maxLength={1000} value={leaveReason} onChange={e=>setLeaveReason(e.target.value)} placeholder="Add a short explanation (optional)"/></label><button className="btn primary" disabled={busy==="leave"}>{busy==="leave"?"Submitting…":"Submit leave request"}</button></form></article><article className="ep-card"><h3>My leave balances</h3>{balances.length?balances.map(item=><div className="ep-balance" key={item.type}><span>{item.type.replaceAll("_"," ")}</span><strong>{item.remainingDays} / {item.entitlement} days</strong></div>):<p className="ep-muted">Your HR team has not configured leave policies yet.</p>}</article><article className="ep-card ep-wide"><h3>Request history</h3><div className="ep-table-wrap"><table><thead><tr><th>Type</th><th>Dates</th><th>Status</th><th>HR note</th></tr></thead><tbody>{leave.map(item=><tr key={item.id}><td>{item.type.replaceAll("_"," ")}</td><td>{dateLabel(item.startDate)} – {dateLabel(item.endDate)}</td><td><span className={"ep-status "+item.status.toLowerCase()}>{item.status}</span></td><td>{item.reviewNote||"—"}</td></tr>)}</tbody></table>{!leave.length&&<div className="ep-empty">You have not submitted any leave requests.</div>}</div></article></div>}
      {tab==="tasks" && <article className="ep-card"><div className="ep-card-heading"><div><h3>My assigned tasks</h3><p>Tasks assigned to your employee record.</p></div><ClipboardList size={21}/></div>{tasks.length?tasks.map(task=><div className="ep-task" key={task.id}><div><strong>{task.title}</strong><p>{task.description||"No additional instructions."}</p><small>{task.dueDate?"Due "+dateLabel(task.dueDate):"No due date"}</small></div><select value={task.status} disabled={busy===task.id} onChange={e=>void updateTaskStatus(task,e.target.value)}><option value="PENDING">Pending</option><option value="IN_PROGRESS">In progress</option><option value="COMPLETED">Completed</option></select></div>):<div className="ep-empty">No tasks have been assigned to you.</div>}</article>}
      {tab==="performance" && <div className="ep-grid"><article className="ep-card ep-wide"><div className="ep-card-heading"><div><h3>My goals</h3><p>Track progress against your agreed goals.</p></div><Target size={21}/></div>{goals.length?goals.map(goal=><div className="ep-goal" key={goal.id}><div><strong>{goal.title}</strong><p>{goal.description}</p><small>{goal.dueDate?"Due "+dateLabel(goal.dueDate):"No due date"}</small></div><label><span>Progress: {goal.progress}%</span><input type="range" min="0" max="100" step="5" value={goal.progress} disabled={busy===goal.id} onChange={e=>setGoals(current=>current.map(g=>g.id===goal.id?{...g,progress:Number(e.target.value)}:g))} onMouseUp={e=>void updateGoalProgress(goal,Number((e.currentTarget as HTMLInputElement).value))} onTouchEnd={e=>void updateGoalProgress(goal,Number((e.currentTarget as HTMLInputElement).value))}/></label></div>):<div className="ep-empty">No performance goals have been assigned yet.</div>}</article><article className="ep-card ep-wide"><h3>Performance reviews</h3>{reviews.length?reviews.map(review=><div className="ep-review" key={review.id}><div className="ep-review-top"><strong>{review.reviewPeriod}</strong><span>{review.rating}/5</span></div><p>{review.summary}</p>{review.strengths&&<p><b>Strengths:</b> {review.strengths}</p>}{review.improvements&&<p><b>Development areas:</b> {review.improvements}</p>}{review.nextPeriodGoals&&<p><b>Next goals:</b> {review.nextPeriodGoals}</p>}</div>):<div className="ep-empty">No performance reviews have been published yet.</div>}</article></div>}
      {tab==="updates" && <article className="ep-card"><div className="ep-card-heading"><div><h3>Notifications & updates</h3><p>{unreadCount} unread update{unreadCount===1?"":"s"}.</p></div><Bell size={21}/></div>{notifications.length?notifications.map(item=><div className={"ep-notice "+(!item.readAt?"unread":"")} key={item.id}><div><strong>{item.title}</strong><p>{item.message}</p><small>{new Date(item.createdAt).toLocaleString()}</small></div>{!item.readAt&&<button className="btn secondary" onClick={()=>void markNoticeRead(item)}><Check size={13}/> Mark read</button>}</div>):<div className="ep-empty">No notifications are available.</div>}</article>}
      {tab==="schedule" && <article className="ep-card"><div className="ep-card-heading"><div><h3>My shift schedule</h3><p>Shifts assigned to your employee account over the next 30 days.</p></div><CalendarDays size={21}/></div>{shifts.length?shifts.map(shift=>{const swap=shiftSwapRequests.find(request=>request.shiftId===shift.id);const canRequest=shift.status==="SCHEDULED"&&shift.shiftDate.slice(0,10)>=today&&swap?.status!=="PENDING";return <div className="ep-shift" key={shift.id}><div className="ep-shift-main"><strong>{dateLabel(shift.shiftDate)}</strong><small>{shift.template?.name??"Scheduled shift"}</small><span className="ep-shift-time">{timeLabel(shift.startAt)} – {timeLabel(shift.endAt)}</span></div><div className="ep-shift-side"><span className={"ep-status "+(shift.status==="SCHEDULED"?"pending":shift.status.toLowerCase())}>{shift.status.replaceAll("_"," ")}</span>{swap&&<span className={"ep-status "+swap.status.toLowerCase()}>Swap {swap.status.toLowerCase()}</span>}{canRequest&&<button type="button" className="btn secondary ep-shift-swap" disabled={busy==="swap:"+shift.id} onClick={()=>void requestShiftSwap(shift)}>{busy==="swap:"+shift.id?"Sending…":"Request shift swap"}</button>}</div>{swap?.reviewNote&&<p className="ep-shift-review">HR note: {swap.reviewNote}</p>}</div>;}):<div className="ep-empty">No shifts have been assigned to you.</div>}</article>}
      {tab==="timesheets" && <article className="ep-card"><div className="ep-card-heading"><div><h3>My timesheets</h3><p>Review your weekly hours calculated from completed attendance records and submit them to HR.</p></div><Clock3 size={21}/></div>{timesheets.length?timesheets.map(sheet=><div className="ep-timesheet" key={sheet.id}><div className="ep-timesheet-head"><div><strong>{dateLabel(sheet.periodStart)} – {dateLabel(sheet.periodEnd)}</strong><small>{sheet.regularMinutes>=0?Math.floor(sheet.regularMinutes/60)+"h "+sheet.regularMinutes%60+"m":"—"} regular · {Math.floor(sheet.overtimeMinutes/60)}h {sheet.overtimeMinutes%60}m overtime review</small></div><span className={"ep-status "+(sheet.status==="APPROVED"?"approved":sheet.status==="REJECTED"?"rejected":sheet.status==="SUBMITTED"?"pending":"")}>{sheet.status.replaceAll("_"," ")}</span></div><div className="ep-timesheet-metrics"><span>Late <strong>{Math.floor(sheet.lateMinutes/60)}h {sheet.lateMinutes%60}m</strong></span><span>Early departure <strong>{Math.floor(sheet.earlyDepartureMinutes/60)}h {sheet.earlyDepartureMinutes%60}m</strong></span><span>Missing check-outs <strong>{sheet.missingCheckoutDays}</strong></span></div>{sheet.reviewNote&&<p className="ep-timesheet-note">{sheet.reviewNote}</p>}<details className="ep-timesheet-days"><summary>View daily breakdown ({sheet.dailyBreakdown?.length??0} days)</summary>{(sheet.dailyBreakdown??[]).map(day=><div className="ep-timesheet-day" key={day.date}><strong>{dateLabel(day.date)}</strong><span>{timeLabel(day.checkInAt)} – {timeLabel(day.checkOutAt)}</span><span>{Math.floor(day.workedMinutes/60)}h {day.workedMinutes%60}m worked · {day.breakMinutes}m break</span>{day.overtimeMinutes>0&&<em>{Math.floor(day.overtimeMinutes/60)}h {day.overtimeMinutes%60}m overtime review</em>}{day.missingCheckout&&<em>Missing check-out</em>}</div>)}</details>{(sheet.status==="DRAFT"||sheet.status==="REJECTED")&&<button type="button" className="btn primary ep-timesheet-submit" disabled={busy==="timesheet:"+sheet.id} onClick={()=>void submitTimesheet(sheet)}>{busy==="timesheet:"+sheet.id?"Submitting…":"Submit for HR review"}</button>}</div>):<div className="ep-empty">No timesheets have been generated for you yet. HR will generate a weekly timesheet from your attendance records.</div>}<p className="ep-footnote">Overtime is a review indicator, not a statutory payroll calculation. Approved timesheets included in processed payroll cannot be reopened; any later correction must be handled through payroll adjustment.</p></article>}
      {tab==="documents" && <article className="ep-card"><h3>My documents</h3><p className="ep-muted">Private documents shared with your employee record.</p>{documents.map(doc=><div className="ep-document" key={doc.id}><div className="ep-document-icon"><FileText size={19}/></div><div className="ep-document-info"><strong>{doc.title}</strong><small>{doc.fileName} · {(doc.sizeBytes/1024).toFixed(0)} KB · {doc.category.replaceAll("_"," ")}</small>{doc.expiresAt&&<small>Expires {dateLabel(doc.expiresAt)}</small>}</div><button className="btn secondary" disabled={busy===doc.id} onClick={()=>void downloadDocument(doc)}><Download size={14}/>{busy===doc.id?"Loading…":"Download"}</button></div>)}{!documents.length&&<div className="ep-empty">No documents have been shared with you yet.</div>}</article>}
      {tab==="pay" && <article className="ep-card"><h3>My payslips</h3><p className="ep-muted">Only approved payroll statements are shown here.</p>{statements.map(item=><div className="ep-pay-row" key={item.id}><div><strong>{dateLabel(item.run.periodStart)} – {dateLabel(item.run.periodEnd)}</strong><small>Approved {item.run.approvedAt?dateLabel(item.run.approvedAt):"—"}</small><small>Gross {money(item.grossPay,item.run.currency)} · Deductions {money(item.deductions,item.run.currency)}</small></div><strong>{money(item.netPay,item.run.currency)}</strong></div>)}{!statements.length&&<div className="ep-empty">No approved payslips are available yet.</div>}<p className="ep-footnote">Amounts reflect values approved and entered by your payroll team. Nexora does not independently calculate statutory deductions.</p></article>}
      {tab==="help" && <article className="ep-card"><div className="ep-card-heading"><div><h3>Help & support</h3><p>Send a request to Nexora support.</p></div><Headset size={21}/></div><form className="ep-form" onSubmit={submitSupport}><label>Category<select value={supportCategory} onChange={e=>setSupportCategory(e.target.value)}>{["ACCOUNT","TECHNICAL","BILLING","ONBOARDING","OTHER"].map(x=><option key={x} value={x}>{x.replaceAll("_"," ")}</option>)}</select></label><label>Subject<input required minLength={4} maxLength={140} value={supportSubject} onChange={e=>setSupportSubject(e.target.value)}/></label><label>Message<textarea required minLength={15} maxLength={4000} rows={5} value={supportMessage} onChange={e=>setSupportMessage(e.target.value)}/></label><button className="btn primary" disabled={busy==="support"}>{busy==="support"?"Sending…":"Submit support request"}</button></form><div className="ep-help-links"><a href="mailto:architectvince7@gmail.com"><Mail size={15}/> Email support</a><a href="https://whatsapp.com/channel/0029VbDkxZqCHDyeqVUgsE1q" target="_blank" rel="noreferrer">Nexora WhatsApp updates</a></div><p className="ep-footnote">This creates a ticket for Nexora support, not a private message to your employer’s HR team.</p></article>}
      {tab==="profile" && <div className="ep-grid"><article className="ep-card"><h3>Employment record</h3><div className="ep-profile-list"><span>Employee name<strong>{employee?.name??"—"}</strong></span><span>Work email<strong>{employee?.email??"—"}</strong></span><span>Job title<strong>{employee?.jobTitle??"—"}</strong></span><span>Department<strong>{employee?.department??"—"}</strong></span><span>Status<strong>{employee?.status?.replaceAll("_"," ")??"—"}</strong></span><span>Workspace<strong>{organizationName}</strong></span></div><p className="ep-footnote">Employment details are maintained by HR. Contact HR to correct your job title, department or employment status.</p></article><article className="ep-card"><h3>Sign-in account</h3><form className="ep-form" onSubmit={saveProfile}><div className="ep-photo-editor"><div className="ep-photo-preview">{profilePhoto?<img src={profilePhoto} alt="Profile preview"/>:<span>{(profileName||"E").split(" ").map(part=>part[0]||"").join("").slice(0,2).toUpperCase()}</span>}</div><div><strong>Profile photo</strong><small>Shown beside your name across your Nexora workspace.</small><label className="ep-photo-button"><Camera size={15}/> Change photo<input type="file" accept="image/jpeg,image/png,image/webp" onChange={async event=>{const file=event.target.files?.[0];if(!file)return;if(!["image/jpeg","image/png","image/webp"].includes(file.type)||file.size>8*1024*1024){setError("Choose a JPG, PNG or WebP image smaller than 8 MB.");event.target.value="";return;}const url=URL.createObjectURL(file);try{const image=new Image();await new Promise<void>((resolve,reject)=>{image.onload=()=>resolve();image.onerror=()=>reject(new Error("This image could not be opened."));image.src=url;});const side=Math.min(image.naturalWidth,image.naturalHeight);const canvas=document.createElement("canvas");canvas.width=512;canvas.height=512;const context=canvas.getContext("2d");if(!context)throw new Error("Photo processing is unavailable.");context.drawImage(image,Math.round((image.naturalWidth-side)/2),Math.round((image.naturalHeight-side)/2),side,side,0,0,512,512);setProfilePhoto(canvas.toDataURL("image/jpeg",.82));}catch(err){setError(err instanceof Error?err.message:"Could not process this photo.");}finally{URL.revokeObjectURL(url);event.target.value="";}}}/></label>{profilePhoto&&<button type="button" className="ep-photo-remove" onClick={()=>setProfilePhoto(null)}>Remove photo</button>}</div></div><label>Full name<input value={profileName} onChange={e=>setProfileName(e.target.value)} minLength={2} maxLength={100} required/></label><label>Email address<input type="email" value={profileEmail} onChange={e=>setProfileEmail(e.target.value)} required/></label><button className="btn primary" disabled={busy==="profile"}>{busy==="profile"?"Saving…":"Save profile"}</button></form></article></div>}
    </>}
    </main>
  </section>;
}

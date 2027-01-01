import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CalendarClock, CheckCircle2, Clock3, Plus, ShieldCheck, Users } from "lucide-react";
import { apiRequest } from "./lib/api";
import { EmployeeIdentity } from "./Identity";
import "./shifts.css";

type Employee = { id: string; name: string; email: string; department: string; jobTitle: string; status?: string; user?: { profileImageData?: string | null } | null };
type Template = { id: string; name: string; startTime: string; endTime: string; breakMinutes: number; daysOfWeek: number[]; color: string };
type Shift = { id: string; shiftDate: string; startAt: string; endAt: string; breakMinutes: number; status: "SCHEDULED" | "COMPLETED" | "CANCELLED"; notes: string; employee: Employee; template: { id: string; name: string; color: string } | null };
type TimesheetDay = { date: string; checkInAt: string | null; checkOutAt: string | null; breakMinutes: number; workedMinutes: number; regularMinutes: number; overtimeMinutes: number; lateMinutes: number; earlyDepartureMinutes: number; missingCheckout: boolean };
type Timesheet = { id: string; periodStart: string; periodEnd: string; regularMinutes: number; overtimeMinutes: number; lateMinutes: number; earlyDepartureMinutes: number; missingCheckoutDays: number; dailyBreakdown: TimesheetDay[]; status: "DRAFT" | "SUBMITTED" | "APPROVED" | "REJECTED"; reviewNote: string; employee: Employee };
type SwapRequest = { id: string; shiftId: string; requesterEmployeeId: string; targetEmployeeId: string | null; note: string; status: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED"; reviewNote: string; shift: { id: string; shiftDate: string; startAt: string; endAt: string; status: string } | null; requester: Employee | null; target: Employee | null };
type Props = { organizationId?: string; role?: string; timesheetsEnabled?: boolean; onOpenEmployeeProfile?: (employee: Employee) => void };

const canManage = (role?: string) => ["OWNER", "ADMIN", "HR_MANAGER", "MANAGER"].includes(role ?? "");
const dateInput = (date: Date) => {
  const y = date.getFullYear(), m = String(date.getMonth()+1).padStart(2,"0"), d = String(date.getDate()).padStart(2,"0");
  return `${y}-${m}-${d}`;
};
const weekStart = () => {
  const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate() - ((d.getDay()+6)%7)); return dateInput(d);
};
const addDays = (value: string, days: number) => { const d = new Date(value+"T00:00:00"); d.setDate(d.getDate()+days); return dateInput(d); };
const minutesLabel = (minutes: number) => `${Math.floor(minutes/60)}h ${minutes%60}m`;
const dateLabel = (value: string) => new Date(value).toLocaleDateString([], {day:"numeric",month:"short",year:"numeric",timeZone:"UTC"});
const timeLabel = (value: string) => new Date(value).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});

export default function ShiftsSection({ organizationId, role, timesheetsEnabled = false, onOpenEmployeeProfile }: Props) {
  const manager = canManage(role);
  const [employees,setEmployees] = useState<Employee[]>([]);
  const [templates,setTemplates] = useState<Template[]>([]);
  const [shifts,setShifts] = useState<Shift[]>([]);
  const [timesheets,setTimesheets] = useState<Timesheet[]>([]);
  const [swapRequests,setSwapRequests] = useState<SwapRequest[]>([]);
  const [swapTargets,setSwapTargets] = useState<Record<string,string>>({});
  const [from,setFrom] = useState(weekStart());
  const [employeeId,setEmployeeId] = useState("");
  const [shiftDate,setShiftDate] = useState(dateInput(new Date()));
  const [templateId,setTemplateId] = useState("");
  const [startTime,setStartTime] = useState("09:00");
  const [endTime,setEndTime] = useState("17:00");
  const [breakMinutes,setBreakMinutes] = useState(60);
  const [templateName,setTemplateName] = useState("");
  const [templateStart,setTemplateStart] = useState("09:00");
  const [templateEnd,setTemplateEnd] = useState("17:00");
  const [templateBreak,setTemplateBreak] = useState(60);
  const [weekStartDate,setWeekStartDate] = useState(weekStart());
  const [loading,setLoading] = useState(true);
  const [saving,setSaving] = useState(false);
  const [notice,setNotice] = useState("");
  const loadSequence = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadSequence.current;
    if (!organizationId) {
      setEmployees([]); setTemplates([]); setShifts([]); setTimesheets([]); setSwapRequests([]); setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [peopleResult, shiftResult, sheetResult, templateResult, swapResult] = await Promise.all([
        apiRequest<{employees:Employee[]}>("/api/employees",{},organizationId),
        apiRequest<{shifts:Shift[]}>(`/api/shifts?from=${from}&to=${addDays(from,6)}`,{},organizationId),
        timesheetsEnabled ? apiRequest<{timesheets:Timesheet[]}>("/api/timesheets",{},organizationId) : Promise.resolve({timesheets:[]}),
        manager ? apiRequest<{templates:Template[]}>("/api/shifts/templates",{},organizationId) : Promise.resolve({templates:[]}),
        apiRequest<{requests:SwapRequest[]}>("/api/shift-swaps",{},organizationId),
      ]);
      if (requestId !== loadSequence.current) return;
      setEmployees(peopleResult.employees.filter(p=>p.status==="ACTIVE"));
      setShifts(shiftResult.shifts);
      setTimesheets(sheetResult.timesheets);
      setSwapRequests(swapResult.requests);
      setTemplates(templateResult.templates);
      setEmployeeId(current=>current || peopleResult.employees[0]?.id || "");
    } catch(error) { if(requestId===loadSequence.current) { setShifts([]); setNotice(error instanceof Error ? error.message : "Could not load shift records."); } }
    finally { if(requestId===loadSequence.current) setLoading(false); }
  },[organizationId,from,manager,timesheetsEnabled]);

  useEffect(()=>{
    setEmployees([]); setTemplates([]); setShifts([]); setTimesheets([]); setSwapRequests([]); setEmployeeId(""); setNotice("");
  },[organizationId]);
  useEffect(()=>{void load(); return ()=>{loadSequence.current += 1;};},[load]);

  const selectedTemplate = useMemo(()=>templates.find(t=>t.id===templateId),[templates,templateId]);
  useEffect(()=>{ if(selectedTemplate){setStartTime(selectedTemplate.startTime);setEndTime(selectedTemplate.endTime);setBreakMinutes(selectedTemplate.breakMinutes);} },[selectedTemplate]);

  async function createTemplate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if(!organizationId)return; setSaving(true); setNotice("");
    try {
      await apiRequest("/api/shifts/templates",{method:"POST",body:JSON.stringify({name:templateName,startTime:templateStart,endTime:templateEnd,breakMinutes:templateBreak,daysOfWeek:[],color:"#2563eb"})},organizationId);
      setTemplateName(""); setNotice("Shift template created."); await load();
    } catch(error){setNotice(error instanceof Error?error.message:"Template could not be created.");}
    finally{setSaving(false);}
  }

  async function assignShift(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if(!organizationId||!employeeId)return; setSaving(true); setNotice("");
    try {
      const startAt=new Date(`${shiftDate}T${startTime}:00`);
      const endAt=new Date(`${shiftDate}T${endTime}:00`);
      await apiRequest("/api/shifts",{method:"POST",body:JSON.stringify({employeeId,templateId:templateId||null,shiftDate,startAt:startAt.toISOString(),endAt:endAt.toISOString(),breakMinutes,notes:""})},organizationId);
      setNotice("Shift assigned successfully."); await load();
    }catch(error){setNotice(error instanceof Error?error.message:"Shift could not be assigned.");}
    finally{setSaving(false);}
  }

  async function updateShiftStatus(id:string,status:"COMPLETED"|"CANCELLED") {
    if(!organizationId)return; setSaving(true);
    try{await apiRequest(`/api/shifts/${id}/status`,{method:"PATCH",body:JSON.stringify({status})},organizationId);setNotice(status==="CANCELLED"?"Shift cancelled.":"Shift marked complete.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Shift could not be updated.");}
    finally{setSaving(false);}
  }

  async function generateTimesheet(event:React.FormEvent<HTMLFormElement>) {
    event.preventDefault();if(!organizationId||!employeeId)return;setSaving(true);setNotice("");
    try{await apiRequest("/api/timesheets/generate",{method:"POST",body:JSON.stringify({employeeId,periodStart:weekStartDate})},organizationId);setNotice("Timesheet generated from recorded attendance.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Timesheet could not be generated.");}
    finally{setSaving(false);}
  }

  async function submitTimesheet(id:string) {
    if(!organizationId)return;setSaving(true);
    try{await apiRequest(`/api/timesheets/${id}/submit`,{method:"POST"},organizationId);setNotice("Timesheet submitted for review.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Timesheet could not be submitted.");}
    finally{setSaving(false);}
  }

  async function reviewTimesheet(id:string,status:"APPROVED"|"REJECTED") {
    if(!organizationId)return;
    const reviewNote=status==="REJECTED"?(window.prompt("Reason for returning this timesheet:")??""):"";
    if(status==="REJECTED"&&!reviewNote.trim())return;
    setSaving(true);
    try{await apiRequest(`/api/timesheets/${id}/review`,{method:"PATCH",body:JSON.stringify({status,reviewNote})},organizationId);setNotice(status==="APPROVED"?"Timesheet approved.":"Timesheet returned to employee.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Timesheet review failed.");}
    finally{setSaving(false);}
  }

  async function reopenTimesheet(id:string) {
    if(!organizationId)return;
    const reason=window.prompt("Explain why this timesheet decision must be reversed (minimum 5 characters):")??"";
    if(reason.trim().length<5)return;
    setSaving(true);
    try{await apiRequest(`/api/timesheets/${id}/reopen`,{method:"PATCH",body:JSON.stringify({reason})},organizationId);setNotice("Timesheet reopened and returned to review.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Timesheet could not be reopened.");}
    finally{setSaving(false);}
  }

  async function requestSwap(shiftId:string) {
    if(!organizationId)return;
    const note=window.prompt("Why do you need to swap this shift?") ?? "";
    if(!note.trim())return;
    setSaving(true);
    try{await apiRequest("/api/shift-swaps",{method:"POST",body:JSON.stringify({shiftId,note})},organizationId);setNotice("Shift swap request sent to HR.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Shift swap request failed.");}
    finally{setSaving(false);}
  }

  async function reviewSwap(id:string,status:"APPROVED"|"REJECTED") {
    if(!organizationId)return;
    const targetEmployeeId=status==="APPROVED"?swapTargets[id]:"";
    if(status==="APPROVED"&&!targetEmployeeId){setNotice("Choose the employee who will take this shift.");return;}
    const reviewNote=status==="REJECTED"?(window.prompt("Reason for declining this request:")??""):"";
    if(status==="REJECTED"&&!reviewNote.trim())return;
    setSaving(true);
    try{await apiRequest(`/api/shift-swaps/${id}/review`,{method:"PATCH",body:JSON.stringify({status,targetEmployeeId:targetEmployeeId||undefined,reviewNote})},organizationId);setNotice(status==="APPROVED"?"Shift swap approved and reassigned.":"Shift swap declined.");await load();}
    catch(error){setNotice(error instanceof Error?error.message:"Could not review shift swap.");}
    finally{setSaving(false);}
  }

  const scheduledHours=shifts.filter(s=>s.status!=="CANCELLED").reduce((sum,s)=>sum+Math.max(0,(new Date(s.endAt).getTime()-new Date(s.startAt).getTime())/3600000-s.breakMinutes/60),0);
  const pendingSheets=timesheets.filter(t=>t.status==="SUBMITTED").length;
  const pendingApprovals=pendingSheets+swapRequests.filter(request=>request.status==="PENDING").length;

  return <section className="workspace-view shifts-view">
    <div className="view-intro"><div><span className="shifts-eyebrow"><CalendarClock size={14}/> WORKFORCE OPERATIONS</span><h2>Shifts & Timesheets</h2><p>Plan employee coverage, assign shifts and approve hours recorded through attendance.</p></div></div>
    {notice&&<div className="shifts-notice" role="status">{notice}<button onClick={()=>setNotice("")} aria-label="Dismiss">×</button></div>}
    <div className="view-summary shifts-summary"><div><span>Shifts in view</span><strong>{shifts.filter(s=>s.status!=="CANCELLED").length}</strong></div><div><span>Scheduled hours</span><strong>{scheduledHours.toFixed(1)}h</strong></div><div><span>Pending approvals</span><strong>{pendingApprovals}</strong></div><div><span>Timesheets</span><strong>{timesheets.length}</strong></div></div>
    {manager&&<div className="shifts-admin-grid">
      <section className="panel simple-panel"><div className="shifts-panel-heading"><div><h3>Assign a shift</h3><p>Assign a working period to an active employee.</p></div><Users size={18}/></div>
        <form className="shifts-form" onSubmit={assignShift}>
          <label>Employee<select required value={employeeId} onChange={e=>setEmployeeId(e.target.value)}><option value="">Choose employee</option>{employees.map(e=><option key={e.id} value={e.id}>{e.name} · {e.department}</option>)}</select></label>
          <label>Shift date<input type="date" required value={shiftDate} onChange={e=>setShiftDate(e.target.value)}/></label>
          <label>Template<select value={templateId} onChange={e=>setTemplateId(e.target.value)}><option value="">Custom shift</option>{templates.map(t=><option key={t.id} value={t.id}>{t.name} ({t.startTime}–{t.endTime})</option>)}</select></label>
          <div className="shifts-time-row"><label>Start<input type="time" required value={startTime} onChange={e=>setStartTime(e.target.value)}/></label><label>End<input type="time" required value={endTime} onChange={e=>setEndTime(e.target.value)}/></label></div>
          <label>Unpaid break (minutes)<input type="number" min="0" max="240" value={breakMinutes} onChange={e=>setBreakMinutes(Number(e.target.value))}/></label>
          <button className="btn primary" type="submit" disabled={saving||!employeeId}><Plus size={15}/> Assign shift</button>
        </form>
      </section>
      <section className="panel simple-panel"><div className="shifts-panel-heading"><div><h3>Shift templates</h3><p>Save reusable working-hour patterns.</p></div><Clock3 size={18}/></div>
        <form className="shifts-form" onSubmit={createTemplate}>
          <label>Template name<input required minLength={2} maxLength={80} value={templateName} onChange={e=>setTemplateName(e.target.value)} placeholder="e.g. Standard day"/></label>
          <div className="shifts-time-row"><label>Start<input type="time" required value={templateStart} onChange={e=>setTemplateStart(e.target.value)}/></label><label>End<input type="time" required value={templateEnd} onChange={e=>setTemplateEnd(e.target.value)}/></label></div>
          <label>Unpaid break (minutes)<input type="number" min="0" max="240" value={templateBreak} onChange={e=>setTemplateBreak(Number(e.target.value))}/></label>
          <button className="btn secondary" type="submit" disabled={saving}><Plus size={15}/> Save template</button>
        </form>
        {templates.length>0&&<div className="shifts-template-list">{templates.map(t=><span key={t.id} style={{borderLeftColor:t.color}}>{t.name}<small>{t.startTime}–{t.endTime}</small></span>)}</div>}
      </section>
    </div>}
    <section className="panel simple-panel shifts-list-panel"><div className="panel-title"><div><h3>Shift calendar</h3><p>Showing ${dateLabel(from)} – ${dateLabel(addDays(from,6))}. Select a starting date to view that week only.</p></div><div className="shifts-range-controls"><button type="button" className="btn secondary" aria-label="Previous week" onClick={()=>{setShifts([]);setFrom(addDays(from,-7));}}>Previous</button><label className="shifts-range">Starting <input type="date" value={from} onChange={e=>{setShifts([]);setFrom(e.target.value);}}/></label><button type="button" className="btn secondary" aria-label="Next week" onClick={()=>{setShifts([]);setFrom(addDays(from,7));}}>Next</button></div></div>
      {loading?<div className="empty">Loading shifts…</div>:shifts.length===0?<div className="shifts-empty"><CalendarClock size={24}/><strong>No shifts scheduled in this period</strong><span>{manager?"Assign the first shift above.":"Your upcoming shifts will appear here."}</span></div>:<div className="shifts-calendar"><div className="shift-calendar-head" aria-hidden="true"><span>Date</span><span>Employee</span><span>Working hours</span><span>Status</span><span>Actions</span></div>{shifts.map(s=><article className={`shift-row ${s.status.toLowerCase()}`} key={s.id}><div className="shift-date">{dateLabel(s.shiftDate)}</div><div className="shift-person"><EmployeeIdentity employee={s.employee} onClick={onOpenEmployeeProfile ? () => onOpenEmployeeProfile(s.employee) : undefined} subtitle={s.employee.department + " · " + (s.template?.name ?? "Custom shift")} size="sm" /></div><div className="shift-time">{timeLabel(s.startAt)} – {timeLabel(s.endAt)}<small>{Math.max(0,(new Date(s.endAt).getTime()-new Date(s.startAt).getTime())/3600000-s.breakMinutes/60).toFixed(1)} paid hours</small></div><span className={`shift-status ${s.status.toLowerCase()}`}>{s.status.replace("_"," ")}</span>{!manager&&s.status==="SCHEDULED"&&new Date(s.shiftDate)>=new Date(dateInput(new Date()))&&<button className="shift-swap-request" onClick={()=>void requestSwap(s.id)} disabled={saving}>Request swap</button>}{manager&&s.status==="SCHEDULED"&&<div className="shift-actions"><button onClick={()=>void updateShiftStatus(s.id,"COMPLETED")} disabled={saving}>Complete</button><button onClick={()=>void updateShiftStatus(s.id,"CANCELLED")} disabled={saving}>Cancel</button></div>}</article>)}</div>}
    </section>

    <section className="panel simple-panel shifts-list-panel">
      <div className="panel-title"><div><h3>Shift swap requests</h3><p>Employee requests require HR review. Approved swaps are checked for schedule conflicts before reassignment.</p></div></div>
      {swapRequests.length===0?<div className="empty">No shift swap requests.</div>:<div className="swap-request-list">{swapRequests.map(request=><article className="swap-request-row" key={request.id}>
        <div>{request.requester ? <EmployeeIdentity employee={request.requester} onClick={onOpenEmployeeProfile ? () => onOpenEmployeeProfile(request.requester!) : undefined} subtitle={request.requester.department} size="sm" /> : <strong>Employee</strong>}<small>{request.shift?dateLabel(request.shift.shiftDate):"Shift"} · {request.shift?timeLabel(request.shift.startAt)+"–"+timeLabel(request.shift.endAt):"Unavailable"}</small><p>{request.note}</p>{request.reviewNote&&<small>Review: {request.reviewNote}</small>}</div>
        <span className={`shift-status ${request.status.toLowerCase()}`}>{request.status}</span>
        {manager&&request.status==="PENDING"&&<div className="swap-review-controls"><select value={swapTargets[request.id]??""} onChange={e=>setSwapTargets(current=>({...current,[request.id]:e.target.value}))}><option value="">Select replacement employee</option>{employees.filter(employee=>employee.id!==request.requesterEmployeeId).map(employee=><option key={employee.id} value={employee.id}>{employee.name} · {employee.department}</option>)}</select><button onClick={()=>void reviewSwap(request.id,"APPROVED")} disabled={saving}>Approve & reassign</button><button onClick={()=>void reviewSwap(request.id,"REJECTED")} disabled={saving}>Decline</button></div>}
      </article>)}</div>}
    </section>
    {timesheetsEnabled ? (
    <section className="panel simple-panel shifts-list-panel"><div className="panel-title"><div><h3>Timesheets</h3><p>Weekly totals are calculated from completed attendance check-in/check-out records. Overtime here is a review indicator, not a statutory payroll calculation.</p></div></div>
      {manager?<form className="timesheet-generate" onSubmit={generateTimesheet}><label>Employee<select required value={employeeId} onChange={e=>setEmployeeId(e.target.value)}><option value="">Choose employee</option>{employees.map(e=><option key={e.id} value={e.id}>{e.name}</option>)}</select></label><label>Week starting<input type="date" required value={weekStartDate} onChange={e=>setWeekStartDate(e.target.value)}/></label><button className="btn primary" type="submit" disabled={saving||!employeeId}><Plus size={15}/> Generate from attendance</button></form>:<p className="timesheet-permission-note">Only HR and managers can generate timesheets. Your generated timesheets will appear here for review and submission.</p>}
      {loading?<div className="empty">Loading timesheets…</div>:timesheets.length===0?<div className="empty">No timesheets have been generated yet.</div>:<div className="table-scroll timesheet-table-scroll"><table className="timesheet-table"><thead><tr><th>EMPLOYEE</th><th>PERIOD</th><th>REGULAR</th><th>OVERTIME</th><th>LATE</th><th>EARLY DEPARTURE</th><th>MISSING CHECK-OUTS</th><th>DAILY BREAKDOWN</th><th>STATUS</th><th>ACTION</th></tr></thead><tbody>{timesheets.map(t=><tr key={t.id}><td><EmployeeIdentity employee={t.employee} onClick={onOpenEmployeeProfile ? () => onOpenEmployeeProfile(t.employee) : undefined} subtitle={t.employee.department} size="sm" /></td><td>{dateLabel(t.periodStart)} – {dateLabel(t.periodEnd)}</td><td>{minutesLabel(t.regularMinutes)}</td><td>{minutesLabel(t.overtimeMinutes)}</td><td>{minutesLabel(t.lateMinutes)}</td><td>{minutesLabel(t.earlyDepartureMinutes)}</td><td>{t.missingCheckoutDays}</td><td><details className="timesheet-day-details"><summary>View {t.dailyBreakdown?.length ?? 0} days</summary><div className="timesheet-day-list">{(t.dailyBreakdown??[]).map(day=><div className="timesheet-day-row" key={day.date}><strong>{dateLabel(day.date)}</strong><span>{day.checkInAt?timeLabel(day.checkInAt):"—"} – {day.checkOutAt?timeLabel(day.checkOutAt):"—"}</span><span>{minutesLabel(day.workedMinutes)} worked</span><span>{day.breakMinutes}m break</span>{day.overtimeMinutes>0&&<span>{minutesLabel(day.overtimeMinutes)} overtime</span>}{day.missingCheckout&&<em>Missing check-out</em>}</div>)}</div></details></td><td><span className={`shift-status ${t.status.toLowerCase()}`}>{t.status}</span>{t.reviewNote&&<small>{t.reviewNote}</small>}</td><td><div className="timesheet-actions">{t.status==="DRAFT"||t.status==="REJECTED"?<button onClick={()=>void submitTimesheet(t.id)} disabled={saving}>Submit</button>:null}{manager&&t.status==="SUBMITTED"?<><button onClick={()=>void reviewTimesheet(t.id,"APPROVED")} disabled={saving}><CheckCircle2 size={13}/> Approve</button><button onClick={()=>void reviewTimesheet(t.id,"REJECTED")} disabled={saving}>Return</button></>:null}{manager&&(t.status==="APPROVED"||t.status==="REJECTED")?<button onClick={()=>void reopenTimesheet(t.id)} disabled={saving}>{t.status==="APPROVED"?"Reverse approval":"Undo rejection"}</button>:null}</div></td></tr>)}</tbody></table></div>}
    </section>
    ) : <section className="panel simple-panel shifts-list-panel"><div className="panel-title"><div><h3>Timesheets</h3><p>Weekly attendance summaries, approvals and review history.</p></div></div><div className="shifts-empty"><ShieldCheck size={24}/><strong>Timesheets are available on Starter and above</strong><span>Upgrade this workspace to generate, submit and review weekly timesheets. Your existing attendance and shift scheduling remain available on Free.</span></div></section>}
    <small className="demo-note"><ShieldCheck size={13}/> Shift assignments and timesheet decisions are organization-scoped and recorded in the audit log. Attendance check-ins are linked to scheduled shifts where available; overtime indicators are not statutory payroll calculations.</small>
  </section>;
}

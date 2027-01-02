import { useEffect, useMemo, useState, type FormEvent } from "react";
import { CheckCircle2, Clock3, LifeBuoy, MessageCircle, RefreshCw, Send, ShieldCheck, X } from "lucide-react";
import { apiRequest } from "./lib/api";

type Props = { onClose: () => void; userName: string; userEmail: string; organizationName: string; organizationId?: string; isPlatformAdmin?: boolean };
type Message = { id: string; senderRole: "CUSTOMER" | "ADMIN"; senderName: string; body: string; createdAt: string };
type Status = "OPEN" | "IN_PROGRESS" | "WAITING_FOR_USER" | "RESOLVED" | "REOPENED" | "CLOSED";
type Ticket = { id: string; reference: string; name: string; email: string; category: string; subject: string; message: string; status: Status; createdAt: string; updatedAt: string; messages: Message[] };
const categories = [{value:"ACCOUNT",label:"Account & access"},{value:"TECHNICAL",label:"Technical issue"},{value:"BILLING",label:"Subscription & billing"},{value:"ONBOARDING",label:"Getting started"},{value:"OTHER",label:"Other inquiry"}];
const statusLabels: Record<Status,string> = {OPEN:"Open",IN_PROGRESS:"In progress",WAITING_FOR_USER:"Waiting for you",RESOLVED:"Resolved",REOPENED:"Reopened",CLOSED:"Closed"};
const dateLabel = (value:string) => new Date(value).toLocaleString([], {dateStyle:"medium",timeStyle:"short"});
const statusLabel = (status:Status,admin:boolean) => status==="WAITING_FOR_USER"&&admin?"Waiting for customer":statusLabels[status];
export default function SupportCenter({onClose,userName,userEmail,organizationName,organizationId,isPlatformAdmin=false}:Props) {
 const [view,setView]=useState<"new"|"mine"|"admin">(isPlatformAdmin?"admin":"new");
 const [name]=useState(userName),[email]=useState(userEmail),[category,setCategory]=useState("TECHNICAL"),[subject,setSubject]=useState(""),[message,setMessage]=useState("");
 const [tickets,setTickets]=useState<Ticket[]>([]),[selectedId,setSelectedId]=useState(""),[reply,setReply]=useState("");
 const [busy,setBusy]=useState(false),[loading,setLoading]=useState(false),[error,setError]=useState(""),[success,setSuccess]=useState("");
 const selected=tickets.find(ticket=>ticket.id===selectedId) ?? null;
 async function loadTickets(keepSelection=true) {
  setLoading(true);setError("");
  try { const path=view==="admin"?"/api/platform/support/tickets":"/api/support/tickets/mine"; const result=await apiRequest<{tickets:Ticket[]}>(path);setTickets(result.tickets);setSelectedId(current=>(!keepSelection||!result.tickets.some(t=>t.id===current))?(result.tickets[0]?.id??""):current); }
  catch(err){setError(err instanceof Error?err.message:"Could not load support conversations.");}
  finally{setLoading(false);}
 }
 useEffect(()=>{if(view==="new")return;void loadTickets(false);const poll=window.setInterval(()=>void loadTickets(true),20000);return()=>window.clearInterval(poll);},[view]);
 async function submit(event:FormEvent<HTMLFormElement>) {
  event.preventDefault();setBusy(true);setError("");setSuccess("");
  try { const result=await apiRequest<{ticket:Ticket}>("/api/support/tickets",{method:"POST",body:JSON.stringify({name,email,category,subject,message:organizationName?"Workspace: "+organizationName+"\n\n"+message:message,organizationId})});
   setSuccess("Your request has been recorded. Reference: "+result.ticket.reference);setSubject("");setMessage("");setView(isPlatformAdmin?"admin":"mine");
  } catch(err){setError(err instanceof Error?err.message:"Your request could not be submitted.");} finally{setBusy(false);}
 }
 async function sendReply(event:FormEvent<HTMLFormElement>) {
  event.preventDefault();if(!selected||!reply.trim())return;setBusy(true);setError("");
  try { const path=view==="admin"?"/api/platform/support/tickets/"+selected.id+"/messages":"/api/support/tickets/"+selected.id+"/messages";await apiRequest(path,{method:"POST",body:JSON.stringify({message:reply.trim()})});setReply("");await loadTickets(true); }
  catch(err){setError(err instanceof Error?err.message:"Your reply could not be sent.");}finally{setBusy(false);}
 }
 async function changeStatus(status:Status) {
  if(!selected)return;setBusy(true);setError("");
  try{await apiRequest("/api/platform/support/tickets/"+selected.id,{method:"PATCH",body:JSON.stringify({status})});await loadTickets(true);}
  catch(err){setError(err instanceof Error?err.message:"Could not update ticket.");}finally{setBusy(false);}
 }
 const counts=useMemo(()=>({open:tickets.filter(t=>!["RESOLVED","CLOSED"].includes(t.status)).length,waiting:tickets.filter(t=>t.status==="WAITING_FOR_USER").length}),[tickets]);
 return <div className="modal-backdrop support-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)onClose();}}>
  <section className="modal support-modal support-modal-wide" role="dialog" aria-modal="true" aria-labelledby="support-title">
   <button className="modal-close icon-btn" onClick={onClose} aria-label="Close support centre" disabled={busy}><X size={18}/></button>
   <span className="modal-kicker">NEXORA CUSTOMER CARE</span><h2 id="support-title">{view==="admin"?"Support inbox":view==="mine"?"My support requests":"How can we help?"}</h2>
   <p>{view==="admin"?"Manage customer conversations from one place.":view==="mine"?"Track your requests and continue the conversation here.":"Send a request to the Nexora support team. Replies will appear in this support centre."}</p>
   <div className="support-tabs">
    {!isPlatformAdmin&&<><button className={view==="new"?"active":""} onClick={()=>{setView("new");setSelectedId("");}}>New request</button><button className={view==="mine"?"active":""} onClick={()=>setView("mine")}>My requests</button></>}
    {isPlatformAdmin&&<button className={view==="admin"?"active":""} onClick={()=>setView("admin")}>All customer requests</button>}
    {isPlatformAdmin&&<button className={view==="new"?"active":""} onClick={()=>setView("new")}>Submit test request</button>}
   </div>
   {error&&<p className="form-error" role="alert">{error}</p>}{success&&<p className="support-success-note"><CheckCircle2 size={16}/>{success}</p>}
   {view==="new"&&<form onSubmit={submit} className="support-form">
    <div className="support-form-grid"><label>Your name<input required minLength={2} maxLength={100} value={name} readOnly placeholder="Full name"/></label><label>Email address<input required type="email" maxLength={254} value={email} readOnly placeholder="you@company.com"/></label></div>
    <label>What do you need help with?<select value={category} onChange={e=>setCategory(e.target.value)}>{categories.map(item=><option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
    <label>Subject<input required minLength={4} maxLength={140} value={subject} onChange={e=>setSubject(e.target.value)} placeholder="Briefly describe your inquiry"/></label>
    <label>Message<textarea required minLength={15} maxLength={4000} rows={5} value={message} onChange={e=>setMessage(e.target.value)} placeholder="Tell us what happened or what you need help with…"/></label>
    <div className="modal-actions"><button type="button" className="btn secondary" onClick={onClose} disabled={busy}>Cancel</button><button type="submit" className="btn primary" disabled={busy}><Send size={15}/>{busy?"Submitting…":"Submit support request"}</button></div>
    <small className="demo-note"><ShieldCheck size={13}/> Never include passwords, payment card details or sensitive employee records.</small>
   </form>}
   {view!=="new"&&<div className="support-workspace">
    <aside className="support-list">
     <div className="support-list-head"><span>{view==="admin"?"Customer tickets":"Your conversations"}</span><button type="button" onClick={()=>void loadTickets(true)} disabled={loading} aria-label="Refresh tickets"><RefreshCw size={14}/></button></div>
     {view==="admin"&&<div className="support-stats"><span><b>{counts.open}</b> Active</span><span><b>{counts.waiting}</b> Awaiting customer</span></div>}
     {loading&&!tickets.length&&<p className="support-empty">Loading conversations…</p>}
     {!loading&&!tickets.length&&<p className="support-empty">No support requests yet.</p>}
     {tickets.map(ticket=><button type="button" className={"support-list-item "+(selectedId===ticket.id?"selected":"")} key={ticket.id} onClick={()=>setSelectedId(ticket.id)}>
      <span className="support-list-item-top"><strong>{ticket.subject}</strong><small>{statusLabel(ticket.status,view==="admin")}</small></span>
      <span>{view==="admin"?ticket.name+" · ":""}{ticket.reference}</span><small>{dateLabel(ticket.updatedAt||ticket.createdAt)}</small>
     </button>)}
    </aside>
    <section className="support-thread">
     {!selected?<div className="support-empty support-thread-empty"><LifeBuoy size={28}/><strong>Select a conversation</strong><span>Choose a request to read its messages.</span></div>:<>
      <div className="support-thread-head"><div><strong>{selected.subject}</strong><span>{selected.reference} · {selected.name} · {selected.email}</span></div><span className={"support-status "+selected.status.toLowerCase()}>{statusLabel(selected.status,view==="admin")}</span></div>
      {view==="admin"&&<div className="support-status-control"><label>Ticket status<select value={selected.status} disabled={busy} onChange={e=>void changeStatus(e.target.value as Status)}>{Object.entries(statusLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label></div>}
      <div className="support-messages">{(selected.messages?.length?selected.messages:[{id:"original",senderRole:"CUSTOMER" as const,senderName:selected.name,body:selected.message,createdAt:selected.createdAt}]).map(item=><article key={item.id} className={"support-message "+(item.senderRole==="ADMIN"?"from-admin":"from-customer")}><div className="support-message-meta"><strong>{item.senderRole==="ADMIN"?"Nexora Support":item.senderName}</strong><time>{dateLabel(item.createdAt)}</time></div><p>{item.body}</p></article>)}</div>
      {selected.status!=="CLOSED"&&<form className="support-reply" onSubmit={sendReply}><label htmlFor="support-reply">Write a reply</label><textarea id="support-reply" rows={3} maxLength={4000} minLength={2} value={reply} onChange={e=>setReply(e.target.value)} placeholder="Type your message…"/><div><small><Clock3 size={12}/> Replies are saved to this conversation.</small><button className="btn primary" disabled={busy||reply.trim().length<2}><Send size={14}/>{busy?"Sending…":"Send reply"}</button></div></form>}
     </>}
    </section>
   </div>}
   <div className="support-footnote"><MessageCircle size={13}/> Email alerts are sent from Nexora when support replies. You can always continue the conversation here.</div>
  </section>
 </div>;
}

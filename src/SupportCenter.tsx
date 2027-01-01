import { useState, type FormEvent } from "react";
import { ArrowUpRight, CheckCircle2, Mail, MessageCircle, ShieldCheck, X } from "lucide-react";
import { apiRequest } from "./lib/api";

type Props = { onClose: () => void; userName: string; userEmail: string; organizationName: string; isPlatformAdmin?: boolean };
type TicketResult = { success: boolean; ticket: { reference: string; createdAt: string } };
const categories = [{value:"ACCOUNT",label:"Account & access"},{value:"TECHNICAL",label:"Technical issue"},{value:"BILLING",label:"Subscription & billing"},{value:"ONBOARDING",label:"Getting started"},{value:"OTHER",label:"Other inquiry"}];

type Ticket = { id: string; reference: string; name: string; email: string; category: string; subject: string; message: string; status: "OPEN" | "IN_PROGRESS" | "RESOLVED"; createdAt: string };

export default function SupportCenter({onClose,userName,userEmail,organizationName,isPlatformAdmin=false}:Props) {
 const [name,setName]=useState(userName),[email,setEmail]=useState(userEmail),[category,setCategory]=useState("TECHNICAL"),[subject,setSubject]=useState(""),[message,setMessage]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState(""),[reference,setReference]=useState(""),[whatsappUrl,setWhatsappUrl]=useState(""),[showInbox,setShowInbox]=useState(false),[tickets,setTickets]=useState<Ticket[]>([]),[inboxBusy,setInboxBusy]=useState(false),[inboxError,setInboxError]=useState("");
 async function loadTickets(){setInboxBusy(true);setInboxError("");try{const result=await apiRequest<{tickets:Ticket[]}>("/api/platform/support/tickets");setTickets(result.tickets);}catch(err){setInboxError(err instanceof Error?err.message:"Could not load support tickets.");}finally{setInboxBusy(false);}}
 async function updateTicket(id:string,status:Ticket["status"]){setInboxBusy(true);setInboxError("");try{await apiRequest("/api/platform/support/tickets/"+id,{method:"PATCH",body:JSON.stringify({status})});await loadTickets();}catch(err){setInboxError(err instanceof Error?err.message:"Could not update ticket.");setInboxBusy(false);}}
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();setBusy(true);setError("");
  try{
   const result=await apiRequest<TicketResult>("/api/support/tickets",{method:"POST",body:JSON.stringify({name,email,category,subject,message:organizationName?`Workspace: ${organizationName}

${message}`:message})});
   const ref=result.ticket.reference;setReference(ref);
   const whatsappMessage=["NEXORA SUPPORT REQUEST",`Ticket: ${ref}`,`Name: ${name}`,`Email: ${email}`,`Category: ${categories.find(item=>item.value===category)?.label??category}`,`Subject: ${subject}`,`Message: ${message}`].join("\n");
   setWhatsappUrl(`https://wa.me/254718896349?text=${encodeURIComponent(whatsappMessage)}`);
  }catch(err){setError(err instanceof Error?err.message:"Your request could not be submitted. Please try again.");}
  finally{setBusy(false);}
 }
 return <div className="modal-backdrop support-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
  <section className="modal support-modal" role="dialog" aria-modal="true" aria-labelledby="support-title">
   <button className="modal-close icon-btn" onClick={onClose} aria-label="Close support centre"><X size={18}/></button>
   <span className="modal-kicker">NEXORA CUSTOMER CARE</span><h2 id="support-title">How can we help?</h2>{isPlatformAdmin&&<button type="button" className="btn secondary" onClick={()=>{setShowInbox(value=>!value);if(!showInbox)void loadTickets();}}>{showInbox?"Back to support form":"Open support inbox"}</button>}
   <p>Send our support team a request. Your ticket is recorded, and WhatsApp opens with the details ready for you to send.</p>
   {showInbox&&isPlatformAdmin?<div className="support-inbox"><h3>Customer support inbox</h3><p>Review incoming customer requests and update their status.</p>{inboxError&&<p className="form-error">{inboxError}</p>}{inboxBusy&&<p>Loading support requests…</p>}{!inboxBusy&&!tickets.length&&<p>No support requests have been received yet.</p>}{tickets.map(ticket=><article className="support-ticket" key={ticket.id}><div className="support-ticket-heading"><strong>{ticket.subject}</strong><span>{ticket.reference}</span></div><p>{ticket.name} · {ticket.email} · {ticket.category.replace("_"," ")}</p><p>{ticket.message}</p><small>{new Date(ticket.createdAt).toLocaleString()}</small><select aria-label={"Status for "+ticket.reference} value={ticket.status} disabled={inboxBusy} onChange={event=>void updateTicket(ticket.id,event.target.value as Ticket["status"])}><option value="OPEN">Open</option><option value="IN_PROGRESS">In progress</option><option value="RESOLVED">Resolved</option></select><a href={"mailto:"+ticket.email+"?subject="+encodeURIComponent("Re: "+ticket.subject+" ["+ticket.reference+"]")}>Reply by email</a></article>)}</div>:reference?<div className="support-success"><CheckCircle2 size={30}/><h3>Support request recorded</h3><p>Your reference number is <strong>{reference}</strong>.</p><p>Your inquiry is saved. Open WhatsApp below and press <strong>Send</strong> to notify our support team.</p><a className="btn primary" href={whatsappUrl} target="_blank" rel="noopener noreferrer"><MessageCircle size={15}/> Continue to WhatsApp</a><button className="btn secondary" type="button" onClick={onClose}>Done</button></div>:
   <form onSubmit={submit} className="support-form">
    <div className="support-form-grid"><label>Your name<input required minLength={2} maxLength={100} value={name} onChange={e=>setName(e.target.value)} placeholder="Full name"/></label><label>Email address<input required type="email" maxLength={254} value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@company.com"/></label></div>
    <label>What do you need help with?<select value={category} onChange={e=>setCategory(e.target.value)}>{categories.map(item=><option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
    <label>Subject<input required minLength={4} maxLength={140} value={subject} onChange={e=>setSubject(e.target.value)} placeholder="Briefly describe your inquiry"/></label>
    <label>Message<textarea required minLength={15} maxLength={4000} rows={5} value={message} onChange={e=>setMessage(e.target.value)} placeholder="Tell us what happened or what you need help with…"/></label>
    {error&&<p className="form-error" role="alert">{error}</p>}
    <div className="support-contact-row"><a href="https://whatsapp.com/channel/0029VbDkxZqCHDyeqVUgsE1q" target="_blank" rel="noopener noreferrer"><MessageCircle size={15}/> Follow Nexora on WhatsApp <span>Official channel · Updates & announcements</span><ArrowUpRight size={13}/></a><a href="mailto:architectvince7@gmail.com?subject=Nexora%20Support%20Inquiry"><Mail size={15}/> Email support <span>architectvince7@gmail.com</span><ArrowUpRight size={13}/></a></div>
    <div className="modal-actions"><button type="button" className="btn secondary" onClick={onClose} disabled={busy}>Cancel</button><button type="submit" className="btn primary" disabled={busy}><MessageCircle size={15}/>{busy?"Submitting…":"Submit support request"}</button></div>
    <small className="demo-note"><ShieldCheck size={13}/> Do not include passwords, payment card details or sensitive employee records.</small>
   </form>}
  </section>
 </div>;
}

import { useState, type FormEvent } from "react";
import { ArrowUpRight, CheckCircle2, Mail, MessageCircle, ShieldCheck, X } from "lucide-react";
import { apiRequest } from "./lib/api";

type Props = { onClose: () => void; userName: string; userEmail: string; organizationName: string };
type TicketResult = { success: boolean; ticket: { reference: string; createdAt: string } };
const categories = [{value:"ACCOUNT",label:"Account & access"},{value:"TECHNICAL",label:"Technical issue"},{value:"BILLING",label:"Subscription & billing"},{value:"ONBOARDING",label:"Getting started"},{value:"OTHER",label:"Other inquiry"}];

export default function SupportCenter({onClose,userName,userEmail,organizationName}:Props) {
 const [name,setName]=useState(userName),[email,setEmail]=useState(userEmail),[category,setCategory]=useState("TECHNICAL"),[subject,setSubject]=useState(""),[message,setMessage]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState(""),[reference,setReference]=useState(""),[whatsappUrl,setWhatsappUrl]=useState("");
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();setBusy(true);setError("");
  try{
   const result=await apiRequest<TicketResult>("/api/support/tickets",{method:"POST",body:JSON.stringify({name,email,category,subject,message:organizationName?`Workspace: ${organizationName}\n\n${message}`:message})});
   const ref=result.ticket.reference;setReference(ref);
   const whatsappMessage=["NEXORA SUPPORT REQUEST",`Ticket: ${ref}`,`Name: ${name}`,`Email: ${email}`,`Category: ${categories.find(item=>item.value===category)?.label??category}`,`Subject: ${subject}`,`Message: ${message}`].join("\n");
   setWhatsappUrl(`https://wa.me/254718896349?text=${encodeURIComponent(whatsappMessage)}`);
  }catch(err){setError(err instanceof Error?err.message:"Your request could not be submitted. Please try again.");}
  finally{setBusy(false);}
 }
 return <div className="modal-backdrop support-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose();}}>
  <section className="modal support-modal" role="dialog" aria-modal="true" aria-labelledby="support-title">
   <button className="modal-close icon-btn" onClick={onClose} aria-label="Close support centre"><X size={18}/></button>
   <span className="modal-kicker">NEXORA CUSTOMER CARE</span><h2 id="support-title">How can we help?</h2>
   <p>Send our support team a request. Your ticket is recorded, and WhatsApp opens with the details ready for you to send.</p>
   {reference?<div className="support-success"><CheckCircle2 size={30}/><h3>Support request recorded</h3><p>Your reference number is <strong>{reference}</strong>.</p><p>Your inquiry is saved. Open WhatsApp below and press <strong>Send</strong> to notify our support team.</p><a className="btn primary" href={whatsappUrl} target="_blank" rel="noopener noreferrer"><MessageCircle size={15}/> Continue to WhatsApp</a><button className="btn secondary" type="button" onClick={onClose}>Done</button></div>:
   <form onSubmit={submit} className="support-form">
    <div className="support-form-grid"><label>Your name<input required minLength={2} maxLength={100} value={name} onChange={e=>setName(e.target.value)} placeholder="Full name"/></label><label>Email address<input required type="email" maxLength={254} value={email} onChange={e=>setEmail(e.target.value)} placeholder="you@company.com"/></label></div>
    <label>What do you need help with?<select value={category} onChange={e=>setCategory(e.target.value)}>{categories.map(item=><option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
    <label>Subject<input required minLength={4} maxLength={140} value={subject} onChange={e=>setSubject(e.target.value)} placeholder="Briefly describe your inquiry"/></label>
    <label>Message<textarea required minLength={15} maxLength={4000} rows={5} value={message} onChange={e=>setMessage(e.target.value)} placeholder="Tell us what happened or what you need help with…"/></label>
    {error&&<p className="form-error" role="alert">{error}</p>}
    <div className="support-contact-row"><a href="mailto:architectvince7@gmail.com?subject=Nexora%20Support%20Inquiry"><Mail size={15}/> Email support <span>architectvince7@gmail.com</span><ArrowUpRight size={13}/></a></div>
    <div className="modal-actions"><button type="button" className="btn secondary" onClick={onClose} disabled={busy}>Cancel</button><button type="submit" className="btn primary" disabled={busy}><MessageCircle size={15}/>{busy?"Submitting…":"Submit support request"}</button></div>
    <small className="demo-note"><ShieldCheck size={13}/> Do not include passwords, payment card details or sensitive employee records.</small>
   </form>}
  </section>
 </div>;
}

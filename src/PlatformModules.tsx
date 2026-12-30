import { useEffect, useMemo, useState } from "react";
import { Activity, Building2, CreditCard, ReceiptText, RefreshCw, Server, ShieldCheck, UserRound, Users } from "lucide-react";
import { apiRequest } from "./lib/api";
import { CompanyIdentity } from "./Identity";

type Subscription = { id:string; status:string; billingInterval:string; trialEndsAt:string|null; currentPeriodEnd:string|null; organization:{name:string;logoData?:string|null;slug:string;billingProfile:{billingEmail:string;billingPhone:string;billingContactName:string}|null;memberships:Array<{user:{name:string;email:string}}>}; plan:{id:string;name:string} };
type Plan = {id:string;code:string;name:string};
type MoneyByCurrency = Array<{currency:string;amount:number}>;
type Analytics = { generatedAt:string; totals:{organizations:number;users:number;employees:number;suspendedOrganizations:number;suspendedUsers:number;newOrganizations:number;newUsers:number}; revenue:{mrrByCurrency:MoneyByCurrency;arrByCurrency:MoneyByCurrency;collected30dByCurrency:MoneyByCurrency;outstandingByCurrency:MoneyByCurrency;overdueByCurrency:MoneyByCurrency}; subscriptionsByStatus:Array<{status:string;count:number}>; subscriptionsByPlan:Array<{plan:string;code:string;count:number}> };
type Health = {status:string;checkedAt:string;uptimeSeconds:number;database:string;api:string};
type Audit = {id:string;actorUserId:string;action:string;entityType:string;entityId:string;reason:string|null;createdAt:string};
type Pagination = {page:number;limit:number;total:number;pages:number};

export default function PlatformModules({activePage}:{activePage:string}) {
  const [subscriptions,setSubscriptions]=useState<Subscription[]>([]);
  const [plans,setPlans]=useState<Plan[]>([]);
  const [analytics,setAnalytics]=useState<Analytics|null>(null);
  const [health,setHealth]=useState<Health|null>(null);
  const [logs,setLogs]=useState<Audit[]>([]);
  const [search,setSearch]=useState("");
  const [subscriptionPage,setSubscriptionPage]=useState(1);
  const [subscriptionPagination,setSubscriptionPagination]=useState<Pagination>({page:1,limit:25,total:0,pages:1});
  const [subscriptionLoading,setSubscriptionLoading]=useState(true);
  const [subscriptionRefresh,setSubscriptionRefresh]=useState(0);
  const [auditSearch,setAuditSearch]=useState("");
  const [entity,setEntity]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState("");
  const [reminderBusy,setReminderBusy]=useState("");
  const [reminderResult,setReminderResult]=useState<Record<string,{status:string;error?:string;phoneNumber?:string;message?:string}>>({});

  async function load() {
    const [a,l,p]=await Promise.all([
      apiRequest<Analytics>("/api/platform/analytics"),
      apiRequest<{logs:Audit[]}>("/api/platform/audit-logs"),
      apiRequest<{plans:Plan[]}>("/api/plans")
    ]);
    setAnalytics(a);setLogs(l.logs);setPlans(p.plans);
    try { setHealth(await apiRequest<Health>("/api/platform/health")); }
    catch { setHealth({status:"degraded",checkedAt:new Date().toISOString(),uptimeSeconds:0,database:"unavailable",api:"online"}); }
  }
  useEffect(()=>{void load().catch(e=>setError(e instanceof Error?e.message:"Could not load platform controls."));},[]);

  useEffect(()=>{
    let alive=true;
    setSubscriptionLoading(true);
    const query=new URLSearchParams({page:String(subscriptionPage),limit:"25",search});
    apiRequest<{subscriptions:Subscription[];pagination:Pagination}>("/api/platform/subscriptions?"+query)
      .then(result=>{if(!alive)return;setSubscriptions(result.subscriptions);setSubscriptionPagination(result.pagination);})
      .catch(cause=>{if(alive)setError(cause instanceof Error?cause.message:"Could not load subscriptions.");})
      .finally(()=>{if(alive)setSubscriptionLoading(false);});
    return ()=>{alive=false;};
  },[subscriptionPage,search,subscriptionRefresh]);

  async function changeStatus(item:Subscription,patch:{status?:string;planId?:string}) {
    const reason=window.prompt("Reason for this subscription change (minimum 5 characters):");
    if(reason===null)return;
    if(reason.trim().length<5){setError("A reason of at least 5 characters is required.");return;}
    setBusy(item.id);setError("");
    try { await apiRequest("/api/platform/subscriptions/"+item.id,{method:"PATCH",body:JSON.stringify({...patch,reason:reason.trim()})});await load();setSubscriptionRefresh(value=>value+1); }
    catch(e){setError(e instanceof Error?e.message:"Subscription update failed.");}
    finally{setBusy("");}
  }
  async function sendRenewalReminder(item:Subscription) {
    setReminderBusy(item.id);setError("");
    try {
      const result=await apiRequest<{emailStatus:string;emailError?:string|null;phoneNumber:string;message:string}>(`/api/platform/subscriptions/${item.id}/remind`,{method:"POST"});
      setReminderResult(current=>({...current,[item.id]:{status:result.emailStatus,error:result.emailError??undefined,phoneNumber:result.phoneNumber,message:result.message}}));
    } catch(cause) { setError(cause instanceof Error?cause.message:"Could not send the renewal reminder."); }
    finally { setReminderBusy(""); }
  }
  const visibleSubscriptions=useMemo(()=>subscriptions,[subscriptions]);
  const visibleLogs=useMemo(()=>logs.filter(l=>(!entity||l.entityType===entity)&&[l.action,l.entityType,l.entityId,l.actorUserId,l.reason||""].some(v=>v.toLowerCase().includes(auditSearch.toLowerCase()))),[logs,entity,auditSearch]);

  return <>
    {error&&<div className="platform-alert platform-action-alert">{error}</div>}
    {activePage === "subscriptions" && <>
    <section className="platform-section" id="platform-subscriptions">
      <div className="platform-section-head"><div><h2>Subscription management</h2><p>Manage subscription lifecycle, assign plans and review trial or payment status. M-Pesa collection is currently sandbox-only.</p></div><label className="platform-search"><input value={search} onChange={e=>{setSearch(e.target.value);setSubscriptionPage(1)}} placeholder="Search all workspaces…"/></label></div>
      <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Workspace</th><th>Plan</th><th>Status</th><th>Billing</th><th>Countdown</th><th>Renewal contact</th><th>Plan / status</th></tr></thead><tbody>
        {visibleSubscriptions.map(item=>{const days=item.currentPeriodEnd?Math.ceil((new Date(item.currentPeriodEnd).getTime()-Date.now())/86400000):null;const reminder=reminderResult[item.id];const phone=item.organization.billingProfile?.billingPhone||"";const smsHref=reminder?.message&&phone?`sms:${phone.replace(/[^+0-9]/g,"")}?body=${encodeURIComponent(reminder.message)}`:null;return <tr key={item.id}><td><CompanyIdentity name={item.organization.name} logoData={item.organization.logoData} subtitle={item.organization.slug} /></td><td>{item.plan.name}</td><td>{item.status.replaceAll("_"," ")}</td><td>{item.billingInterval}</td><td>{days===null?"No expiry":(item.status==="PAST_DUE"||item.status==="CANCELED")?`Grace: ${Math.max(0,7-Math.floor((Date.now()-new Date(item.currentPeriodEnd!).getTime())/86400000))} days left`:days>1?`${days} days left`:days===1?"1 day left":days===0?"Ends today":`${Math.abs(days)} days overdue`}{item.currentPeriodEnd&&<small>{new Date(item.currentPeriodEnd).toLocaleDateString()}</small>}</td><td><div className="platform-user-actions"><button type="button" className="platform-org-action reactivate" disabled={reminderBusy===item.id} onClick={()=>void sendRenewalReminder(item)}>{reminderBusy===item.id?"Sending…":"Email reminder"}</button>{smsHref&&<a className="platform-org-action" href={smsHref}>Prepare SMS</a>}</div>{reminder&&<small>{reminder.status==="sent"?"Email sent":reminder.status==="not_configured"?"Email not configured":reminder.error||"Email failed"}</small>}{phone&&<small>{phone}</small>}</td><td><div className="platform-user-actions"><select aria-label={"Change plan for "+item.organization.name} disabled={busy===item.id} value={item.plan.id} onChange={e=>void changeStatus(item,{planId:e.target.value})}>{plans.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select><select aria-label={"Change status for "+item.organization.name} value={item.status} disabled={busy===item.id} onChange={e=>void changeStatus(item,{status:e.target.value})}>{["ACTIVE","TRIALING","PAST_DUE","CANCELED","EXPIRED"].map(v=><option key={v} value={v}>{v.replaceAll("_"," ")}</option>)}</select></div></td></tr>})}
        {!visibleSubscriptions.length&&<tr><td colSpan={7} className="platform-empty">{subscriptionLoading?"Loading subscriptions…":"No subscriptions found."}</td></tr>}
      </tbody></table></div>
      <div className="platform-pagination"><span>{subscriptionLoading?"Loading subscriptions…":"Showing "+(subscriptions.length?((subscriptionPage-1)*subscriptionPagination.limit+1):0)+"–"+Math.min(subscriptionPage*subscriptionPagination.limit,subscriptionPagination.total)+" of "+subscriptionPagination.total+" subscriptions"}</span><div><button type="button" disabled={subscriptionLoading||subscriptionPage<=1} onClick={()=>setSubscriptionPage(page=>Math.max(1,page-1))}>Previous</button><strong>Page {subscriptionPagination.page} of {subscriptionPagination.pages}</strong><button type="button" disabled={subscriptionLoading||subscriptionPage>=subscriptionPagination.pages} onClick={()=>setSubscriptionPage(page=>Math.min(subscriptionPagination.pages,page+1))}>Next</button></div></div>
    </section>
    </>}
    {activePage === "analytics" && <>
    <section className="platform-section platform-analytics-section" id="platform-analytics">
      <div className="platform-section-head platform-analytics-heading">
        <div><span className="platform-analytics-kicker"><Activity size={13}/> PLATFORM INSIGHTS</span><h2>Platform analytics</h2><p>Account growth and subscription mix across the Nexora platform.</p></div>
        {analytics&&<span className="platform-analytics-updated">Updated {new Date(analytics.generatedAt).toLocaleString()}</span>}
      </div>
      {analytics&&(()=>{
        const statusTotal=analytics.subscriptionsByStatus.reduce((sum,item)=>sum+item.count,0);
        const planTotal=analytics.subscriptionsByPlan.reduce((sum,item)=>sum+item.count,0);
        return <>
          <div className="platform-analytics-summary">
            <article className="platform-analytics-stat growth"><span className="platform-analytics-stat-icon"><CreditCard size={18}/></span><div><small>MONTHLY RECURRING REVENUE</small><strong>{analytics.revenue.mrrByCurrency.length ? analytics.revenue.mrrByCurrency.map(item=>item.currency+" "+item.amount.toLocaleString("en-KE",{maximumFractionDigits:2})).join(" · ") : "—"}</strong><span>Annualized: {analytics.revenue.arrByCurrency.map(item=>item.currency+" "+item.amount.toLocaleString("en-KE",{maximumFractionDigits:2})).join(" · ") || "—"}</span></div></article>
            <article className="platform-analytics-stat users"><span className="platform-analytics-stat-icon"><Activity size={18}/></span><div><small>COLLECTED · LAST 30 DAYS</small><strong>{analytics.revenue.collected30dByCurrency.map(item=>item.currency+" "+item.amount.toLocaleString("en-KE",{maximumFractionDigits:2})).join(" · ") || "—"}</strong><span>Verified successful payments only</span></div></article>
            <article className="platform-analytics-stat suspended"><span className="platform-analytics-stat-icon"><ReceiptText size={18}/></span><div><small>OUTSTANDING INVOICES</small><strong>{analytics.revenue.outstandingByCurrency.map(item=>item.currency+" "+item.amount.toLocaleString("en-KE",{maximumFractionDigits:2})).join(" · ") || "—"}</strong><span>Open invoice balances</span></div></article>
            <article className="platform-analytics-stat restricted"><span className="platform-analytics-stat-icon"><CreditCard size={18}/></span><div><small>OVERDUE INVOICES</small><strong>{analytics.revenue.overdueByCurrency.map(item=>item.currency+" "+item.amount.toLocaleString("en-KE",{maximumFractionDigits:2})).join(" · ") || "—"}</strong><span>Open invoices past due date</span></div></article>
          </div>
          <div className="platform-analytics-summary">
            <article className="platform-analytics-stat growth"><span className="platform-analytics-stat-icon"><Building2 size={18}/></span><div><small>NEW WORKSPACES</small><strong>{analytics.totals.newOrganizations.toLocaleString()}</strong><span>Created in the last 30 days</span></div></article>
            <article className="platform-analytics-stat users"><span className="platform-analytics-stat-icon"><Users size={18}/></span><div><small>NEW USERS</small><strong>{analytics.totals.newUsers.toLocaleString()}</strong><span>Registered in the last 30 days</span></div></article>
            <article className="platform-analytics-stat suspended"><span className="platform-analytics-stat-icon"><ShieldCheck size={18}/></span><div><small>SUSPENDED WORKSPACES</small><strong>{analytics.totals.suspendedOrganizations.toLocaleString()}</strong><span>Currently restricted</span></div></article>
            <article className="platform-analytics-stat restricted"><span className="platform-analytics-stat-icon"><UserRound size={18}/></span><div><small>SUSPENDED USERS</small><strong>{analytics.totals.suspendedUsers.toLocaleString()}</strong><span>Currently restricted</span></div></article>
          </div>
          <div className="platform-analytics-breakdowns">
            <article className="platform-analytics-panel">
              <div className="platform-analytics-panel-head"><div><span className="platform-analytics-panel-icon"><Activity size={16}/></span><div><h3>Subscription status</h3><p>Distribution by current lifecycle state</p></div></div><strong>{statusTotal.toLocaleString()}<small> TOTAL</small></strong></div>
              {analytics.subscriptionsByStatus.length? <div className="platform-analytics-bars">{analytics.subscriptionsByStatus.map(item=>{const pct=statusTotal?Math.round(item.count/statusTotal*100):0;return <div className="platform-analytics-bar-row" key={item.status}><div className="platform-analytics-bar-label"><span>{item.status.replaceAll("_"," ")}</span><strong>{item.count.toLocaleString()} <small>{pct}%</small></strong></div><div className="platform-analytics-track" role="progressbar" aria-label={item.status.replaceAll("_"," ")} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><span className={"status-"+item.status.toLowerCase().replaceAll("_","-")} style={{width:pct+"%"}}/></div></div>})}</div>:<p className="platform-analytics-empty">No subscription status data yet.</p>}
            </article>
            <article className="platform-analytics-panel">
              <div className="platform-analytics-panel-head"><div><span className="platform-analytics-panel-icon plans"><CreditCard size={16}/></span><div><h3>Subscriptions by plan</h3><p>Workspace allocation across plans</p></div></div><strong>{planTotal.toLocaleString()}<small> TOTAL</small></strong></div>
              {analytics.subscriptionsByPlan.length? <div className="platform-analytics-bars">{analytics.subscriptionsByPlan.map(item=>{const pct=planTotal?Math.round(item.count/planTotal*100):0;return <div className="platform-analytics-bar-row" key={item.code}><div className="platform-analytics-bar-label"><span>{item.plan}</span><strong>{item.count.toLocaleString()} <small>{pct}%</small></strong></div><div className="platform-analytics-track" role="progressbar" aria-label={item.plan} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><span className="plan-fill" style={{width:pct+"%"}}/></div></div>})}</div>:<p className="platform-analytics-empty">No plan allocation data yet.</p>}
            </article>
          </div>
          <p className="platform-analytics-footnote">Figures reflect the latest platform API snapshot. Growth counters cover the trailing 30-day period.</p>
        </>;
      })()}
    </section>
    </>}
    {activePage === "health" && <>
    <section className="platform-section" id="platform-health">
      <div className="platform-section-head"><div><h2>System health</h2><p>Point-in-time checks, not historical uptime monitoring.</p></div><span className={"platform-status "+(health?.status==="operational"?"active":"inactive")}>{health?.status??"Checking"}</span></div>
      <div className="platform-health-grid"><div><Server size={18}/><span>API</span><strong>{health?.api??"—"}</strong></div><div><CreditCard size={18}/><span>Database</span><strong>{health?.database??"—"}</strong></div><div><Activity size={18}/><span>Process uptime</span><strong>{health?Math.floor(health.uptimeSeconds/3600)+"h "+Math.floor(health.uptimeSeconds%3600/60)+"m":"—"}</strong></div><div><RefreshCw size={18}/><span>Last check</span><strong>{health?new Date(health.checkedAt).toLocaleTimeString():"—"}</strong></div></div>
    </section>
    </>}
    {activePage === "audit" && <>
    <section className="platform-section" id="platform-audit">
      <div className="platform-section-head"><div><h2>Platform audit trail</h2><p>Latest administrative actions recorded by the API.</p></div><label className="platform-search"><input value={auditSearch} onChange={e=>setAuditSearch(e.target.value)} placeholder="Search audit trail…"/></label></div>
      <div className="platform-audit-filter"><select value={entity} onChange={e=>setEntity(e.target.value)}><option value="">All entity types</option><option value="ORGANIZATION">Organizations</option><option value="USER">Users</option><option value="SUBSCRIPTION">Subscriptions</option></select></div>
      <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Action</th><th>Entity</th><th>Entity ID</th><th>Reason</th><th>Administrator ID</th><th>Date</th></tr></thead><tbody>
        {visibleLogs.map(log=><tr key={log.id}><td><strong>{log.action.replaceAll("_"," ")}</strong></td><td>{log.entityType}</td><td><small>{log.entityId}</small></td><td>{log.reason||"—"}</td><td><small>{log.actorUserId}</small></td><td>{new Date(log.createdAt).toLocaleString()}</td></tr>)}
        {!visibleLogs.length&&<tr><td colSpan={6} className="platform-empty">No audit records match these filters.</td></tr>}
      </tbody></table></div>
    </section>
    </>}
  </>;
}

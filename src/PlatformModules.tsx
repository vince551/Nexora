import { useEffect, useMemo, useState } from "react";
import { Activity, CreditCard, RefreshCw, Server } from "lucide-react";
import { apiRequest } from "./lib/api";

type Subscription = { id:string; status:string; billingInterval:string; trialEndsAt:string|null; organization:{name:string;slug:string}; plan:{id:string;name:string} };
type Plan = {id:string;code:string;name:string};
type Analytics = { generatedAt:string; totals:{organizations:number;users:number;employees:number;suspendedOrganizations:number;suspendedUsers:number;newOrganizations:number;newUsers:number}; subscriptionsByStatus:Array<{status:string;count:number}>; subscriptionsByPlan:Array<{plan:string;code:string;count:number}> };
type Health = {status:string;checkedAt:string;uptimeSeconds:number;database:string;api:string};
type Audit = {id:string;actorUserId:string;action:string;entityType:string;entityId:string;reason:string|null;createdAt:string};
type Pagination = {page:number;limit:number;total:number;pages:number};

export default function PlatformModules() {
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
  const visibleSubscriptions=useMemo(()=>subscriptions,[subscriptions]);
  const visibleLogs=useMemo(()=>logs.filter(l=>(!entity||l.entityType===entity)&&[l.action,l.entityType,l.entityId,l.actorUserId,l.reason||""].some(v=>v.toLowerCase().includes(auditSearch.toLowerCase()))),[logs,entity,auditSearch]);

  return <>
    {error&&<div className="platform-alert platform-action-alert">{error}</div>}
    <section className="platform-section" id="platform-subscriptions">
      <div className="platform-section-head"><div><h2>Subscription management</h2><p>Manage subscription lifecycle, assign plans and review trial or payment status. M-Pesa collection is currently sandbox-only.</p></div><label className="platform-search"><input value={search} onChange={e=>{setSearch(e.target.value);setSubscriptionPage(1)}} placeholder="Search all workspaces…"/></label></div>
      <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Workspace</th><th>Plan</th><th>Status</th><th>Billing</th><th>Trial ends</th><th>Plan / status</th></tr></thead><tbody>
        {visibleSubscriptions.map(item=><tr key={item.id}><td><strong>{item.organization.name}</strong><small>{item.organization.slug}</small></td><td>{item.plan.name}</td><td>{item.status.replaceAll("_"," ")}</td><td>{item.billingInterval}</td><td>{item.trialEndsAt?new Date(item.trialEndsAt).toLocaleDateString():"—"}</td><td><div className="platform-user-actions"><select aria-label={"Change plan for "+item.organization.name} disabled={busy===item.id} value={item.plan.id} onChange={e=>void changeStatus(item,{planId:e.target.value})}>{plans.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select><select aria-label={"Change status for "+item.organization.name} value={item.status} disabled={busy===item.id} onChange={e=>void changeStatus(item,{status:e.target.value})}>{["ACTIVE","TRIALING","PAST_DUE","CANCELED","EXPIRED"].map(v=><option key={v} value={v}>{v.replaceAll("_"," ")}</option>)}</select></div></td></tr>)}
        {!visibleSubscriptions.length&&<tr><td colSpan={6} className="platform-empty">{subscriptionLoading?"Loading subscriptions…":"No subscriptions found."}</td></tr>}
      </tbody></table></div>
      <div className="platform-pagination"><span>{subscriptionLoading?"Loading subscriptions…":"Showing "+(subscriptions.length?((subscriptionPage-1)*subscriptionPagination.limit+1):0)+"–"+Math.min(subscriptionPage*subscriptionPagination.limit,subscriptionPagination.total)+" of "+subscriptionPagination.total+" subscriptions"}</span><div><button type="button" disabled={subscriptionLoading||subscriptionPage<=1} onClick={()=>setSubscriptionPage(page=>Math.max(1,page-1))}>Previous</button><strong>Page {subscriptionPagination.page} of {subscriptionPagination.pages}</strong><button type="button" disabled={subscriptionLoading||subscriptionPage>=subscriptionPagination.pages} onClick={()=>setSubscriptionPage(page=>Math.min(subscriptionPagination.pages,page+1))}>Next</button></div></div>
    </section>
    <section className="platform-section" id="platform-analytics">
      <div className="platform-section-head"><div><h2>Platform analytics</h2><p>New account growth over the last 30 days and subscription distribution.</p></div></div>
      {analytics&&<>
        <div className="platform-analytics-grid">
          <article className="platform-metric"><span className="platform-metric-label">New workspaces · 30d</span><strong>{analytics.totals.newOrganizations}</strong></article>
          <article className="platform-metric"><span className="platform-metric-label">New users · 30d</span><strong>{analytics.totals.newUsers}</strong></article>
          <article className="platform-metric"><span className="platform-metric-label">Suspended workspaces</span><strong>{analytics.totals.suspendedOrganizations}</strong></article>
          <article className="platform-metric"><span className="platform-metric-label">Suspended users</span><strong>{analytics.totals.suspendedUsers}</strong></article>
        </div>
        <div className="platform-breakdown"><div><h3>Subscriptions by status</h3>{analytics.subscriptionsByStatus.map(x=><p key={x.status}><span>{x.status.replaceAll("_"," ")}</span><strong>{x.count}</strong></p>)}</div><div><h3>Subscriptions by plan</h3>{analytics.subscriptionsByPlan.map(x=><p key={x.code}><span>{x.plan}</span><strong>{x.count}</strong></p>)}</div></div>
      </>}
    </section>
    <section className="platform-section" id="platform-health">
      <div className="platform-section-head"><div><h2>System health</h2><p>Point-in-time checks, not historical uptime monitoring.</p></div><span className={"platform-status "+(health?.status==="operational"?"active":"inactive")}>{health?.status??"Checking"}</span></div>
      <div className="platform-health-grid"><div><Server size={18}/><span>API</span><strong>{health?.api??"—"}</strong></div><div><CreditCard size={18}/><span>Database</span><strong>{health?.database??"—"}</strong></div><div><Activity size={18}/><span>Process uptime</span><strong>{health?Math.floor(health.uptimeSeconds/3600)+"h "+Math.floor(health.uptimeSeconds%3600/60)+"m":"—"}</strong></div><div><RefreshCw size={18}/><span>Last check</span><strong>{health?new Date(health.checkedAt).toLocaleTimeString():"—"}</strong></div></div>
    </section>
    <section className="platform-section" id="platform-audit">
      <div className="platform-section-head"><div><h2>Platform audit trail</h2><p>Latest administrative actions recorded by the API.</p></div><label className="platform-search"><input value={auditSearch} onChange={e=>setAuditSearch(e.target.value)} placeholder="Search audit trail…"/></label></div>
      <div className="platform-audit-filter"><select value={entity} onChange={e=>setEntity(e.target.value)}><option value="">All entity types</option><option value="ORGANIZATION">Organizations</option><option value="USER">Users</option><option value="SUBSCRIPTION">Subscriptions</option></select></div>
      <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Action</th><th>Entity</th><th>Entity ID</th><th>Reason</th><th>Administrator ID</th><th>Date</th></tr></thead><tbody>
        {visibleLogs.map(log=><tr key={log.id}><td><strong>{log.action.replaceAll("_"," ")}</strong></td><td>{log.entityType}</td><td><small>{log.entityId}</small></td><td>{log.reason||"—"}</td><td><small>{log.actorUserId}</small></td><td>{new Date(log.createdAt).toLocaleString()}</td></tr>)}
        {!visibleLogs.length&&<tr><td colSpan={6} className="platform-empty">No audit records match these filters.</td></tr>}
      </tbody></table></div>
    </section>
  </>;
}

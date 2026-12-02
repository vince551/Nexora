import { useEffect, useState, type FormEvent } from "react";
import { AlertCircle, CheckCircle2, Download, FileText, LoaderCircle, Save } from "lucide-react";
import { apiRequest } from "./lib/api";
import "./billing.css";

type BillingProfile = {
  legalName: string; billingEmail: string; billingPhone: string;
  address: string; taxPin: string; billingContactName: string;
};
type Invoice = {
  id: string; invoiceNumber: string; status: string; currency: string;
  subtotal: string; taxAmount: string; total: string; description: string;
  issueDate: string; dueDate: string; paidAt: string | null;
  billingSnapshot: BillingProfile;
  payments: Array<{ id: string; provider: string; status: string; amount: string; providerReference: string | null; createdAt: string }>;
};
const emptyProfile: BillingProfile = {
  legalName: "", billingEmail: "", billingPhone: "", address: "", taxPin: "", billingContactName: "",
};
const money = (currency: string, value: string) => `${currency} ${Number(value).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type PlanOption = { id: string; code: string; name: string; monthlyPrice: string | null; yearlyPrice: string | null; currency: string; maxEmployees: number | null; maxStorageMb: number | null; sortOrder: number };

export default function BillingSection({ canManage, organizationId, plans, currentPlanId, selectedPlanId, onSelectPlan, defaultBillingInterval }: {
  canManage: boolean;
  organizationId: string;
  plans: PlanOption[];
  currentPlanId: string;
  selectedPlanId: string;
  onSelectPlan: (planId: string) => void;
  defaultBillingInterval: "MONTHLY" | "YEARLY";
}) {
  const [profile, setProfile] = useState<BillingProfile>(emptyProfile);
  const [billingInterval, setBillingInterval] = useState<"MONTHLY" | "YEARLY">(defaultBillingInterval);
  const currentPlan = plans.find(plan => plan.id === currentPlanId);
  const availablePlans = plans.filter(plan => !currentPlan || plan.sortOrder >= currentPlan.sortOrder);
  const selectedPlan = plans.find(plan => plan.id === selectedPlanId) ?? currentPlan;
  const selectedAmount = billingInterval === "YEARLY" ? selectedPlan?.yearlyPrice : selectedPlan?.monthlyPrice;
  const canGenerateInvoice = !!selectedPlan && Number(selectedAmount) > 0;
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [phoneNumbers, setPhoneNumbers] = useState<Record<string, string>>({});
  const [payingInvoiceId, setPayingInvoiceId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const openInvoice = invoices.find(invoice => invoice.status === "OPEN" || invoice.status === "OVERDUE");

  async function load() {
    setLoading(true); setError("");
    try {
      const [profileResult, invoiceResult] = await Promise.all([
        apiRequest<{ profile: BillingProfile | null }>("/api/billing/profile", {}, organizationId),
        apiRequest<{ invoices: Invoice[] }>("/api/billing/invoices", {}, organizationId),
      ]);
      setProfile(profileResult.profile ?? emptyProfile);
      setInvoices(invoiceResult.invoices);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to load billing information.");
    } finally { setLoading(false); }
  }

  useEffect(() => { if (canManage && organizationId) void load(); }, [canManage, organizationId]);
  useEffect(() => {
    if (billingInterval === "YEARLY" && selectedPlan?.yearlyPrice === null) setBillingInterval("MONTHLY");
  }, [billingInterval, selectedPlan?.id, selectedPlan?.yearlyPrice]);

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ profile: BillingProfile }>("/api/billing/profile", {
        method: "PUT", body: JSON.stringify(profile),
      }, organizationId);
      setProfile(result.profile); setSuccess("Billing details saved.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save billing details."); }
    finally { setSaving(false); }
  }

  async function requestInvoice() {
    setIssuing(true); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ invoice: Invoice; existing?: boolean }>("/api/billing/invoices", {
        method: "POST", body: JSON.stringify({ planId: selectedPlan?.id, billingInterval }),
      }, organizationId);
      setSuccess(result.existing ? "An invoice already exists for this billing period." : "Invoice generated successfully.");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not generate invoice."); }
    finally { setIssuing(false); }
  }

  async function startMpesaPayment(invoice: Invoice) {
    const phoneNumber = (phoneNumbers[invoice.id] ?? "").trim();
    if (!phoneNumber) { setError("Enter the Kenyan M-Pesa phone number to receive the payment prompt."); return; }
    setPayingInvoiceId(invoice.id); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(`/api/billing/invoices/${invoice.id}/pay/mpesa`, {
        method: "POST", body: JSON.stringify({ phoneNumber }),
      }, organizationId);
      setSuccess(result.message);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the M-Pesa payment.");
    } finally { setPayingInvoiceId(null); }
  }

  function printInvoice(invoice: Invoice) {
    const w = window.open("", "_blank", "width=850,height=900");
    if (!w) { setError("Allow pop-ups to print this invoice."); return; }
    w.opener = null;
    const safe = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\u0027/g, "&#39;");
    const snapshot = invoice.billingSnapshot;
    w.document.write(`<!doctype html><html><head><title>${safe(invoice.invoiceNumber)}</title><style>body{font:14px Arial,sans-serif;color:#172033;padding:44px;max-width:760px;margin:auto}header{display:flex;justify-content:space-between;border-bottom:2px solid #1d4ed8;padding-bottom:24px}h1{font-size:28px;margin:0 0 8px}small{color:#64748b}.grid{display:grid;grid-template-columns:1fr 1fr;gap:32px;margin:32px 0}.line{display:flex;justify-content:space-between;padding:14px 0;border-bottom:1px solid #e2e8f0}.total{font-size:20px;font-weight:bold}.status{display:inline-block;padding:7px 12px;background:#eff6ff;border-radius:20px}.foot{margin-top:54px;color:#64748b;font-size:12px}@media print{button{display:none}}</style></head><body><header><div><h1>NEXORA</h1><small>Workforce management platform</small></div><div style="text-align:right"><h2>INVOICE</h2><strong>${safe(invoice.invoiceNumber)}</strong><p class="status">${safe(invoice.status)}</p></div></header><div class="grid"><div><strong>Bill to</strong><p>${safe(snapshot.legalName || "")}<br>${safe(snapshot.billingEmail || "")}<br>${safe(snapshot.billingPhone || "")}<br>${safe(snapshot.address || "")}<br>${safe(snapshot.taxPin || "")}</p></div><div><p>Issued: ${new Date(invoice.issueDate).toLocaleDateString()}</p><p>Due: ${new Date(invoice.dueDate).toLocaleDateString()}</p><p>Period: ${safe(invoice.description)}</p></div></div><div class="line"><span>${safe(invoice.description)}</span><strong>${money(invoice.currency, invoice.subtotal)}</strong></div><div class="line"><span>Tax</span><span>${money(invoice.currency, invoice.taxAmount)}</span></div><div class="line total"><span>Total due</span><span>${money(invoice.currency, invoice.total)}</span></div><p class="foot">This invoice was generated by Nexora. Payment is only recognized after verified confirmation.</p><button onclick="window.print()">Print / Save as PDF</button></body></html>`);
    w.document.close();
  }

  if (!canManage) return <section className="billing-panel"><h3>Billing access restricted</h3><p>Only workspace owners and administrators can manage company billing.</p></section>;

  return <section className="billing-section">
    <div className="billing-heading"><div><h2>Billing details & invoices</h2><p>Keep your company billing information current and access invoice records.</p></div><button className="btn secondary" onClick={() => void load()} disabled={loading}>Refresh</button></div>
    {error && <div className="billing-alert error"><AlertCircle size={16}/>{error}</div>}
    {success && <div className="billing-alert success"><CheckCircle2 size={16}/>{success}</div>}
    {openInvoice && <div className="billing-alert info"><AlertCircle size={16}/><span><strong>Unresolved invoice: {openInvoice.invoiceNumber}.</strong> {openInvoice.status === "OVERDUE" ? "This invoice is overdue." : "This invoice is still open."} Use the invoice listed below to review its payment status. Nexora will not create another upgrade invoice until this one is resolved.</span></div>}
    {loading ? <div className="billing-panel"><LoaderCircle className="spin" size={20}/> Loading billing records…</div> : <>
      <form className="billing-panel billing-form" onSubmit={saveProfile}>
        <div className="billing-panel-title"><div><h3>Company billing profile</h3><p>These details are saved as a snapshot on each new invoice.</p></div><button className="btn primary" type="submit" disabled={saving}>{saving?<LoaderCircle className="spin" size={16}/>:<Save size={16}/>} Save details</button></div>
        <div className="billing-fields">
          <label>Legal company name<input required maxLength={180} value={profile.legalName} onChange={e=>setProfile(p=>({...p,legalName:e.target.value}))} placeholder="Registered business name"/></label>
          <label>Billing email<input required type="email" maxLength={254} value={profile.billingEmail} onChange={e=>setProfile(p=>({...p,billingEmail:e.target.value}))} placeholder="accounts@company.com"/></label>
          <label>Billing phone<input maxLength={40} value={profile.billingPhone} onChange={e=>setProfile(p=>({...p,billingPhone:e.target.value}))} placeholder="+254…"/></label>
          <label>Billing contact<input maxLength={180} value={profile.billingContactName} onChange={e=>setProfile(p=>({...p,billingContactName:e.target.value}))} placeholder="Finance contact"/></label>
          <label>Address<input maxLength={500} value={profile.address} onChange={e=>setProfile(p=>({...p,address:e.target.value}))} placeholder="Company billing address"/></label>
          <label>KRA PIN / Tax ID<input maxLength={40} value={profile.taxPin} onChange={e=>setProfile(p=>({...p,taxPin:e.target.value}))} placeholder="Optional"/></label>
        </div>
      </form>
      <div className="billing-panel">
        <div className="billing-panel-title"><div><h3>Invoices & plan upgrades</h3><p>Your selected plan activates only after verified payment confirmation.</p></div><button className="btn primary" onClick={()=>void requestInvoice()} disabled={issuing||!profile.legalName||!profile.billingEmail||!canGenerateInvoice||!!openInvoice}>{issuing?<LoaderCircle className="spin" size={16}/>:<FileText size={16}/>} {openInvoice?"Resolve existing invoice first":selectedPlan?.id===currentPlanId?"Generate renewal invoice":"Request upgrade invoice"}</button></div>
        <div className="billing-upgrade-controls">
          <label>Plan<select value={selectedPlan?.id ?? ""} onChange={e=>onSelectPlan(e.target.value)}>{availablePlans.map(plan=><option key={plan.id} value={plan.id}>{plan.name} · {plan.monthlyPrice===null?"Custom":money(plan.currency,plan.monthlyPrice)+"/month"}</option>)}</select></label>
          <label>Billing interval<select value={billingInterval} onChange={e=>setBillingInterval(e.target.value as "MONTHLY"|"YEARLY")}><option value="MONTHLY">Monthly</option><option value="YEARLY" disabled={!selectedPlan?.yearlyPrice}>Yearly</option></select></label>
          <p>{selectedPlan?.id===currentPlanId?"Renew your current subscription.":"Upgrade to "+(selectedPlan?.name ?? "the selected plan")+"; access changes after payment is verified."}</p>
        </div>
        {invoices.length ? <div className="billing-table-wrap"><table className="billing-table"><thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th>Amount</th><th>Status</th><th>Payment</th><th></th></tr></thead><tbody>{invoices.map(invoice=><tr key={invoice.id}><td><strong>{invoice.invoiceNumber}</strong><small>{invoice.description}</small>{invoice.payments.map(payment=><small key={payment.id}>{payment.provider} · {payment.status} · {payment.providerReference || "No reference"} · {new Date(payment.createdAt).toLocaleDateString()}</small>)}</td><td>{new Date(invoice.issueDate).toLocaleDateString()}</td><td>{new Date(invoice.dueDate).toLocaleDateString()}</td><td><strong>{money(invoice.currency,invoice.total)}</strong></td><td><span className={`billing-status ${invoice.status.toLowerCase()}`}>{invoice.status}</span></td><td>{invoice.status !== "PAID" && invoice.status !== "VOID" && invoice.currency === "KES" ? <div className="billing-pay-action"><input type="tel" inputMode="tel" autoComplete="tel" aria-label={`M-Pesa phone number for ${invoice.invoiceNumber}`} value={phoneNumbers[invoice.id] ?? ""} onChange={event=>setPhoneNumbers(current=>({...current,[invoice.id]:event.target.value}))} placeholder="07XXXXXXXX"/><button type="button" className="billing-pay-button" onClick={()=>void startMpesaPayment(invoice)} disabled={payingInvoiceId===invoice.id}>{payingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:null}Pay via M-Pesa</button></div> : <span className="billing-pay-settled">{invoice.status === "PAID" ? "Settled" : "Unavailable"}</span>}</td><td><button className="billing-print" onClick={()=>printInvoice(invoice)}><Download size={15}/> Print</button></td></tr>)}</tbody></table></div> : <div className="billing-empty">No invoices yet. Save your billing details, then generate an invoice for your paid plan.</div>}
        <p className="billing-note">Pay securely through IntaSend M-Pesa STK Push. The payment environment is determined by Nexora’s server-side IntaSend key (sandbox or live). Your plan changes only after the provider confirms and Nexora verifies the payment. Invoice tax is currently set to zero and is not a tax calculation.</p>
      </div>
    </>}
  </section>;
}

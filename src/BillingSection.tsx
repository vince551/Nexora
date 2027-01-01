import { useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Download, FileText, LoaderCircle, RefreshCw } from "lucide-react";
import { apiRequest } from "./lib/api";
import "./billing.css";
import nexoraLogo from "../logo.jpg";
import { CompanyIdentity } from "./Identity";

type BillingProfile = {
  legalName: string; billingEmail: string; billingPhone: string;
  address: string; taxPin: string; billingContactName: string;
};
type Invoice = {
  id: string; invoiceNumber: string; status: string; currency: string;
  subtotal: string; taxAmount: string; total: string; description: string;
  issueDate: string; dueDate: string; paidAt: string | null;
  billingSnapshot: BillingProfile;
  payments: Array<{ id: string; provider: string; status: string; amount: string; providerReference: string | null; metadata?: Record<string, unknown> | null; createdAt: string }>;
};
const emptyProfile: BillingProfile = {
  legalName: "", billingEmail: "", billingPhone: "", address: "", taxPin: "", billingContactName: "",
};
const money = (currency: string, value: string) => `${currency} ${Number(value).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type PlanOption = { id: string; code: string; name: string; monthlyPrice: string | null; yearlyPrice: string | null; currency: string; maxEmployees: number | null; maxStorageMb: number | null; sortOrder: number };
type SubscriptionInfo = { status: string; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; pendingPlan: { id: string; code: string; name: string; maxEmployees: number | null; monthlyPrice: string | null; yearlyPrice: string | null } | null; plan: { id: string; name: string; maxEmployees: number | null }; usage: { employees: number; employeeLimit: number | null } };

export default function BillingSection({ canManage, organizationId, companyName, companyLogoData, plans, currentPlanId, selectedPlanId, onSelectPlan, defaultBillingInterval }: {
  canManage: boolean;
  organizationId: string;
  companyName?: string;
  companyLogoData?: string | null;
  plans: PlanOption[];
  currentPlanId: string;
  selectedPlanId: string;
  onSelectPlan: (planId: string) => void;
  defaultBillingInterval: "MONTHLY" | "YEARLY";
}) {
  const [profile, setProfile] = useState<BillingProfile>(emptyProfile);
  const [subscription, setSubscription] = useState<SubscriptionInfo | null>(null);
  const [downgradePlanId, setDowngradePlanId] = useState("");
  const [subscriptionActionBusy, setSubscriptionActionBusy] = useState(false);
  const [billingInterval, setBillingInterval] = useState<"MONTHLY" | "YEARLY">(defaultBillingInterval);
  const currentPlan = plans.find(plan => plan.id === currentPlanId);
  const availablePlans = plans.filter(plan => !currentPlan || plan.sortOrder >= currentPlan.sortOrder);
  const selectedPlan = plans.find(plan => plan.id === selectedPlanId) ?? currentPlan;
  const selectedAmount = billingInterval === "YEARLY" ? selectedPlan?.yearlyPrice : selectedPlan?.monthlyPrice;
  const canGenerateInvoice = !!selectedPlan && Number(selectedAmount) > 0;
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [issuing, setIssuing] = useState(false);
  const [manualPaymentNumber, setManualPaymentNumber] = useState<string | null>(null);
  const [manualReferences, setManualReferences] = useState<Record<string, string>>({});
  const [payMethodInvoiceId, setPayMethodInvoiceId] = useState<string | null>(null);
  const [payingInvoiceId, setPayingInvoiceId] = useState<string | null>(null);
  const [reconcilingInvoiceId, setReconcilingInvoiceId] = useState<string | null>(null);
  const [closingInvoiceId, setClosingInvoiceId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [receiptInvoice, setReceiptInvoice] = useState<Invoice | null>(null);
  const [showBillingSetupPrompt, setShowBillingSetupPrompt] = useState(false);
  const previousPaidIdsRef = useRef<string[]>([]);
  const loadRequestId = useRef(0);
  const openInvoice = invoices.find(invoice => invoice.status === "OPEN" || invoice.status === "OVERDUE");

  const hasLoadedInvoices = useRef(false);
  async function load(silent = false) {
    const requestId = ++loadRequestId.current;
    if (!silent) setLoading(true);
    setError("");
    try {
      const [profileResult, invoiceResult, subscriptionResult, paymentInstructions] = await Promise.all([
        apiRequest<{ profile: BillingProfile | null }>("/api/billing/profile", {}, organizationId),
        apiRequest<{ invoices: Invoice[] }>("/api/billing/invoices", {}, organizationId),
        apiRequest<{ subscription: Omit<SubscriptionInfo, "usage">; usage: SubscriptionInfo["usage"] }>("/api/subscription", {}, organizationId),
        apiRequest<{ configured: boolean; phoneNumber: string | null }>("/api/billing/manual-payment-instructions", {}, organizationId).catch(() => ({ configured: false, phoneNumber: null })),
      ]);
      if (requestId !== loadRequestId.current) return;
      setProfile(profileResult.profile ?? emptyProfile);
      if (!profileResult.profile?.legalName || !profileResult.profile?.billingEmail) setShowBillingSetupPrompt(true);
      setInvoices(invoiceResult.invoices);
      const paidInvoices = invoiceResult.invoices.filter(invoice => invoice.status === "PAID");
      const newlyPaid = paidInvoices.find(invoice => !previousPaidIdsRef.current.includes(invoice.id));
      if (hasLoadedInvoices.current && newlyPaid) setReceiptInvoice(newlyPaid);
      previousPaidIdsRef.current = paidInvoices.map(invoice => invoice.id);
      hasLoadedInvoices.current = true;
      setManualPaymentNumber(paymentInstructions.configured ? paymentInstructions.phoneNumber : null);
      setSubscription({ ...subscriptionResult.subscription, usage: subscriptionResult.usage });
      setDowngradePlanId(current => current || plans.find(plan => plan.sortOrder < (plans.find(item => item.id === currentPlanId)?.sortOrder ?? 0))?.id || "");
    } catch (cause) {
      if (requestId === loadRequestId.current) {
        setError(cause instanceof Error ? cause.message : "Unable to load billing information.");
      }
    } finally {
      if (!silent && requestId === loadRequestId.current) setLoading(false);
    }
  }

  useEffect(() => {
    loadRequestId.current += 1;
    setInvoices([]);
    setProfile(emptyProfile);
    previousPaidIdsRef.current = [];
    setReceiptInvoice(null);
    setShowBillingSetupPrompt(false);
    hasLoadedInvoices.current = false;
    setError("");
    setSuccess("");
    if (canManage && organizationId) void load();
    else setLoading(false);
    return () => { loadRequestId.current += 1; };
  }, [canManage, organizationId]);
  useEffect(() => {
    if (billingInterval === "YEARLY" && selectedPlan?.yearlyPrice === null) setBillingInterval("MONTHLY");
  }, [billingInterval, selectedPlan?.id, selectedPlan?.yearlyPrice]);

  useEffect(() => {
    if (!canManage || !organizationId) return;
    const timer = window.setInterval(() => { void load(true); }, 20000);
    return () => window.clearInterval(timer);
  }, [canManage, organizationId]);

  async function changeSubscriptionAction(action: "cancel" | "resume" | "downgrade") {
    setSubscriptionActionBusy(true); setError(""); setSuccess("");
    try {
      if (action === "downgrade" && !downgradePlanId) throw new Error("Choose a lower-tier plan first.");
      const endpoint = action === "cancel" ? "/api/subscription/cancel" : action === "resume" ? "/api/subscription/resume" : "/api/subscription/downgrade";
      const result = await apiRequest<{ plan?: { name: string } }>(endpoint, {
        method: "POST", body: action === "downgrade" ? JSON.stringify({ planId: downgradePlanId }) : JSON.stringify({}),
      }, organizationId);
      setSuccess(action === "cancel" ? "Cancellation scheduled. Your workspace remains active until the paid period ends." : action === "resume" ? "Cancellation reversed. Your subscription remains active." : `Downgrade to ${result.plan?.name ?? "the selected plan"} scheduled for the end of the paid period. Generate the renewal invoice when it is due.`);
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update the subscription."); }
    finally { setSubscriptionActionBusy(false); }
  }

  async function requestInvoice() {
    setIssuing(true); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ invoice: Invoice; existing?: boolean }>("/api/billing/invoices", {
        method: "POST", body: JSON.stringify({ planId: subscription?.pendingPlan?.id ?? selectedPlan?.id, billingInterval }),
      }, organizationId);
      setSuccess(result.existing ? "An invoice already exists for this billing period." : "Invoice generated successfully.");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not generate invoice."); }
    finally { setIssuing(false); }
  }

  async function submitManualPayment(invoice: Invoice) {
    const fullMessage = (manualReferences[invoice.id] ?? "").trim();
    if (fullMessage.length < 30) { setError("Paste the entire M-Pesa confirmation SMS, not only its transaction code."); return; }
    setPayingInvoiceId(invoice.id); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(`/api/billing/invoices/${invoice.id}/submit-manual-payment`, {
        method: "POST", body: JSON.stringify({ fullMessage }),
      }, organizationId);
      setSuccess(result.message);
      setManualReferences(current => ({ ...current, [invoice.id]: "" }));
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not submit the M-Pesa confirmation message.");
    } finally { setPayingInvoiceId(null); }
  }

  async function startPesapalCheckout(invoice: Invoice) {
    setPayingInvoiceId(invoice.id); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ checkoutUrl: string }>(`/api/billing/invoices/${invoice.id}/pay/pesapal`, {
        method: "POST", body: JSON.stringify({}),
      }, organizationId);
      if (!/^https:\/\//i.test(result.checkoutUrl)) throw new Error("Pesapal returned an invalid checkout address.");
      window.location.assign(result.checkoutUrl);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start Pesapal checkout.");
      setPayingInvoiceId(null);
    }
  }

  async function reconcilePesapalInvoice(invoice: Invoice) {
    setReconcilingInvoiceId(invoice.id); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ state: string; confirmed?: boolean; pending?: boolean; failed?: boolean; reversed?: boolean; mismatch?: boolean }>(`/api/billing/invoices/${invoice.id}/reconcile-pesapal`, { method: "POST" }, organizationId);
      setSuccess(result.confirmed ? "Pesapal verified the payment. Your subscription has been updated." : result.reversed ? "Pesapal confirmed a reversal. The invoice balance is open again." : result.failed ? "Pesapal confirmed that the payment did not complete." : result.mismatch ? "Pesapal returned details that do not match this invoice. Contact Nexora support." : "Pesapal payment status: " + result.state + ". The invoice remains open until payment is confirmed.");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not check the Pesapal payment."); }
    finally { setReconcilingInvoiceId(null); }
  }

  async function reconcileInvoice(invoice: Invoice) {
    setReconcilingInvoiceId(invoice.id); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ state: string; confirmed?: boolean; pending?: boolean; failed?: boolean }>(`/api/billing/invoices/${invoice.id}/reconcile`, { method: "POST" }, organizationId);
      setSuccess(result.confirmed ? "Safaricom verified the payment. Your subscription has been updated." : result.failed ? "Safaricom verified that the payment did not complete. You can now try again." : "Payment status checked: " + result.state + ". The invoice remains open until payment is confirmed.");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not reconcile the payment."); }
    finally { setReconcilingInvoiceId(null); }
  }

  async function closeLegacyInvoice(invoice: Invoice) {
    if (!window.confirm(`Close unpaid invoice ${invoice.invoiceNumber}? This cannot be undone. No payment will be recorded, and you can issue a fresh Daraja invoice afterward.`)) return;
    setClosingInvoiceId(invoice.id); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(`/api/billing/invoices/${invoice.id}/close-legacy`, { method: "POST" }, organizationId);
      setSuccess(result.message); await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not close the old invoice."); }
    finally { setClosingInvoiceId(null); }
  }
  function printInvoice(invoice: Invoice) {
    const w = window.open("", "_blank", "width=760,height=900");
    if (!w) { setError("Allow pop-ups to print this invoice."); return; }
    w.opener = null;
    const safe = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const snapshot = invoice.billingSnapshot;
    const date = (value: string) => new Date(value).toLocaleDateString("en-KE", { day: "2-digit", month: "short", year: "numeric" });
    const profileLines = [snapshot.legalName, snapshot.billingContactName, snapshot.billingEmail, snapshot.billingPhone, snapshot.address, snapshot.taxPin ? `KRA PIN: ${snapshot.taxPin}` : ""].filter(Boolean);
    const paymentRows = invoice.payments.length
      ? invoice.payments.map(payment => `<div class="detail-row"><span>${safe(payment.provider)} · ${safe(payment.status)}</span><strong>${money(invoice.currency, payment.amount)}</strong></div>${(typeof payment.metadata?.mpesa_receipt === "string" ? payment.metadata.mpesa_receipt : payment.providerReference) ? `<div class="reference">M-Pesa receipt / reference: ${safe(typeof payment.metadata?.mpesa_receipt === "string" ? payment.metadata.mpesa_receipt : payment.providerReference ?? "")}</div>` : ""}`).join("")
      : '<p class="muted">No payment has been recorded for this invoice.</p>';
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe(invoice.invoiceNumber)} · Nexora</title><style>
      *{box-sizing:border-box}body{margin:0;padding:34px 16px;background:#f1f5f9;color:#172033;font:14px/1.5 Inter,Arial,sans-serif}
      .receipt{width:100%;max-width:570px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:18px;overflow:hidden;box-shadow:0 18px 50px rgba(15,23,42,.10)}
      .brand{padding:30px 34px 24px;text-align:center;background:linear-gradient(145deg,#f8fbff,#eef4ff);border-bottom:1px solid #e5eaf2}
      .logo{width:76px;height:76px;object-fit:contain;border-radius:16px;background:#fff;padding:6px;border:1px solid #e4eaf3;margin:0 auto 12px;display:block}
      .brand-name{font-size:23px;font-weight:850;letter-spacing:2.4px;color:#12264a;margin:0}.brand-tag{font-size:11px;color:#64748b;letter-spacing:.7px;margin:3px 0 0}
      .receipt-body{padding:26px 34px 30px}.receipt-title{text-align:center;margin-bottom:24px}.receipt-title h1{font-size:19px;letter-spacing:2px;margin:0 0 7px;color:#142747}.status{display:inline-flex;align-items:center;padding:5px 12px;border-radius:30px;background:#eef2ff;color:#334155;font-size:10px;font-weight:800;letter-spacing:1px}
      .invoice-number{text-align:center;font-size:13px;font-weight:700;color:#334155;margin-top:8px;letter-spacing:.4px}
      .rule{border:0;border-top:1px dashed #cbd5e1;margin:20px 0}.section-label{font-size:10px;letter-spacing:1.2px;text-transform:uppercase;color:#64748b;font-weight:800;margin:0 0 9px}
      .bill-to{font-size:13px;color:#334155;line-height:1.7}.bill-to strong{color:#172033}.meta{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:20px}.meta-card{padding:11px 13px;background:#f8fafc;border:1px solid #edf1f6;border-radius:10px}.meta-card span{display:block;font-size:10px;text-transform:uppercase;letter-spacing:.8px;color:#64748b;font-weight:700}.meta-card strong{display:block;margin-top:4px;font-size:12px;color:#1e293b}
      .item-head{display:flex;justify-content:space-between;gap:16px;font-size:10px;text-transform:uppercase;letter-spacing:1px;color:#64748b;font-weight:800;padding-bottom:9px}.item{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding:14px 0;border-top:1px solid #e8edf3;border-bottom:1px solid #e8edf3}.item-name{font-weight:700;color:#1e293b}.item small{display:block;color:#64748b;font-size:11px;margin-top:3px}.item strong,.detail-row strong{font-variant-numeric:tabular-nums;white-space:nowrap}
      .totals{padding-top:8px}.detail-row{display:flex;justify-content:space-between;gap:12px;padding:7px 0;color:#64748b;font-size:12px}.grand-total{display:flex;justify-content:space-between;align-items:center;margin-top:9px;padding:15px 16px;background:#142747;color:#fff;border-radius:11px;font-weight:700}.grand-total span:first-child{font-size:11px;letter-spacing:1px;text-transform:uppercase}.grand-total strong{font-size:19px;font-variant-numeric:tabular-nums}
      .payment{margin-top:23px}.reference{font-size:10px;color:#94a3b8;margin:-3px 0 7px}.muted{font-size:11px;color:#94a3b8;margin:6px 0}
      .footer{text-align:center;padding:19px 10px 0;color:#64748b;font-size:10px;line-height:1.7}.footer strong{display:block;color:#334155;font-size:11px;margin-bottom:3px}.actions{max-width:570px;margin:16px auto 0;display:flex;justify-content:center;gap:10px}.actions button{border:0;border-radius:9px;background:#142747;color:#fff;padding:12px 20px;font-weight:750;cursor:pointer}.actions .close{background:#e2e8f0;color:#334155}
      @media(max-width:520px){body{padding:10px 6px}.brand{padding:24px 18px 20px}.receipt-body{padding:22px 20px 24px}.meta{gap:8px}.meta-card{padding:10px}.grand-total strong{font-size:17px}}
      @media print{body{background:#fff;padding:0}.receipt{max-width:none;border:0;border-radius:0;box-shadow:none}.brand{background:#f8fafc!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}.grand-total{background:#142747!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}.actions{display:none}@page{size:auto;margin:12mm}}
    </style></head><body><main class="receipt">
      <header class="brand"><img class="logo" src="${nexoraLogo}" alt="Nexora logo" onerror="this.style.display='none'"><p class="brand-name">NEXORA</p><p class="brand-tag">WORKFORCE MANAGEMENT PLATFORM</p></header>
      <div class="receipt-body">
        <div class="receipt-title"><h1>${invoice.status === "PAID" ? "PAYMENT RECEIPT" : "INVOICE"}</h1><span class="status">${safe(invoice.status.replace(/_/g, " "))}</span><div class="invoice-number">${safe(invoice.invoiceNumber)}</div></div>
        <hr class="rule">
        <section><p class="section-label">Billed to</p><div class="bill-to">${profileLines.map((line, index) => index === 0 ? `<strong>${safe(line)}</strong>` : safe(line)).join("<br>") || "Billing profile not provided"}</div></section>
        <div class="meta"><div class="meta-card"><span>Issue date</span><strong>${date(invoice.issueDate)}</strong></div><div class="meta-card"><span>Due date</span><strong>${date(invoice.dueDate)}</strong></div></div>
        <hr class="rule">
        <section><p class="section-label">Order summary</p><div class="item-head"><span>Description</span><span>Amount</span></div><div class="item"><div class="item-name">${safe(invoice.description)}<small>Subscription billing · ${safe(invoice.currency)}</small></div><strong>${money(invoice.currency, invoice.subtotal)}</strong></div>
          <div class="totals"><div class="detail-row"><span>Subtotal</span><strong>${money(invoice.currency, invoice.subtotal)}</strong></div><div class="detail-row"><span>Tax</span><strong>${money(invoice.currency, invoice.taxAmount)}</strong></div><div class="grand-total"><span>${invoice.status === "PAID" ? "Amount paid" : "Total due"}</span><strong>${money(invoice.currency, invoice.total)}</strong></div></div>
        </section>
        <section class="payment"><hr class="rule"><p class="section-label">Payment activity</p>${paymentRows}</section>
        <footer class="footer"><strong>Thank you for choosing Nexora.</strong>This document is an invoice record. Payment is recognized only after verified provider confirmation.<br>Generated securely by Nexora.</footer>
      </div>
    </main><div class="actions"><button onclick="window.print()">Print / Save as PDF</button><button class="close" onclick="window.close()">Close</button></div></body></html>`);
    w.document.close();
    w.focus();
  }

  function printAllReceipts() {
    const paid = invoices.filter(invoice => invoice.status === "PAID");
    if (!paid.length) return;
    const w = window.open("", "_blank", "width=800,height=900");
    if (!w) { setError("Allow pop-ups to download your receipts."); return; }
    w.opener = null;
    const safe = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const moneyText = (invoice: Invoice) => money(invoice.currency, invoice.total);
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nexora payment receipts</title><style>body{font:14px/1.5 Arial,sans-serif;color:#172033;margin:28px}h1{color:#142747}.receipt{border:1px solid #dbe2ea;border-radius:12px;padding:20px;margin:0 0 18px;break-inside:avoid}.muted{color:#64748b;font-size:12px}.amount{font-size:22px;font-weight:800;color:#142747}.ref{font-size:12px;margin-top:8px}@media print{.actions{display:none}.receipt{break-inside:avoid}}</style></head><body><h1>NEXORA — Payment receipts</h1><p class="muted">Consolidated receipt record · ${paid.length} verified payments</p>${paid.map(invoice => {
      const refs = invoice.payments.filter(payment => payment.status === "SUCCEEDED").map(payment => {
        const mpesa = typeof payment.metadata?.mpesa_receipt === "string" ? payment.metadata.mpesa_receipt : payment.providerReference;
        return `<div class="ref">${safe(payment.provider)} · ${safe(payment.status)} · ${safe(mpesa || "Provider verified")}</div>`;
      }).join("");
      return `<section class="receipt"><h2>Payment receipt</h2><strong>${safe(invoice.invoiceNumber)}</strong><p>${safe(invoice.description)}</p><div class="amount">${safe(moneyText(invoice))}</div><p>Paid: ${invoice.paidAt ? safe(new Date(invoice.paidAt).toLocaleString("en-KE")) : "Verified"}</p><p>Billed to: ${safe(invoice.billingSnapshot.legalName)} · ${safe(invoice.billingSnapshot.billingEmail)}</p>${refs}</section>`;
    }).join("")}<div class="actions"><button onclick="window.print()">Print / Save all as PDF</button></div></body></html>`);
    w.document.close(); w.focus();
  }

  if (!canManage) return <section className="billing-panel"><h3>Billing access restricted</h3><p>Only workspace owners and administrators can manage company billing.</p></section>;

  return <section className="billing-section">
    <div className="billing-heading"><div className="billing-heading-identity">{companyName && <CompanyIdentity name={companyName} logoData={companyLogoData} subtitle="Company billing workspace" />}<div><h2>Billing details & invoices</h2><p>Keep your company billing information current and access invoice records.</p></div></div></div>
    {error && <div className="billing-alert error"><AlertCircle size={16}/>{error}</div>}
    {success && <div className="billing-alert success"><CheckCircle2 size={16}/>{success}</div>}
    {openInvoice && <div className="billing-alert info"><AlertCircle size={16}/><span><strong>Unresolved invoice: {openInvoice.invoiceNumber}.</strong> {openInvoice.status === "OVERDUE" ? "This invoice is overdue." : "This invoice is still open."} Complete the pending payment, or close an eligible unpaid legacy invoice below.</span></div>}
    {loading ? <div className="billing-panel"><LoaderCircle className="spin" size={20}/> Loading billing records…</div> : <>

      <div className="billing-panel">
        <div className="billing-panel-title"><div><h3>Subscription lifecycle</h3><p>Changes are scheduled for the end of your paid period. Existing access is retained until then.</p></div></div>
        {subscription && <div className="billing-upgrade-controls">
          <p><strong>Current plan:</strong> {subscription.plan.name} · {subscription.status.replaceAll("_"," ")}{subscription.currentPeriodEnd ? ` · Paid through ${new Date(subscription.currentPeriodEnd).toLocaleDateString()} · ${(subscription.status === "PAST_DUE" || subscription.status === "CANCELED") ? Math.max(0,7-Math.floor((Date.now()-new Date(subscription.currentPeriodEnd).getTime())/86400000)) + " grace day(s) left" : Math.max(0,Math.ceil((new Date(subscription.currentPeriodEnd).getTime()-Date.now())/86400000)) + " day(s) remaining"}` : " · No scheduled expiry"}</p>
          {subscription.cancelAtPeriodEnd ? <div className="billing-alert info"><span>Cancellation is scheduled. Your workspace remains active until {subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd).toLocaleDateString() : "the end of the paid period"}.</span><button type="button" className="btn primary" onClick={()=>void changeSubscriptionAction("resume")} disabled={subscriptionActionBusy}>{subscriptionActionBusy ? "Saving…" : "Keep subscription"}</button></div> : <button type="button" className="btn" onClick={()=>void changeSubscriptionAction("cancel")} disabled={subscriptionActionBusy || subscription.status!=="ACTIVE" || !subscription.currentPeriodEnd}>Schedule cancellation</button>}
          {subscription.pendingPlan && <div className="billing-alert info"><span>Downgrade to <strong>{subscription.pendingPlan.name}</strong> is scheduled for {subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd).toLocaleDateString() : "the next billing period"}. {Number(subscription.pendingPlan.monthlyPrice ?? 0) === 0 && Number(subscription.pendingPlan.yearlyPrice ?? 0) === 0 ? "The free plan will activate automatically at the period boundary." : "The new plan activates after its renewal invoice is paid."}</span></div>}
          {!subscription.cancelAtPeriodEnd && !subscription.pendingPlan && <div className="billing-upgrade-controls">
            <label>Schedule a downgrade<select value={downgradePlanId} onChange={event=>setDowngradePlanId(event.target.value)}><option value="">Choose a lower-tier plan</option>{plans.filter(plan=>plan.sortOrder < (plans.find(item=>item.id===currentPlanId)?.sortOrder ?? 0)).map(plan=><option key={plan.id} value={plan.id}>{plan.name} · {plan.maxEmployees===null?"Unlimited":plan.maxEmployees+" employees"}</option>)}</select></label>
            <button type="button" className="btn" onClick={()=>void changeSubscriptionAction("downgrade")} disabled={subscriptionActionBusy || !downgradePlanId || subscription.status!=="ACTIVE" || !subscription.currentPeriodEnd}>Schedule downgrade</button>
            <p>Current active employees: {subscription.usage.employees}. The selected plan's employee limit is checked before scheduling.</p>
          </div>}
        </div>}
      </div>
      <div className="billing-panel" id="billing-payment-panel">
        <div className="billing-panel-title"><div><h3>Invoices & plan upgrades</h3><p>Your selected plan activates only after verified payment confirmation.</p></div>{invoices.some(invoice=>invoice.status==="PAID") && <button type="button" className="billing-print" onClick={printAllReceipts}>Download all receipts (PDF)</button>}<button className="btn primary" onClick={()=>void requestInvoice()} disabled={issuing||!profile.legalName||!profile.billingEmail||!canGenerateInvoice||!!openInvoice||!!(subscription?.pendingPlan&&subscription.currentPeriodEnd&&new Date(subscription.currentPeriodEnd)>new Date())}>{issuing?<LoaderCircle className="spin" size={16}/>:<FileText size={16}/>} {openInvoice?"Resolve existing invoice first":selectedPlan?.id===currentPlanId?"Generate renewal invoice":"Request upgrade invoice"}</button></div>
        <div className="billing-upgrade-controls">
          <label>Plan<select value={selectedPlan?.id ?? ""} onChange={e=>onSelectPlan(e.target.value)}>{availablePlans.map(plan=><option key={plan.id} value={plan.id}>{plan.name} · {plan.monthlyPrice===null?"Custom":money(plan.currency,plan.monthlyPrice)+"/month"}</option>)}</select></label>
          <label>Billing interval<select value={billingInterval} onChange={e=>setBillingInterval(e.target.value as "MONTHLY"|"YEARLY")}><option value="MONTHLY">Monthly</option><option value="YEARLY" disabled={!selectedPlan?.yearlyPrice}>Yearly</option></select></label>
          <p>{selectedPlan?.id===currentPlanId?"Renew your current subscription.":"Upgrade to "+(selectedPlan?.name ?? "the selected plan")+"; access changes after payment is verified."} {selectedAmount ? <strong>{money(selectedPlan?.currency ?? "KES", selectedAmount)} / {billingInterval.toLowerCase()}</strong> : <strong>Custom pricing</strong>}</p>
        </div>
        {invoices.length ? <div className="billing-table-wrap"><table className="billing-table"><thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th>Amount</th><th>Status</th><th>Payment</th><th></th></tr></thead><tbody>{invoices.map(invoice=><tr key={invoice.id}><td><strong>{invoice.invoiceNumber}</strong><small>{invoice.description}</small>{invoice.payments.map(payment=><small key={payment.id}>{payment.provider} · {payment.status} · {typeof payment.metadata?.mpesa_receipt === "string" ? `M-Pesa receipt: ${payment.metadata.mpesa_receipt}` : payment.providerReference || (typeof payment.metadata?.api_ref === "string" ? payment.metadata.api_ref : "No reference")} · {new Date(payment.createdAt).toLocaleDateString()}</small>)}</td><td>{new Date(invoice.issueDate).toLocaleDateString()}</td><td>{new Date(invoice.dueDate).toLocaleDateString()}</td><td><strong>{money(invoice.currency,invoice.total)}</strong></td><td><span className={`billing-status ${invoice.status.toLowerCase()}`}>{invoice.status}</span></td><td>{invoice.status === "PAID" ? <span className="billing-pay-settled">Paid · verified</span> : invoice.status === "VOID" || invoice.currency !== "KES" ? <span className="billing-pay-settled">Unavailable</span> : (() => {
              const manualPending = invoice.payments.some(payment => payment.provider === "MANUAL" && payment.status === "PENDING" && payment.metadata?.provider === "MANUAL_MPESA");
              const darajaPending = invoice.payments.some(payment => payment.provider === "MPESA" && payment.status === "PENDING" && payment.metadata?.provider === "DARAJA");
              const pesapalPending = invoice.payments.some(payment => payment.provider === "PESAPAL" && payment.status === "PENDING" && payment.metadata?.provider === "PESAPAL");
              const anyPending = invoice.payments.some(payment => payment.status === "PENDING");
              const canCloseLegacy = !invoice.payments.some(payment => payment.status === "SUCCEEDED") && invoice.payments.some(payment => payment.provider !== "MANUAL") && invoice.payments.every(payment => payment.provider === "MANUAL" || payment.status === "FAILED");
              const methodOpen = payMethodInvoiceId === invoice.id;
              return <div className="billing-pay-action">
                {manualPending ? <span className="billing-pay-settled">M-Pesa reference submitted · Awaiting verification</span> : <button type="button" className="billing-pay-button" onClick={() => setPayMethodInvoiceId(methodOpen ? null : invoice.id)} disabled={anyPending}>{methodOpen ? "Close payment options" : "Pay Now"}</button>}
                {methodOpen && !manualPending && <div className="billing-pay-options">
                  <p><strong>Choose how to pay</strong><br/><small>{invoice.invoiceNumber} · {money(invoice.currency, invoice.total)}</small></p>
                  {manualPaymentNumber ? <div className="billing-pay-method">
                    <strong>M-Pesa · Send Money</strong>
                    <span>Send the exact amount to <strong>{manualPaymentNumber}</strong>. Then paste the complete M-Pesa confirmation SMS below, including the transaction code, amount, recipient and date.</span>
                    <textarea rows={5} maxLength={2000} aria-label={`Full M-Pesa confirmation SMS for ${invoice.invoiceNumber}`} value={manualReferences[invoice.id] ?? ""} onChange={event=>setManualReferences(current=>({...current,[invoice.id]:event.target.value}))} placeholder="Paste the entire M-Pesa confirmation message here…" />
                    <button type="button" className="billing-pay-button" onClick={()=>void submitManualPayment(invoice)} disabled={payingInvoiceId===invoice.id || (manualReferences[invoice.id] ?? "").trim().length<30}>{payingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:null}Submit full confirmation</button>
                    <small>Do not submit only the transaction code. The full SMS is shown to Nexora's platform administrator for independent verification. A pasted message does not itself prove payment.</small>
                  </div> : <span>M-Pesa transfer instructions are not configured. Contact Nexora support.</span>}
                  <div className="billing-pay-method">
                    <strong>Pesapal · Hosted checkout</strong>
                    <span>Continue to Pesapal's secure payment page. Availability depends on the account's active gateway credentials.</span>
                    <button type="button" className="billing-pay-button" onClick={()=>void startPesapalCheckout(invoice)} disabled={payingInvoiceId===invoice.id}>{payingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:null}Continue to Pesapal</button>
                    {pesapalPending && <button type="button" className="billing-reconcile-button" onClick={()=>void reconcilePesapalInvoice(invoice)} disabled={reconcilingInvoiceId===invoice.id}>{reconcilingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:<RefreshCw size={14}/>}Check Pesapal payment</button>}
                  </div>
                </div>}
                {darajaPending && <button type="button" className="billing-reconcile-button" onClick={()=>void reconcileInvoice(invoice)} disabled={reconcilingInvoiceId===invoice.id}>{reconcilingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:<RefreshCw size={14}/>}Check existing STK payment</button>}
                {pesapalPending && !methodOpen && <button type="button" className="billing-reconcile-button" onClick={()=>void reconcilePesapalInvoice(invoice)} disabled={reconcilingInvoiceId===invoice.id}>{reconcilingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:<RefreshCw size={14}/>}Check Pesapal payment</button>}
                {canCloseLegacy && <button type="button" className="billing-reconcile-button" onClick={()=>void closeLegacyInvoice(invoice)} disabled={closingInvoiceId===invoice.id}>{closingInvoiceId===invoice.id?<LoaderCircle className="spin" size={14}/>:null}Close old invoice</button>}
              </div>;
            })()}</td><td><button className="billing-print" onClick={()=>printInvoice(invoice)}><Download size={15}/> {invoice.status === "PAID" ? "Receipt" : "Invoice"}</button></td></tr>)}</tbody></table></div> : <div className="billing-empty">No invoices yet. Save your billing details, then generate an invoice for your paid plan.</div>}
        <p className="billing-note">Select Pay Now on an unpaid KES invoice to choose an available payment method. Manual M-Pesa transfers require independent administrator verification; Pesapal and Daraja payments are activated only after provider status verification. Invoice tax is currently set to zero and is not a tax calculation.</p>
      </div>
    </>}
    {showBillingSetupPrompt && <div className="billing-modal-backdrop"><section className="billing-modal" role="dialog" aria-modal="true" aria-labelledby="billing-setup-title"><h3 id="billing-setup-title">Complete your billing details</h3><p>Before generating an invoice, add your organization's billing name and contact details in Settings. You can edit them there at any time.</p><button type="button" className="btn primary" onClick={()=>{setShowBillingSetupPrompt(false);window.dispatchEvent(new Event("nexora:open-billing-settings"));}}>Open Billing & payment settings</button><button type="button" className="btn secondary" onClick={()=>setShowBillingSetupPrompt(false)}>Remind me later</button></section></div>}
    {receiptInvoice && <div className="billing-modal-backdrop"><section className="billing-modal" role="dialog" aria-modal="true" aria-labelledby="billing-receipt-title"><span className="billing-receipt-mark"><CheckCircle2 size={26}/></span><h3 id="billing-receipt-title">Payment verified</h3><p>Your payment for invoice <strong>{receiptInvoice.invoiceNumber}</strong> has been verified and recorded.</p><p><strong>{money(receiptInvoice.currency,receiptInvoice.total)}</strong> · {receiptInvoice.paidAt ? new Date(receiptInvoice.paidAt).toLocaleString("en-KE") : "Verified"}</p><button type="button" className="btn primary" onClick={()=>{printInvoice(receiptInvoice);setReceiptInvoice(null);}}>View / download receipt</button><button type="button" className="btn secondary" onClick={()=>setReceiptInvoice(null)}>Close</button></section></div>}
  </section>;
}

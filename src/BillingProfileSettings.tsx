import { useEffect, useState } from "react";
import { CheckCircle2, LoaderCircle, Save } from "lucide-react";
import { apiRequest } from "./lib/api";

type BillingProfile = { legalName: string; billingEmail: string; billingPhone: string; address: string; taxPin: string; billingContactName: string };
const emptyProfile: BillingProfile = { legalName: "", billingEmail: "", billingPhone: "", address: "", taxPin: "", billingContactName: "" };

export default function BillingProfileSettings({ organizationId }: { organizationId: string }) {
  const [profile, setProfile] = useState<BillingProfile>(emptyProfile);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setLoading(true);
    apiRequest<{ profile: BillingProfile | null }>("/api/billing/profile", {}, organizationId)
      .then(result => { if (active) setProfile(result.profile ?? emptyProfile); })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : "Could not load billing details."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [organizationId]);
  async function save() {
    setSaving(true); setError(""); setMessage("");
    try {
      const result = await apiRequest<{ profile: BillingProfile }>("/api/billing/profile", { method: "PUT", body: JSON.stringify(profile) }, organizationId);
      setProfile(result.profile); setMessage("Billing details saved successfully.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not save billing details."); }
    finally { setSaving(false); }
  }
  return <section className="billing-panel billing-settings-card">
    <div className="billing-panel-title"><div><h3>Billing & payment details</h3><p>These details appear on invoices and receipts. You can edit them whenever needed.</p></div></div>
    {loading ? <p>Loading billing details…</p> : <>
      {error && <div className="billing-alert error">{error}</div>}
      {message && <div className="billing-alert success"><CheckCircle2 size={16}/>{message}</div>}
      <div className="billing-fields">
        <label>Legal company name<input required maxLength={180} value={profile.legalName} onChange={e=>setProfile(p=>({...p,legalName:e.target.value}))} placeholder="Registered business name"/></label>
        <label>Billing email<input required type="email" maxLength={254} value={profile.billingEmail} onChange={e=>setProfile(p=>({...p,billingEmail:e.target.value}))} placeholder="accounts@company.com"/></label>
        <label>Billing phone<input maxLength={40} value={profile.billingPhone} onChange={e=>setProfile(p=>({...p,billingPhone:e.target.value}))} placeholder="+254…"/></label>
        <label>Billing contact<input maxLength={180} value={profile.billingContactName} onChange={e=>setProfile(p=>({...p,billingContactName:e.target.value}))} placeholder="Finance contact"/></label>
        <label>Address<input maxLength={500} value={profile.address} onChange={e=>setProfile(p=>({...p,address:e.target.value}))} placeholder="Company billing address"/></label>
        <label>KRA PIN / Tax ID<input maxLength={40} value={profile.taxPin} onChange={e=>setProfile(p=>({...p,taxPin:e.target.value}))} placeholder="Optional"/></label>
      </div>
      <button type="button" className="btn primary" onClick={()=>void save()} disabled={saving || !profile.legalName.trim() || !profile.billingEmail.trim()}>{saving?<LoaderCircle className="spin" size={16}/>:<Save size={16}/>} Save billing details</button>
    </>}
  </section>;
}

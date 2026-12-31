import { useCallback, useEffect, useState } from "react";
import { CalendarClock, CheckCircle2, Clock3, RefreshCw, XCircle } from "lucide-react";
import { apiRequest } from "./lib/api";

type Review = {
  id: string; name: string; email: string; jobTitle: string; department: string;
  probationEndDate: string; probationOutcome: "PENDING" | "EXTENDED";
  daysUntilReview: number; reviewStatus: "OVERDUE" | "DUE_SOON" | "UPCOMING";
  manager?: { id: string; name: string } | null;
};
type Props = { organizationId?: string; role?: string };

export default function ProbationSection({ organizationId, role }: Props) {
  const [reviews, setReviews] = useState<Review[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reason, setReason] = useState("");
  const [extensionDate, setExtensionDate] = useState("");
  const [selected, setSelected] = useState<Review | null>(null);
  const canDecide = ["OWNER", "ADMIN", "HR_MANAGER"].includes(role || "");
  const load = useCallback(async () => {
    if (!organizationId) return;
    setLoading(true); setError("");
    try {
      const data = await apiRequest<{ reviews: Review[] }>("/api/employees/probation", {}, organizationId);
      setReviews(data.reviews || []);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load probation reviews."); }
    finally { setLoading(false); }
  }, [organizationId]);
  useEffect(() => { void load(); }, [load]);
  const decide = async (review: Review, outcome: "CONFIRMED" | "EXTENDED" | "UNSUCCESSFUL") => {
    if (!organizationId) return;
    if (outcome !== "CONFIRMED" && reason.trim().length < (outcome === "EXTENDED" ? 5 : 10)) {
      setError(outcome === "EXTENDED" ? "Add a reason of at least 5 characters." : "Add a documented reason of at least 10 characters."); return;
    }
    if (outcome === "EXTENDED" && (!extensionDate || extensionDate <= new Date().toISOString().slice(0,10))) { setError("Choose a future probation end date."); return; }
    setBusy(review.id); setError(""); setNotice("");
    try {
      await apiRequest("/api/employees/" + review.id + "/probation-review", { method: "POST", body: JSON.stringify({ outcome, reason, ...(outcome === "EXTENDED" ? { probationEndDate: extensionDate } : {}) }) }, organizationId);
      setNotice(outcome === "CONFIRMED" ? review.name + " has been confirmed." : outcome === "EXTENDED" ? review.name + "'s probation has been extended." : review.name + "'s unsuccessful outcome has been recorded.");
      setSelected(null); setReason(""); setExtensionDate(""); await load();
    } catch (e) { setError(e instanceof Error ? e.message : "The probation decision could not be saved."); }
    finally { setBusy(""); }
  };
  return <section className="panel workspace-view">
    <div className="panel-title"><div><h2>Probation reviews</h2><p>Review upcoming and overdue probation cases. Decisions are recorded in employment history and the audit trail.</p></div><button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15}/> Refresh</button></div>
    {error && <div className="form-error" role="alert">{error}</div>}{notice && <div className="form-success" role="status"><CheckCircle2 size={15}/>{notice}</div>}
    {loading ? <p>Loading probation reviews…</p> : reviews.length === 0 ? <div className="empty-state"><CalendarClock size={26}/><strong>No open probation reviews</strong><p>Employees with a probation end date will appear here until a decision is recorded.</p></div> :
    <div className="table-wrap"><table className="data-table"><thead><tr><th>Employee</th><th>Department</th><th>Manager</th><th>Probation ends</th><th>Due status</th><th>Decision</th></tr></thead><tbody>
      {reviews.map(item => <tr key={item.id}><td><strong>{item.name}</strong><small>{item.jobTitle} · {item.email}</small></td><td>{item.department}</td><td>{item.manager?.name || "—"}</td><td>{new Date(item.probationEndDate).toLocaleDateString()}</td><td><span className={"status-pill " + (item.reviewStatus === "OVERDUE" ? "danger" : item.reviewStatus === "DUE_SOON" ? "warning" : "active")}>{item.reviewStatus === "OVERDUE" ? Math.abs(item.daysUntilReview) + " days overdue" : item.daysUntilReview === 0 ? "Due today" : item.daysUntilReview + " days left"}</span></td><td>{canDecide ? <button className="btn secondary" disabled={busy === item.id} onClick={() => { setSelected(item); setReason(""); setExtensionDate(""); }}>Record outcome</button> : <span>Manager view</span>}</td></tr>)}
    </tbody></table></div>}
    {selected && <div className="modal-backdrop" role="presentation" onClick={() => setSelected(null)}><div className="modal-card" role="dialog" aria-modal="true" aria-labelledby="probation-dialog-title" onClick={e => e.stopPropagation()}><div className="panel-title"><div><h2 id="probation-dialog-title">Review {selected.name}</h2><p>Choose and document the probation outcome.</p></div><button className="btn secondary" onClick={() => setSelected(null)}>Close</button></div>
      <label>Reason / review notes<textarea value={reason} onChange={e => setReason(e.target.value)} rows={3} placeholder="Record the basis for this decision…"/></label>
      <label>New probation end date (for extension)<input type="date" value={extensionDate} min={new Date().toISOString().slice(0,10)} onChange={e => setExtensionDate(e.target.value)}/></label>
      <div className="directory-actions"><button className="btn primary" disabled={busy === selected.id} onClick={() => void decide(selected,"CONFIRMED")}><CheckCircle2 size={15}/> Confirm employee</button><button className="btn secondary" disabled={busy === selected.id} onClick={() => void decide(selected,"EXTENDED")}><Clock3 size={15}/> Extend probation</button><button className="btn danger" disabled={busy === selected.id} onClick={() => void decide(selected,"UNSUCCESSFUL")}><XCircle size={15}/> Unsuccessful</button></div>
    </div></div>}
  </section>;
}

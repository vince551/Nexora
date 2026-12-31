import { useEffect, useState } from "react";
import { CheckCircle2, Clipboard, LoaderCircle, RefreshCw, ShieldCheck, UserCheck, XCircle } from "lucide-react";
import { apiRequest } from "./lib/api";

type JoinRequest = { id: string; name: string; email: string; createdAt: string; employee: { name: string; jobTitle: string; department: string; email: string } };
type Props = { organizationId: string };

export default function EmployeeAccessSection({ organizationId }: Props) {
  const [enabled, setEnabled] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [requests, setRequests] = useState<JoinRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [joinUrl, setJoinUrl] = useState("");

  async function load() {
    setLoading(true); setError("");
    try {
      const [settings, queue] = await Promise.all([
        apiRequest<{ enabled: boolean; configured: boolean }>("/api/employee-join/settings", {}, organizationId),
        apiRequest<{ requests: JoinRequest[] }>("/api/employee-join/requests", {}, organizationId),
      ]);
      setEnabled(settings.enabled); setConfigured(settings.configured); setRequests(queue.requests);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load employee access settings."); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [organizationId]);

  async function rotateCode() {
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await apiRequest<{ url: string; code: string }>("/api/employee-join/settings/rotate-code", { method: "POST" }, organizationId);
      setJoinUrl(result.url); setConfigured(true); setEnabled(true); setNotice("A new organisation join link has been created. The previous code is now invalid.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not create a join link."); }
    finally { setSaving(false); }
  }
  async function toggleJoin() {
    setSaving(true); setError(""); setNotice("");
    try {
      const result = await apiRequest<{ enabled: boolean }>("/api/employee-join/settings", { method: "PATCH", body: JSON.stringify({ enabled: !enabled }) }, organizationId);
      setEnabled(result.enabled); setNotice(result.enabled ? "Employee self-registration is now open." : "Employee self-registration has been paused.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update registration settings."); }
    finally { setSaving(false); }
  }
  async function decide(request: JoinRequest, decision: "APPROVE" | "REJECT") {
    setSaving(true); setError(""); setNotice("");
    try {
      await apiRequest(`/api/employee-join/requests/${request.id}`, { method: "PATCH", body: JSON.stringify({ decision }) }, organizationId);
      setRequests(current => current.filter(item => item.id !== request.id));
      setNotice(decision === "APPROVE" ? `${request.name} can now sign in using their email and password.` : `Access request from ${request.name} was rejected.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not process the request."); }
    finally { setSaving(false); }
  }

  return <section className="workspace-view">
    <div className="view-intro"><div><h2>Employee access</h2><p>Let employees request their own Nexora accounts while HR retains approval control.</p></div><button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15}/> Refresh</button></div>
    {error && <div className="auth-message error" role="alert">{error}</div>}
    {notice && <div className="auth-message success" role="status">{notice}</div>}
    <div className="panel simple-panel">
      <div className="view-intro"><div><span className="eyebrow">SELF-SERVICE REGISTRATION</span><h3>Organisation join link</h3><p>Share one reusable link or QR code with your staff. Employees must verify their work email and HR must approve access.</p></div><span className={enabled ? "status active" : "status inactive"}>{enabled ? "Registration open" : "Registration paused"}</span></div>
      <div className="settings-actions">
        <button className="btn primary" onClick={() => void rotateCode()} disabled={saving}>{saving ? <LoaderCircle size={15} className="spin"/> : <RefreshCw size={15}/>} {configured ? "Rotate join code" : "Generate join link"}</button>
        <button className="btn secondary" onClick={() => void toggleJoin()} disabled={saving || !configured}>{enabled ? "Pause registration" : "Open registration"}</button>
      </div>
      {joinUrl && <div className="join-link-card"><label>Share this employee join link</label><div><input readOnly value={joinUrl}/><button className="btn secondary" onClick={() => { void navigator.clipboard.writeText(joinUrl); setNotice("Join link copied."); }}><Clipboard size={15}/> Copy</button></div><small>Keep this link within your organisation. Rotating the code invalidates the previous link.</small></div>}
      {!joinUrl && configured && <p className="muted">A join code is already configured. Generate a new link to display it again if you need to share it.</p>}
      {!configured && <p className="muted">Generate a join link to get started. You can pause registration at any time.</p>}
    </div>
    <div className="panel simple-panel">
      <div className="view-intro"><div><h3>Awaiting HR approval</h3><p>Only email-verified requests matching an existing employee record appear here.</p></div><strong>{requests.length} pending</strong></div>
      {loading ? <p>Loading access requests…</p> : requests.length === 0 ? <div className="empty">No verified employee access requests are waiting for approval.</div> : <div className="table-wrap"><table><thead><tr><th>Applicant</th><th>Matched employee record</th><th>Requested</th><th>Decision</th></tr></thead><tbody>{requests.map(request => <tr key={request.id}><td><strong>{request.name}</strong><small>{request.email}</small><span className="status active"><CheckCircle2 size={12}/> Email verified</span></td><td>{request.employee.name}<small>{request.employee.jobTitle} · {request.employee.department}</small></td><td>{new Date(request.createdAt).toLocaleDateString()}</td><td><div className="table-actions"><button className="btn primary" disabled={saving} onClick={() => void decide(request, "APPROVE")}><UserCheck size={14}/> Approve</button><button className="btn secondary" disabled={saving} onClick={() => void decide(request, "REJECT")}><XCircle size={14}/> Reject</button></div></td></tr>)}</tbody></table></div>}
    </div>
    <p className="demo-banner"><ShieldCheck size={15}/> Approval links the applicant to the employee record already maintained by HR. Nexora never creates a duplicate employee record through self-registration.</p>
  </section>;
}

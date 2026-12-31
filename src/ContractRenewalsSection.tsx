import { useCallback, useEffect, useState } from "react";
import { CalendarClock, RefreshCw } from "lucide-react";
import { apiRequest } from "./lib/api";

type Renewal = {
  id: string; name: string; email: string; jobTitle: string; department: string;
  employmentType: string; contractEndDate: string; daysUntilExpiry: number;
  renewalStatus: "OVERDUE" | "DUE_SOON" | "UPCOMING";
  manager?: { id: string; name: string } | null;
};

type Props = { organizationId?: string };

export default function ContractRenewalsSection({ organizationId }: Props) {
  const [renewals, setRenewals] = useState<Renewal[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!organizationId) { setRenewals([]); setLoading(false); return; }
    setLoading(true); setError("");
    try {
      const data = await apiRequest<{ renewals: Renewal[] }>("/api/employees/contract-renewals", {}, organizationId);
      setRenewals(data.renewals || []);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load contract renewals."); }
    finally { setLoading(false); }
  }, [organizationId]);
  useEffect(() => { void load(); }, [load]);
  return <section className="panel workspace-view">
    <div className="panel-title"><div><h2>Contract renewals</h2><p>Track expired and upcoming employment contract end dates across the next 90 days.</p></div><button className="btn secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={15}/> Refresh</button></div>
    {error && <div className="form-error" role="alert">{error}</div>}
    {loading ? <p>Loading contract renewals…</p> : renewals.length === 0 ? <div className="empty-state"><CalendarClock size={26}/><strong>No contracts need attention</strong><p>Employees with contract end dates within the next 90 days will appear here.</p></div> :
      <div className="table-wrap"><table className="data-table"><thead><tr><th>Employee</th><th>Department</th><th>Employment type</th><th>Manager</th><th>Contract ends</th><th>Status</th></tr></thead><tbody>
        {renewals.map(item => <tr key={item.id}><td><strong>{item.name}</strong><small>{item.jobTitle} · {item.email}</small></td><td>{item.department}</td><td>{item.employmentType.replaceAll("_"," ")}</td><td>{item.manager?.name || "—"}</td><td>{new Date(item.contractEndDate).toLocaleDateString()}</td><td><span className={"status-pill " + (item.renewalStatus === "OVERDUE" ? "danger" : item.renewalStatus === "DUE_SOON" ? "warning" : "active")}>{item.renewalStatus === "OVERDUE" ? Math.abs(item.daysUntilExpiry) + " days overdue" : item.daysUntilExpiry === 0 ? "Expires today" : item.daysUntilExpiry + " days left"}</span></td></tr>)}
      </tbody></table></div>}
  </section>;
}

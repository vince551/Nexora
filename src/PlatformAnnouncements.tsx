import { useEffect, useMemo, useState, type FormEvent } from "react";
import { apiRequest } from "./lib/api";

type Org = { id: string; name: string; slug: string };
type Account = { id: string; name: string; email: string };
type Announcement = { id: string; title: string; message: string; category: string; audience: string; channel: string; createdAt: string; recipientCount: number; readCount: number; emailSentCount: number; emailFailedCount: number; emailNotConfiguredCount: number };
type Recipient = { id: string; nameSnapshot: string; emailSnapshot: string; emailStatus: string; emailError: string | null; emailSentAt: string | null; readAt: string | null };

export default function PlatformAnnouncements() {
  const [organizations, setOrganizations] = useState<Org[]>([]);
  const [users, setUsers] = useState<Account[]>([]);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [selectedAnnouncement, setSelectedAnnouncement] = useState("");
  const [audience, setAudience] = useState<"ALL" | "ORGANIZATIONS" | "USERS">("ALL");
  const [organizationIds, setOrganizationIds] = useState<string[]>([]);
  const [userIds, setUserIds] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [category, setCategory] = useState("GENERAL");
  const [sendInApp, setSendInApp] = useState(true);
  const [sendEmail, setSendEmail] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  async function refresh() {
    setLoading(true);
    try {
      const [orgResult, userResult, announcementResult] = await Promise.all([
        apiRequest<{ organizations: Org[] }>("/api/platform/organizations?limit=100"),
        apiRequest<{ users: Account[] }>("/api/platform/users?limit=100"),
        apiRequest<{ announcements: Announcement[] }>("/api/platform/announcements"),
      ]);
      setOrganizations(orgResult.organizations);
      setUsers(userResult.users);
      setAnnouncements(announcementResult.announcements);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load announcements."); }
    finally { setLoading(false); }
  }
  useEffect(() => { void refresh(); }, []);

  async function showRecipients(id: string) {
    setSelectedAnnouncement(id);
    setRecipients([]);
    try {
      const result = await apiRequest<{ recipients: Recipient[] }>(`/api/platform/announcements/${id}/recipients`);
      setRecipients(result.recipients);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not load recipients."); }
  }

  function toggle(values: string[], value: string, setter: (next: string[]) => void) {
    setter(values.includes(value) ? values.filter(item => item !== value) : [...values, value]);
  }

  async function sendAnnouncement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!sendInApp && !sendEmail) { setError("Choose at least one delivery channel."); return; }
    if (audience === "ORGANIZATIONS" && !organizationIds.length) { setError("Select at least one organization."); return; }
    if (audience === "USERS" && !userIds.length) { setError("Select at least one user."); return; }
    setBusy(true); setError(""); setSuccess("");
    try {
      const result = await apiRequest<{ announcement: { recipientCount: number; emailSent: number; emailFailed: number; emailNotConfigured: number } }>("/api/platform/announcements", {
        method: "POST",
        body: JSON.stringify({ title, message, category, audience, organizationIds, userIds, sendInApp, sendEmail }),
      });
      const a = result.announcement;
      setSuccess(`Announcement sent to ${a.recipientCount} users. Email sent: ${a.emailSent}; failed: ${a.emailFailed}; not configured: ${a.emailNotConfigured}.`);
      setTitle(""); setMessage(""); setAudience("ALL"); setOrganizationIds([]); setUserIds([]);
      await refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Announcement could not be sent."); }
    finally { setBusy(false); }
  }

  const selected = useMemo(() => announcements.find(item => item.id === selectedAnnouncement), [announcements, selectedAnnouncement]);
  return <section className="platform-section">
    <div className="platform-section-head"><div><h2>Platform announcements</h2><p>Send service updates, maintenance notices and important messages to Nexora accounts.</p></div></div>
    {error && <div className="platform-alert platform-action-alert" role="alert">{error}</div>}
    {success && <div className="platform-alert" role="status">{success}</div>}
    <form className="platform-announcement-form" onSubmit={sendAnnouncement}>
      <h3>Compose announcement</h3>
      <label>Announcement title<input required minLength={3} maxLength={140} value={title} onChange={event=>setTitle(event.target.value)} placeholder="e.g. Scheduled maintenance"/></label>
      <label>Message<textarea required minLength={10} maxLength={5000} rows={5} value={message} onChange={event=>setMessage(event.target.value)} placeholder="Write the message users will receive…"/></label>
      <label>Category<select value={category} onChange={event=>setCategory(event.target.value)}><option value="GENERAL">General</option><option value="MAINTENANCE">Maintenance</option><option value="BILLING">Billing</option><option value="SECURITY">Security</option><option value="IMPORTANT">Important</option></select></label>
      <fieldset><legend>Audience</legend>
        <label><input type="radio" checked={audience==="ALL"} onChange={()=>setAudience("ALL")}/> All registered active users ({users.length===100?"100+ loaded":users.length})</label>
        <label><input type="radio" checked={audience==="ORGANIZATIONS"} onChange={()=>setAudience("ORGANIZATIONS")}/> Specific organizations</label>
        <label><input type="radio" checked={audience==="USERS"} onChange={()=>setAudience("USERS")}/> Specific users</label>
      </fieldset>
      {audience==="ORGANIZATIONS" && <div className="platform-announcement-select"><strong>Select organizations</strong>{organizations.map(org=><label key={org.id}><input type="checkbox" checked={organizationIds.includes(org.id)} onChange={()=>toggle(organizationIds,org.id,setOrganizationIds)}/>{org.name}</label>)}</div>}
      {audience==="USERS" && <div className="platform-announcement-select"><strong>Select users</strong>{users.map(account=><label key={account.id}><input type="checkbox" checked={userIds.includes(account.id)} onChange={()=>toggle(userIds,account.id,setUserIds)}/><span>{account.name}<small>{account.email}</small></span></label>)}</div>}
      <fieldset><legend>Delivery channels</legend>
        <label><input type="checkbox" checked={sendInApp} onChange={event=>setSendInApp(event.target.checked)}/> In-app notification</label>
        <label><input type="checkbox" checked={sendEmail} onChange={event=>setSendEmail(event.target.checked)}/> Email</label>
        <small>Email delivery requires the Nexora email provider to be configured. In-app announcements are stored in the recipient's Nexora inbox.</small>
      </fieldset>
      <button type="submit" className="platform-org-action reactivate" disabled={busy}>{busy?"Sending…":"Send announcement"}</button>
    </form>
    <div className="platform-section-head"><div><h3>Announcement history</h3><p>Review recipients, read activity and email delivery results.</p></div><button type="button" className="platform-user-details" onClick={()=>void refresh()}>Refresh</button></div>
    {loading?<p className="platform-muted">Loading announcements…</p>:<div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Announcement</th><th>Audience</th><th>Recipients</th><th>Read</th><th>Email delivery</th><th>Sent</th><th>Details</th></tr></thead><tbody>
      {announcements.map(item=><tr key={item.id}><td><strong>{item.title}</strong><small>{item.category} · {item.channel.replace("+"," + ")}</small></td><td>{item.audience==="ALL"?"All users":item.audience==="USERS"?"Selected users":"Selected organizations"}</td><td>{item.recipientCount}</td><td>{item.readCount}</td><td>{item.emailSentCount} sent · {item.emailFailedCount} failed · {item.emailNotConfiguredCount} not configured</td><td>{new Date(item.createdAt).toLocaleString()}</td><td><button type="button" className="platform-user-details" onClick={()=>void showRecipients(item.id)}>Recipients</button></td></tr>)}
      {!announcements.length&&<tr><td colSpan={7} className="platform-empty">No announcements have been sent.</td></tr>}
    </tbody></table></div>}
    {selected && <div className="platform-section"><div className="platform-section-head"><div><h3>Recipients: {selected.title}</h3><p>{recipients.length} recipient records</p></div><button type="button" className="platform-user-details" onClick={()=>setSelectedAnnouncement("")}>Close</button></div>
      <div className="platform-table-wrap"><table className="platform-table"><thead><tr><th>Name</th><th>Email</th><th>Email status</th><th>In-app read</th></tr></thead><tbody>{recipients.map(item=><tr key={item.id}><td>{item.nameSnapshot}</td><td>{item.emailSnapshot}</td><td>{item.emailStatus}{item.emailError&&<small>{item.emailError}</small>}</td><td>{item.readAt?new Date(item.readAt).toLocaleString():"Unread"}</td></tr>)}</tbody></table></div>
    </div>}
  </section>;
}

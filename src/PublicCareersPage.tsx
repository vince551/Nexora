import { useEffect, useMemo, useState, type FormEvent } from "react";
import "./public-careers.css";

const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") || "http://localhost:4000";
type Job = { id: string; title: string; department: string; employmentType: string; location: string; workArrangement: string; salaryMin: number | null; salaryMax: number | null; salaryCurrency: string; description: string; requirements: string; closingDate: string | null; createdAt: string };
type CareerData = { organization: { name: string; logoData: string | null; verificationStatus?: string }; jobs: Job[] };
const pretty = (value: string) => value.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());

export default function PublicCareersPage() {
  const parts = window.location.pathname.split("/").filter(Boolean);
  const organizationSlug = parts[1] ?? "";
  const selectedJobId = parts[2] ?? "";
  const [data, setData] = useState<CareerData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [resumeUrl, setResumeUrl] = useState("");
  const [documents, setDocuments] = useState<File[]>([]);
  const [website, setWebsite] = useState("");
  const [consent, setConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let alive = true;
    fetch(API_URL + "/api/public/careers/" + encodeURIComponent(organizationSlug))
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || "Careers page could not be loaded.");
        return result as CareerData;
      })
      .then(result => { if (alive) setData(result); })
      .catch(reason => { if (alive) setError(reason instanceof Error ? reason.message : "Careers page could not be loaded."); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [organizationSlug]);

  const selectedJob = useMemo(() => data?.jobs.find(job => job.id === selectedJobId) ?? null, [data, selectedJobId]);

  async function submitApplication(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedJob) return;
    setSubmitting(true); setNotice(""); setUploadProgress("");
    try {
      const attachments: Array<{ uploadToken: string }> = [];
      for (let index = 0; index < documents.length; index++) {
        const file = documents[index];
        setUploadProgress("Preparing document " + (index + 1) + " of " + documents.length + "…");
        const auth = await fetch(API_URL + "/api/public/careers/" + encodeURIComponent(organizationSlug) + "/jobs/" + encodeURIComponent(selectedJob.id) + "/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: file.name, mimeType: file.type, sizeBytes: file.size }) });
        const signed = await auth.json();
        if (!auth.ok) throw new Error(signed.message || "A document upload could not be prepared.");
        setUploadProgress("Uploading " + file.name + " (" + (index + 1) + "/" + documents.length + ")…");
        const put = await fetch(signed.uploadUrl, { method: "PUT", headers: signed.headers, body: file });
        if (!put.ok) throw new Error("The upload for " + file.name + " failed. Please try again.");
        attachments.push({ uploadToken: signed.uploadToken });
      }
      setUploadProgress("Submitting your application…");
      const response = await fetch(API_URL + "/api/public/careers/" + encodeURIComponent(organizationSlug) + "/jobs/" + encodeURIComponent(selectedJob.id) + "/applications", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fullName: name, email, phone, resumeUrl, attachments, website, consent }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "Your application could not be submitted.");
      if (result.trackingToken) localStorage.setItem("nexora:application-tracking", result.trackingToken);
      setNotice((result.message || "Your application has been submitted.") + (result.trackingToken ? " Save your private tracking token: " + result.trackingToken + " — you can also use it on the Nexora Job Board to check updates." : ""));
      setName(""); setEmail(""); setPhone(""); setResumeUrl(""); setDocuments([]); setWebsite(""); setConsent(false);
    } catch (reason) { setNotice(reason instanceof Error ? reason.message : "Your application could not be submitted."); }
    finally { setSubmitting(false); setUploadProgress(""); }
  }

  if (loading) return <main className="public-careers-shell"><p className="public-careers-muted">Loading vacancies…</p></main>;
  if (error || !data) return <main className="public-careers-shell"><section className="public-careers-empty"><h1>Careers page unavailable</h1><p>{error || "This careers page could not be found."}</p><a href="/">Go to Nexora</a></section></main>;

  return <main className="public-careers-shell">
    <header className="public-careers-header">
      <a className="public-careers-brand" href={"/careers/" + encodeURIComponent(organizationSlug)}>
        {data.organization.logoData ? <img src={data.organization.logoData} alt="" /> : <span className="public-careers-mark">{data.organization.name.slice(0, 1).toUpperCase()}</span>}
        <span><strong>{data.organization.name}</strong><small>Careers</small></span>
      </a>
      <span className="public-careers-powered">Powered by Nexora</span>
    </header>
    <section className="public-careers-hero">
      <span className="public-careers-eyebrow">CAREERS AT {data.organization.name.toUpperCase()}</span>
      <h1>Do meaningful work.<br/>Grow with us.</h1>
      <p>Explore current opportunities and take the next step in your career.</p>
    </section>
    {selectedJob ? <section className="public-careers-detail">
      <a className="public-careers-back" href={"/careers/" + encodeURIComponent(organizationSlug)}>← All vacancies</a>
      <article className="public-careers-job-detail">
        <span className="public-careers-eyebrow">OPEN POSITION</span>
        <h2>{selectedJob.title}</h2>
        <p className="public-careers-meta">{selectedJob.department} · {pretty(selectedJob.employmentType)}{selectedJob.location ? " · " + selectedJob.location : ""} · {pretty(selectedJob.workArrangement || "ON_SITE")}{selectedJob.salaryMin != null || selectedJob.salaryMax != null ? " · " + (selectedJob.salaryMin != null ? selectedJob.salaryMin.toLocaleString() : "—") + "–" + (selectedJob.salaryMax != null ? selectedJob.salaryMax.toLocaleString() : "—") + " " + (selectedJob.salaryCurrency || "KES") : ""}</p>
        {selectedJob.closingDate && <p className="public-careers-meta">Applications close {new Date(selectedJob.closingDate).toLocaleDateString()}</p>}
        <h3>About the role</h3><p className="public-careers-copy">{selectedJob.description}</p>
        {selectedJob.requirements && <><h3>What we're looking for</h3><p className="public-careers-copy">{selectedJob.requirements}</p></>}
      </article>
      <form className="public-careers-form" onSubmit={submitApplication}>
        <h2>Apply for this position</h2>
        <p>Your application will be sent to the hiring team at {data.organization.name}.</p>
        {notice && <div className="public-careers-notice" role="status">{notice}</div>}
        <label>Full name<input required minLength={2} maxLength={140} autoComplete="name" value={name} onChange={event => setName(event.target.value)} /></label>
        <label>Email address<input required type="email" maxLength={254} autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} /></label>
        <label>Phone number<input maxLength={40} autoComplete="tel" value={phone} onChange={event => setPhone(event.target.value)} placeholder="+254…" /></label>
        <label>Upload CV / supporting documents <span className="public-careers-optional">(PDF, DOCX, JPG, PNG or TXT · no Nexora file-count or combined-size cap; 5 GiB maximum per file from storage provider)</span><input type="file" multiple accept=".pdf,.docx,.jpg,.jpeg,.png,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,image/jpeg,image/png,text/plain" onChange={event => {
          const selected = Array.from(event.target.files ?? []);
          setDocuments(current => [...current, ...selected]); setNotice(""); event.target.value = "";
        }} /></label>
        {documents.length > 0 && <ul className="public-careers-file-list">{documents.map((file, index) => <li key={file.name + file.lastModified}>{file.name} <span>{file.size >= 1024 * 1024 * 1024 ? (file.size / (1024 * 1024 * 1024)).toFixed(2) + " GB" : file.size >= 1024 * 1024 ? (file.size / (1024 * 1024)).toFixed(1) + " MB" : (file.size / 1024).toFixed(0) + " KB"}</span><button type="button" onClick={() => setDocuments(current => current.filter((_, itemIndex) => itemIndex !== index))} aria-label={"Remove " + file.name}>Remove</button></li>)}</ul>}
        <label>CV / portfolio link <span className="public-careers-optional">(optional · secure link alternative)</span><input type="url" maxLength={1000} value={resumeUrl} onChange={event => setResumeUrl(event.target.value)} placeholder="https://…" /></label>
<label className="public-careers-consent"><input type="checkbox" required checked={consent} onChange={event => setConsent(event.target.checked)} /> I consent to my application information being reviewed by {data.organization.name} for this recruitment process.</label>
        <div className="public-careers-trap" aria-hidden="true"><label>Leave this field empty<input tabIndex={-1} autoComplete="off" value={website} onChange={event => setWebsite(event.target.value)} /></label></div>
        {uploadProgress && <p className="public-careers-meta" role="status">{uploadProgress}</p>}
        <button type="submit" disabled={submitting}>{submitting ? "Submitting…" : "Submit application"}</button>
        <small>By submitting, you confirm that the information provided is accurate and may be reviewed by the hiring team.</small>
      </form>
    </section> : selectedJobId ? <section className="public-careers-empty"><h2>This vacancy is no longer accepting applications</h2><p>This job may have been closed, paused or removed. You can still view other current opportunities.</p><a href={"/careers/" + encodeURIComponent(organizationSlug)}>View all vacancies</a></section> : <section className="public-careers-list">
      <div className="public-careers-list-heading"><div><h2>Current opportunities</h2><p>{data.jobs.length} open {data.jobs.length === 1 ? "position" : "positions"}</p></div></div>
      {data.jobs.length ? <div className="public-careers-grid">{data.jobs.map(job => <article className="public-careers-card" key={job.id}>
        <span className="public-careers-card-tag">{pretty(job.employmentType)} · {pretty(job.workArrangement || "ON_SITE")}</span>
        <h3>{job.title}</h3><p>{job.department}{job.location ? " · " + job.location : ""}{job.salaryMin != null || job.salaryMax != null ? " · " + (job.salaryMin != null ? job.salaryMin.toLocaleString() : "—") + "–" + (job.salaryMax != null ? job.salaryMax.toLocaleString() : "—") + " " + (job.salaryCurrency || "KES") : ""}</p>
        <p className="public-careers-card-description">{job.description.slice(0, 180)}{job.description.length > 180 ? "…" : ""}</p>
        <a href={"/careers/" + encodeURIComponent(organizationSlug) + "/" + encodeURIComponent(job.id)}>View position & apply →</a>
      </article>)}</div> : <div className="public-careers-empty"><h3>No open vacancies right now</h3><p>There are no published opportunities at the moment. Please check back later.</p></div>}
    </section>}
    <footer className="public-careers-footer">© {new Date().getFullYear()} {data.organization.name} · Recruitment powered by <a href="https://nexorastaff.co.ke">Nexora</a></footer>
  </main>;
}

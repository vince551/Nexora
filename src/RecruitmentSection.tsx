import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { apiRequest } from "./lib/api";
import "./recruitment.css";

type Job = {
  id: string; title: string; department: string; employmentType: string; location: string; workArrangement: string; salaryMin: number | null; salaryMax: number | null; salaryCurrency: string;
  description: string; requirements: string; status: "DRAFT" | "OPEN" | "ON_HOLD" | "CLOSED";
  closingDate: string | null; createdAt: string; _count?: { applications: number };
};
type RecruitmentAnalytics = { totalApplications: number; stages: Record<string, number>; openJobs: number; hires: number; averageDaysToHire: number | null; jobs: Array<{ id: string; title: string; status: string; applications: number }> };
type Application = {
  id: string; jobId: string; fullName: string; email: string; phone: string; source: string;
  resumeUrl: string; attachments?: Array<{ fileName: string; mimeType: string; sizeBytes: number; scanStatus: string }>; notes: string; employeeId?: string | null; stage: "NEW" | "SCREENING" | "INTERVIEW" | "OFFER" | "HIRED" | "REJECTED" | "WITHDRAWN";
  createdAt: string; job: { id: string; title: string; department: string; status: string };
};

const stages: Application["stage"][] = ["NEW", "SCREENING", "INTERVIEW", "OFFER", "REJECTED", "WITHDRAWN"];
const jobStatuses: Job["status"][] = ["DRAFT", "OPEN", "ON_HOLD", "CLOSED"];
const label = (value: string) => value.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, char => char.toUpperCase());

export default function RecruitmentSection({ organizationId, organizationSlug, role }: { organizationId?: string; organizationSlug?: string; role?: string }) {
  const canManageVerification = role === "OWNER" || role === "ADMIN";
  const [jobs, setJobs] = useState<Job[]>([]);
  const [applications, setApplications] = useState<Application[]>([]);
  const [analytics, setAnalytics] = useState<RecruitmentAnalytics | null>(null);
  const [selectedJob, setSelectedJob] = useState("ALL");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showJobForm, setShowJobForm] = useState(false);
  const [showApplicantForm, setShowApplicantForm] = useState(false);
  const [qrJob, setQrJob] = useState<Job | null>(null);
  const [notice, setNotice] = useState("");
  const [jobTitle, setJobTitle] = useState("");
  const [department, setDepartment] = useState("");
  const [employmentType, setEmploymentType] = useState("FULL_TIME");
  const [location, setLocation] = useState("");
  const [workArrangement, setWorkArrangement] = useState("ON_SITE");
  const [salaryMin, setSalaryMin] = useState("");
  const [salaryMax, setSalaryMax] = useState("");
  const [salaryCurrency, setSalaryCurrency] = useState("KES");
  const [description, setDescription] = useState("");
  const [requirements, setRequirements] = useState("");
  const [closingDate, setClosingDate] = useState("");
  const [verification, setVerification] = useState<{ verificationStatus: string; verificationLegalName: string | null; verificationRegistrationNumber: string | null; verificationEvidenceUrl: string | null; verificationReviewNote: string | null } | null>(null);
  const [verificationLegalName, setVerificationLegalName] = useState("");
  const [verificationRegistrationNumber, setVerificationRegistrationNumber] = useState("");
  const [verificationEvidenceUrl, setVerificationEvidenceUrl] = useState("");
  const [verificationSaving, setVerificationSaving] = useState(false);
  const [applicantJobId, setApplicantJobId] = useState("");
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [source, setSource] = useState("DIRECT");
  const [resumeUrl, setResumeUrl] = useState("");
  const [applicantNotes, setApplicantNotes] = useState("");
  const loadSequence = useRef(0);

  const loadData = useCallback(async () => {
    const requestId = ++loadSequence.current;
    if (!organizationId) {
      setJobs([]); setApplications([]); setAnalytics(null); setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [jobResult, applicationResult] = await Promise.all([
        apiRequest<{ jobs: Job[] }>("/api/recruitment/jobs", {}, organizationId),
        apiRequest<{ applications: Application[] }>("/api/recruitment/applications", {}, organizationId),
      ]);
      if (requestId !== loadSequence.current) return;
      setJobs(jobResult.jobs);
      setApplications(applicationResult.applications);
      const verificationResult = canManageVerification ? await apiRequest<{ verification: NonNullable<typeof verification> }>("/api/organization/verification", {}, organizationId).catch(() => null) : null;
      if (requestId === loadSequence.current && verificationResult?.verification) {
        setVerification(verificationResult.verification);
        setVerificationLegalName(verificationResult.verification.verificationLegalName || "");
        setVerificationRegistrationNumber(verificationResult.verification.verificationRegistrationNumber || "");
        setVerificationEvidenceUrl(verificationResult.verification.verificationEvidenceUrl || "");
      }
      setNotice("");
    } catch (error) {
      if (requestId === loadSequence.current) setNotice(error instanceof Error ? error.message : "Recruitment data could not be loaded.");
    } finally {
      if (requestId === loadSequence.current) setLoading(false);
    }
  }, [organizationId, canManageVerification]);

  useEffect(() => {
    setJobs([]); setApplications([]); setAnalytics(null); setSelectedJob("ALL"); setNotice("");
    void loadData();
    return () => { loadSequence.current += 1; };
  }, [loadData]);

  const visibleApplications = useMemo(
    () => applications.filter(application => selectedJob === "ALL" || application.jobId === selectedJob),
    [applications, selectedJob],
  );
  const openJobs = jobs.filter(job => job.status === "OPEN");
  const totals = {
    openings: jobs.filter(job => job.status === "OPEN").length,
    applicants: applications.length,
    interviews: applications.filter(application => application.stage === "INTERVIEW").length,
    offers: applications.filter(application => application.stage === "OFFER").length,
  };

  async function submitVerification(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organizationId) return;
    setVerificationSaving(true); setNotice("");
    try {
      const result = await apiRequest<{ verification: NonNullable<typeof verification> }>("/api/organization/verification", {
        method: "POST",
        body: JSON.stringify({ legalName: verificationLegalName.trim(), registrationNumber: verificationRegistrationNumber.trim(), evidenceUrl: verificationEvidenceUrl.trim() }),
      }, organizationId);
      setVerification(result.verification);
      setNotice("Verification request submitted. Nexora's platform team will review the details.");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Verification request could not be submitted."); }
    finally { setVerificationSaving(false); }
  }

  async function createJob(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organizationId) return;
    setSaving(true); setNotice("");
    try {
      await apiRequest("/api/recruitment/jobs", { method: "POST", body: JSON.stringify({
        title: jobTitle.trim(), department: department.trim() || "Unassigned", employmentType,
        location: location.trim(), workArrangement, salaryMin: salaryMin === "" ? null : Number(salaryMin), salaryMax: salaryMax === "" ? null : Number(salaryMax), salaryCurrency, description: description.trim(), requirements: requirements.trim(),
        closingDate: closingDate || null,
      }) }, organizationId);
      setJobTitle(""); setDepartment(""); setEmploymentType("FULL_TIME"); setLocation(""); setWorkArrangement("ON_SITE"); setSalaryMin(""); setSalaryMax(""); setSalaryCurrency("KES");
      setDescription(""); setRequirements(""); setClosingDate(""); setShowJobForm(false);
      setNotice("Job opening created as a draft. Publish it by changing its status to Open.");
      await loadData();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Job opening could not be created."); }
    finally { setSaving(false); }
  }

  async function changeJobStatus(job: Job, status: Job["status"]) {
    if (!organizationId) return;
    try {
      await apiRequest("/api/recruitment/jobs/" + job.id + "/status", { method: "PATCH", body: JSON.stringify({ status }) }, organizationId);
      setNotice(job.title + " is now " + label(status) + ".");
      await loadData();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Job status could not be updated."); }
  }

  async function createApplicant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organizationId) return;
    setSaving(true); setNotice("");
    try {
      await apiRequest("/api/recruitment/applications", { method: "POST", body: JSON.stringify({
        jobId: applicantJobId, fullName: fullName.trim(), email: email.trim(), phone: phone.trim(),
        source, resumeUrl: resumeUrl.trim(), notes: applicantNotes.trim(),
      }) }, organizationId);
      setFullName(""); setEmail(""); setPhone(""); setSource("DIRECT"); setResumeUrl("");
      setApplicantNotes(""); setApplicantJobId(""); setShowApplicantForm(false);
      setNotice("Applicant added to the recruitment pipeline.");
      await loadData();
    } catch (error) { setNotice(error instanceof Error ? error.message : "Applicant could not be added."); }
    finally { setSaving(false); }
  }

  async function updateApplication(application: Application, stage: Application["stage"]) {
    if (!organizationId) return;
    try {
      await apiRequest("/api/recruitment/applications/" + application.id, {
        method: "PATCH", body: JSON.stringify({ stage }),
      }, organizationId);
      setApplications(current => current.map(item => item.id === application.id ? { ...item, stage } : item));
      setNotice(application.fullName + " moved to " + label(stage) + ".");
    } catch (error) { setNotice(error instanceof Error ? error.message : "Applicant stage could not be updated."); }
  }


  async function hireApplicant(application: Application) {
    if (!organizationId || application.stage !== "OFFER" || application.employeeId) return;
    if (!window.confirm("Create an employee record for " + application.fullName + " and start their onboarding checklist?")) return;
    setSaving(true); setNotice("");
    try {
      await apiRequest("/api/recruitment/applications/" + application.id + "/hire", { method: "POST" }, organizationId);
      setNotice(application.fullName + " was added to the employee directory and their onboarding checklist was created.");
      await loadData();
    } catch (error) { setNotice(error instanceof Error ? error.message : "The applicant could not be converted to an employee."); }
    finally { setSaving(false); }
  }

  return <section className="workspace-view recruitment-view">
    <div className="view-intro"><div><h2>Recruitment & applicant tracking</h2><p>Manage job openings, build your candidate pipeline and track hiring decisions in one workspace.</p></div><span className="demo-tag">TALENT ACQUISITION</span></div>
    {notice && <div className="recruitment-notice" role="status">{notice}<button type="button" onClick={() => setNotice("")} aria-label="Dismiss message">×</button></div>}
    {canManageVerification && (
    <section className="panel simple-panel recruitment-verification">
      <div><span className="demo-tag">EMPLOYER TRUST</span><h3>Organisation verification</h3><p>Verified employers receive a trust marker on public Nexora vacancies after the platform team checks their registration details.</p></div>
      <div className={"recruitment-verification-status " + (verification?.verificationStatus || "NOT_SUBMITTED").toLowerCase()}>{label(verification?.verificationStatus || "NOT_SUBMITTED")}</div>
      {verification?.verificationStatus === "VERIFIED" ? <p>Your organisation is verified. The employer badge will appear on public job listings.</p> : <form className="recruitment-verification-form" onSubmit={submitVerification}>
        <label>Registered legal name<input required minLength={3} maxLength={180} value={verificationLegalName} onChange={event => setVerificationLegalName(event.target.value)} /></label>
        <label>Registration number<input required minLength={3} maxLength={100} value={verificationRegistrationNumber} onChange={event => setVerificationRegistrationNumber(event.target.value)} /></label>
        <label className="recruitment-wide">Evidence link (HTTPS)<input required type="url" pattern="https://.*" value={verificationEvidenceUrl} onChange={event => setVerificationEvidenceUrl(event.target.value)} placeholder="https://..." /></label>
        {verification?.verificationReviewNote && <p className="recruitment-verification-note">Review note: {verification.verificationReviewNote}</p>}
        <button className="btn secondary" disabled={verificationSaving || verification?.verificationStatus === "PENDING"}>{verificationSaving ? "Submitting…" : verification?.verificationStatus === "PENDING" ? "Awaiting review" : "Submit for verification"}</button>
      </form>}
    </section>
    )}
    <div className="view-summary recruitment-summary">
      <div><span>Open positions</span><strong>{totals.openings}</strong></div>
      <div><span>Total applicants</span><strong>{totals.applicants}</strong></div>
      <div><span>Interviews</span><strong>{totals.interviews}</strong></div>
      <div><span>Offers</span><strong>{totals.offers}</strong></div>
    </div>
    <section className="recruitment-analytics panel" aria-label="Recruitment analytics">
      <div className="recruitment-analytics-heading"><div><span className="demo-tag">HIRING INSIGHTS</span><h3>Recruitment overview</h3><p>Live pipeline performance for this organisation.</p></div><div className="recruitment-hire-time"><strong>{analytics?.averageDaysToHire ?? "—"}</strong><span>Average days to hire</span></div></div>
      <div className="recruitment-stage-bars">{["NEW","SCREENING","INTERVIEW","OFFER","HIRED","REJECTED","WITHDRAWN"].map(stage => { const count = analytics?.stages[stage] ?? 0; const percent = analytics?.totalApplications ? Math.round(count / analytics.totalApplications * 100) : 0; return <div className="recruitment-stage-row" key={stage}><span>{label(stage)}</span><div><i style={{ width: percent + "%" }} /></div><strong>{count}</strong></div>; })}</div>
      {analytics?.jobs.length ? <div className="recruitment-top-jobs"><strong>Vacancy performance</strong>{analytics.jobs.slice(0,4).map(job => <div key={job.id}><span>{job.title}</span><b>{job.applications} applicants</b></div>)}</div> : null}
    </section>
    <div className="recruitment-toolbar">
      <div><h3>Job openings</h3><p>Create and publish roles before adding applicants.</p></div>
      <button className="btn primary" type="button" onClick={() => setShowJobForm(value => !value)}>{showJobForm ? "Close form" : "Create job opening"}</button>
    </div>
    {showJobForm && <form className="panel simple-panel recruitment-form" onSubmit={createJob}>
      <label>Job title<input required minLength={3} maxLength={140} value={jobTitle} onChange={event => setJobTitle(event.target.value)} placeholder="e.g. Human Resources Officer"/></label>
      <label>Department<input maxLength={100} value={department} onChange={event => setDepartment(event.target.value)} placeholder="e.g. People & Culture"/></label>
      <label>Employment type<select value={employmentType} onChange={event => setEmploymentType(event.target.value)}><option value="FULL_TIME">Full time</option><option value="PART_TIME">Part time</option><option value="CONTRACT">Contract</option><option value="INTERN">Internship</option><option value="TEMPORARY">Temporary</option></select></label>
      <label>Location<input maxLength={140} value={location} onChange={event => setLocation(event.target.value)} placeholder="e.g. Nairobi / Hybrid / Remote"/></label>
      <label>Work arrangement<select value={workArrangement} onChange={event => setWorkArrangement(event.target.value)}><option value="ON_SITE">On-site</option><option value="HYBRID">Hybrid</option><option value="REMOTE">Remote</option></select></label>
      <label>Minimum salary<input type="number" min="0" step="1" value={salaryMin} onChange={event => setSalaryMin(event.target.value)} placeholder="Optional"/></label>
      <label>Maximum salary<input type="number" min="0" step="1" value={salaryMax} onChange={event => setSalaryMax(event.target.value)} placeholder="Optional"/></label>
      <label>Salary currency<select value={salaryCurrency} onChange={event => setSalaryCurrency(event.target.value)}><option value="KES">KES</option><option value="USD">USD</option><option value="EUR">EUR</option><option value="GBP">GBP</option><option value="UGX">UGX</option><option value="TZS">TZS</option><option value="ZAR">ZAR</option></select></label>
      <label>Closing date<input type="date" value={closingDate} onChange={event => setClosingDate(event.target.value)}/></label>
      <label className="recruitment-wide">Job description<textarea required minLength={20} maxLength={8000} rows={4} value={description} onChange={event => setDescription(event.target.value)} placeholder="Describe the role, responsibilities and expected outcomes."/></label>
      <label className="recruitment-wide">Requirements<textarea maxLength={8000} rows={3} value={requirements} onChange={event => setRequirements(event.target.value)} placeholder="Skills, experience, qualifications and other requirements."/></label>
      <div className="recruitment-form-actions"><button className="btn primary" disabled={saving || description.trim().length < 20}>{saving ? "Saving…" : "Save draft job"}</button></div>
    </form>}
    {loading ? <div className="panel simple-panel">Loading recruitment records…</div> : jobs.length === 0 ? <div className="panel simple-panel recruitment-empty"><h3>No job openings yet</h3><p>Create your first job opening to start building a candidate pipeline.</p></div> : <div className="recruitment-job-grid">{jobs.map(job => <article className="panel recruitment-job-card" key={job.id}>
      <div className="recruitment-job-top"><span className={"recruitment-job-status " + job.status.toLowerCase()}>{label(job.status)}</span><span>{job._count?.applications ?? applications.filter(item => item.jobId === job.id).length} applicants</span></div>
      <h3>{job.title}</h3><p>{job.department} · {label(job.employmentType)} · {label(job.workArrangement || "ON_SITE")}{job.location ? " · " + job.location : ""}{job.salaryMin != null || job.salaryMax != null ? " · " + (job.salaryMin ?? "—") + "–" + (job.salaryMax ?? "—") + " " + (job.salaryCurrency || "KES") : ""}</p>
      <small>{job.closingDate ? "Closes " + new Date(job.closingDate).toLocaleDateString() : "No closing date"}</small>
      <div className="recruitment-job-actions"><select aria-label={"Status for " + job.title} value={job.status} onChange={event => void changeJobStatus(job, event.target.value as Job["status"])}>{jobStatuses.map(status => <option key={status} value={status}>{label(status)}</option>)}</select><button className="btn secondary" type="button" onClick={() => { setSelectedJob(job.id); document.getElementById("recruitment-applicants")?.scrollIntoView({ behavior: "smooth", block: "start" }); }}>View applicants</button>{job.status === "OPEN" && organizationSlug && <><a className="btn secondary" href={"/careers/" + encodeURIComponent(organizationSlug) + "/" + encodeURIComponent(job.id)} target="_blank" rel="noreferrer">Preview public page</a><button className="btn secondary" type="button" onClick={() => { const link = window.location.origin + "/careers/" + encodeURIComponent(organizationSlug) + "/" + encodeURIComponent(job.id); void navigator.clipboard.writeText(link).then(() => setNotice("Public application link copied."), () => setNotice("Copy this link: " + link)); }}>Copy application link</button><button className="btn secondary" type="button" onClick={() => setQrJob(job)}>Job QR code</button></>}</div>
    </article>)}</div>}
    {qrJob && organizationSlug && <div className="recruitment-qr-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setQrJob(null); }}>
      <section className="recruitment-qr-dialog" role="dialog" aria-modal="true" aria-labelledby="recruitment-qr-title">
        <button className="recruitment-qr-close" type="button" onClick={() => setQrJob(null)} aria-label="Close QR code">×</button>
        <span className="demo-tag">SCAN TO APPLY</span>
        <h3 id="recruitment-qr-title">{qrJob.title}</h3>
        <p>Scan with a phone camera to open this exact vacancy and apply. No Nexora account is required.</p>
        <img src={"https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=12&data=" + encodeURIComponent(window.location.origin + "/careers/" + encodeURIComponent(organizationSlug) + "/" + encodeURIComponent(qrJob.id))} alt={"QR code for " + qrJob.title + " application"} />
        <a className="btn secondary" href={"https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=12&data=" + encodeURIComponent(window.location.origin + "/careers/" + encodeURIComponent(organizationSlug) + "/" + encodeURIComponent(qrJob.id))} target="_blank" rel="noreferrer">Open / save QR image</a>
        <button className="btn primary" type="button" onClick={() => { const link = window.location.origin + "/careers/" + encodeURIComponent(organizationSlug) + "/" + encodeURIComponent(qrJob.id); void navigator.clipboard.writeText(link).then(() => setNotice("Vacancy application link copied."), () => setNotice("Application link: " + link)); }}>Copy application link</button>
        <small>Share or print this QR code on posters, notices and job adverts. It contains only the public vacancy link.</small>
      </section>
    </div>}
    <div className="recruitment-toolbar recruitment-applicant-toolbar" id="recruitment-applicants">
      <div><h3>Candidate pipeline</h3><p>Track each applicant from initial review through the final hiring decision.</p></div>
      <div className="recruitment-toolbar-actions"><select aria-label="Filter applicants by job" value={selectedJob} onChange={event => setSelectedJob(event.target.value)}><option value="ALL">All job openings</option>{jobs.map(job => <option key={job.id} value={job.id}>{job.title}</option>)}</select><button className="btn primary" type="button" disabled={openJobs.length === 0} onClick={() => setShowApplicantForm(value => !value)}>{showApplicantForm ? "Close form" : "Add applicant"}</button></div>
    </div>
    {showApplicantForm && <form className="panel simple-panel recruitment-form" onSubmit={createApplicant}>
      <label>Job opening<select required value={applicantJobId} onChange={event => setApplicantJobId(event.target.value)}><option value="">Select an open job</option>{openJobs.map(job => <option key={job.id} value={job.id}>{job.title}</option>)}</select></label>
      <label>Applicant name<input required minLength={2} maxLength={140} value={fullName} onChange={event => setFullName(event.target.value)} placeholder="Full name"/></label>
      <label>Email<input required type="email" maxLength={254} value={email} onChange={event => setEmail(event.target.value)} placeholder="name@example.com"/></label>
      <label>Phone<input maxLength={40} value={phone} onChange={event => setPhone(event.target.value)} placeholder="+254…"/></label>
      <label>Application source<select value={source} onChange={event => setSource(event.target.value)}><option value="DIRECT">Direct</option><option value="REFERRAL">Referral</option><option value="LINKEDIN">LinkedIn</option><option value="JOB_BOARD">Job board</option><option value="CAREER_PAGE">Career page</option><option value="OTHER">Other</option></select></label>
      <label className="recruitment-wide">Resume / portfolio URL<input type="url" maxLength={1000} value={resumeUrl} onChange={event => setResumeUrl(event.target.value)} placeholder="https://…"/></label>
      <label className="recruitment-wide">Recruiter notes<textarea rows={3} maxLength={5000} value={applicantNotes} onChange={event => setApplicantNotes(event.target.value)} placeholder="Initial screening notes and context."/></label>
      <div className="recruitment-form-actions"><button className="btn primary" disabled={saving || !applicantJobId}>{saving ? "Saving…" : "Add to pipeline"}</button></div>
    </form>}
    <div className="panel simple-panel recruitment-table-panel">
      {loading ? <div className="empty">Loading applicants…</div> : <div className="table-scroll"><table><thead><tr><th>APPLICANT</th><th>JOB</th><th>SOURCE</th><th>APPLIED</th><th>STAGE</th><th>DOCUMENTS</th><th>EMPLOYEE</th></tr></thead><tbody>{visibleApplications.map(application => <tr key={application.id}><td><strong>{application.fullName}</strong><small>{application.email}{application.phone ? " · " + application.phone : ""}</small></td><td>{application.job.title}<small>{application.job.department}</small></td><td>{label(application.source)}</td><td>{new Date(application.createdAt).toLocaleDateString()}</td><td>{application.stage === "HIRED" ? <span className="recruitment-job-status open">Hired</span> : <select aria-label={"Hiring stage for " + application.fullName} value={application.stage} onChange={event => void updateApplication(application, event.target.value as Application["stage"])}>{stages.map(stage => <option key={stage} value={stage}>{label(stage)}</option>)}</select>}</td><td>{application.attachments?.length ? <div className="recruitment-document-links">{application.attachments.map((file, index) => <button key={file.fileName + index} type="button" className="recruitment-document-download" onClick={async () => { try { const result = await apiRequest<{ url: string }>("/api/recruitment/applications/" + application.id + "/attachments/" + index + "/download", {}, organizationId); window.open(result.url, "_blank", "noopener,noreferrer"); } catch (error) { setNotice(error instanceof Error ? error.message : "Document could not be downloaded."); } }}>{file.fileName} <small>{(file.sizeBytes / 1024).toFixed(0)} KB</small>{file.scanStatus === "UNSCANNED" && <small className="recruitment-document-warning">Not malware-scanned · handle carefully</small>}</button>)}{application.resumeUrl && <a href={application.resumeUrl} target="_blank" rel="noreferrer">Portfolio link</a>}</div> : application.resumeUrl ? <a href={application.resumeUrl} target="_blank" rel="noreferrer">Open link</a> : "—"}</td><td>{application.employeeId ? <span className="recruitment-job-status open">Created</span> : application.stage === "OFFER" ? <button className="btn secondary" type="button" disabled={saving} onClick={() => void hireApplicant(application)}>Hire & onboard</button> : "—"}</td></tr>)}</tbody></table>{visibleApplications.length === 0 && <div className="empty">No applicants match this filter yet. Add an applicant to begin tracking candidates.</div>}</div>}
    </div>
    <p className="muted-note">Recruitment records are private to this organization. Applicant stages and job changes are recorded in the workspace audit log. Hiring an offered candidate creates their employee record, records the recruitment source and starts an onboarding checklist.</p>
  </section>;
}

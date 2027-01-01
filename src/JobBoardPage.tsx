import { useEffect, useMemo, useState } from "react";
import "./public-careers.css";

const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") || "http://localhost:4000";
type BoardJob = {
  id: string; title: string; department: string; employmentType: string; location: string;
  workArrangement: string; salaryMin: number | null; salaryMax: number | null; salaryCurrency: string;
  description: string; closingDate: string | null; createdAt: string;
  organization: { name: string; slug: string; logoData: string | null; verificationStatus?: string };
};
const pretty = (value: string) => value.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());
const dateValue = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const dateLabel = (value: string) => dateValue(value)?.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) ?? "Date not set";

export default function JobBoardPage() {
  const [jobs, setJobs] = useState<BoardJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [location, setLocation] = useState("all");
  const [type, setType] = useState("all");
  const [sort, setSort] = useState("newest");
  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [trackingToken, setTrackingToken] = useState("");
  const [autoTrackToken, setAutoTrackToken] = useState("");
  const [tracking, setTracking] = useState<{ reference: string; stage: string; submittedAt: string; updatedAt: string; jobTitle: string; organizationName: string } | null>(null);
  const [trackingError, setTrackingError] = useState("");
  const [trackingBusy, setTrackingBusy] = useState(false);

  useEffect(() => {
    try { setSavedIds(JSON.parse(localStorage.getItem("nexora:saved-jobs") || "[]")); } catch { setSavedIds([]); }
    const params = new URLSearchParams(window.location.search);
    const emailToken = params.get("track");
    const savedToken = localStorage.getItem("nexora:application-tracking") || "";
    const initialToken = emailToken || savedToken;
    setTrackingToken(initialToken);
    if (initialToken) setAutoTrackToken(initialToken);
    if (emailToken) {
      localStorage.setItem("nexora:application-tracking", emailToken);
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);

  useEffect(() => {
    if (!autoTrackToken.trim()) return;
    let active = true;
    setTrackingBusy(true); setTrackingError("");
    fetch(API_URL + "/api/public/applications/track?token=" + encodeURIComponent(autoTrackToken.trim()))
      .then(async response => { const result = await response.json(); if (!response.ok) throw new Error(result.message || "Tracking details could not be loaded."); return result; })
      .then(result => { if (active) { setTracking(result.application); localStorage.setItem("nexora:application-tracking", autoTrackToken.trim()); } })
      .catch(reason => { if (active) setTrackingError(reason instanceof Error ? reason.message : "Tracking details could not be loaded."); })
      .finally(() => { if (active) setTrackingBusy(false); });
    return () => { active = false; };
  }, [autoTrackToken]);

  const toggleSaved = (id: string) => setSavedIds(current => {
    const next = current.includes(id) ? current.filter(item => item !== id) : [...current, id];
    localStorage.setItem("nexora:saved-jobs", JSON.stringify(next));
    return next;
  });

  const checkTracking = async () => {
    if (!trackingToken.trim()) return;
    setTrackingBusy(true); setTrackingError(""); setTracking(null);
    try {
      const response = await fetch(API_URL + "/api/public/applications/track?token=" + encodeURIComponent(trackingToken.trim()));
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || "Tracking details could not be loaded.");
      setTracking(result.application);
      localStorage.setItem("nexora:application-tracking", trackingToken.trim());
    } catch (reason) { setTrackingError(reason instanceof Error ? reason.message : "Tracking details could not be loaded."); }
    finally { setTrackingBusy(false); }
  };

  useEffect(() => {
    let active = true;
    fetch(API_URL + "/api/public/jobs")
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.message || "The job board could not be loaded.");
        return result as { jobs: BoardJob[] };
      })
      .then(result => { if (active) setJobs(result.jobs ?? []); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : "The job board could not be loaded."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const locations = useMemo(() => Array.from(new Set(jobs.map(job => job.location.trim()).filter(Boolean))).sort(), [jobs]);
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    const matches = jobs.filter(job => {
      const searchable = [job.title, job.department, job.location, job.organization.name, job.description].join(" ").toLowerCase();
      return (!term || searchable.includes(term)) &&
        (location === "all" || job.location === location) &&
        (type === "all" || job.employmentType === type);
    });
    return matches.sort((a, b) => {
      if (sort === "closing") {
        const aDate = dateValue(a.closingDate || "")?.getTime() ?? Number.MAX_SAFE_INTEGER;
        const bDate = dateValue(b.closingDate || "")?.getTime() ?? Number.MAX_SAFE_INTEGER;
        return aDate - bDate;
      }
      return (dateValue(b.createdAt)?.getTime() ?? 0) - (dateValue(a.createdAt)?.getTime() ?? 0);
    });
  }, [jobs, search, location, type, sort]);

  const organisationCount = useMemo(() => new Set(jobs.map(job => job.organization.slug)).size, [jobs]);
  const clearFilters = () => { setSearch(""); setLocation("all"); setType("all"); setSort("newest"); };
  const hasFilters = Boolean(search.trim()) || location !== "all" || type !== "all";
  const savedJobs = jobs.filter(job => savedIds.includes(job.id));

  return <main className="public-careers-shell job-board-shell">
    <header className="public-careers-header">
      <a className="public-careers-brand" href="/"><span className="public-careers-mark">N</span><span><strong>Nexora</strong><small>Career marketplace</small></span></a>
      <a className="job-board-employer-link" href="/">Hiring with Nexora? <span>Sign in →</span></a>
    </header>

    <section className="job-board-hero">
      <div className="job-board-hero-copy">
        <span className="public-careers-eyebrow">THE NEXORA JOB BOARD</span>
        <h1>Your next opportunity<br/><em>starts here.</em></h1>
        <p>Discover roles from organisations using Nexora. Explore opportunities, find a team that fits and apply directly.</p>
        <div className="job-board-proof">
          <span><strong>{loading ? "—" : jobs.length}</strong><small>Open roles</small></span>
          <i />
          <span><strong>{loading ? "—" : organisationCount}</strong><small>Organisations</small></span>
          <i />
          <span><strong>Free</strong><small>To explore</small></span>
        </div>
      </div>
      <div className="job-board-search-panel">
        <div className="job-board-search-title"><span>Find your fit</span><small>Search open opportunities</small></div>
        <label className="job-board-keyword"><span>Keyword</span><input value={search} onChange={event => setSearch(event.target.value)} placeholder="Job title, skill or organisation" /></label>
        <div className="job-board-filter-row">
          <label><span>Location</span><select value={location} onChange={event => setLocation(event.target.value)}><option value="all">Anywhere</option>{locations.map(item => <option key={item} value={item}>{item}</option>)}</select></label>
          <label><span>Employment</span><select value={type} onChange={event => setType(event.target.value)}><option value="all">All types</option>{["FULL_TIME","PART_TIME","CONTRACT","INTERN","TEMPORARY"].map(item => <option key={item} value={item}>{pretty(item)}</option>)}</select></label>
        </div>
        <p className="job-board-search-hint">Tip: search by role, department or organisation name.</p>
      </div>
    </section>

    <section className="job-board-candidate-tools">
      <div className="job-board-tool-card">
        <div><span className="public-careers-eyebrow">YOUR SHORTLIST</span><h2>Saved opportunities <small>{savedJobs.length}</small></h2><p>Saved on this device, without needing an account.</p></div>
        {savedJobs.length ? <ul>{savedJobs.map(job => <li key={job.id}><a href={"/careers/" + encodeURIComponent(job.organization.slug) + "/" + encodeURIComponent(job.id)}>{job.title}</a><button type="button" onClick={() => toggleSaved(job.id)} aria-label={"Remove saved job " + job.title}>Remove</button></li>)}</ul> : <p className="job-board-tool-empty">Tap “Save” on a role to keep it here.</p>}
      </div>
      <div className="job-board-tool-card">
        <div><span className="public-careers-eyebrow">APPLICATION UPDATES</span><h2>Track an application</h2><p>Use the private tracking token provided after you apply.</p></div>
        <label>Private tracking token<input value={trackingToken} onChange={event => setTrackingToken(event.target.value)} placeholder="Paste your tracking token" /></label>
        <button type="button" disabled={trackingBusy || !trackingToken.trim()} onClick={checkTracking}>{trackingBusy ? "Checking…" : "Check application"}</button>
        {trackingError && <p className="job-board-tracking-error" role="alert">{trackingError}</p>}
        {tracking && <div className="job-board-tracking-result"><strong>{tracking.jobTitle}</strong><span>{tracking.organizationName}</span><b>{pretty(tracking.stage)}</b><small>Reference {tracking.reference} · Updated {dateLabel(tracking.updatedAt)}</small></div>}
      </div>
    </section>

    <section className="job-board-results">
      <div className="job-board-toolbar">
        <div><span className="public-careers-eyebrow job-board-section-kicker">EXPLORE CAREER OPPORTUNITIES</span><h2>Latest opportunities</h2><p>{loading ? "Finding current vacancies…" : error ? "We couldn't retrieve the vacancies." : `Showing ${filtered.length} of ${jobs.length} open ${jobs.length === 1 ? "role" : "roles"}`}</p></div>
        <label className="job-board-sort"><span>Sort by</span><select value={sort} onChange={event => setSort(event.target.value)}><option value="newest">Recently posted</option><option value="closing">Closing soon</option></select></label>
      </div>
      {hasFilters && <div className="job-board-active-filters"><span>Filters applied</span>{search.trim() && <button type="button" onClick={() => setSearch("")}>“{search.trim()}” ×</button>}{location !== "all" && <button type="button" onClick={() => setLocation("all")}>{location} ×</button>}{type !== "all" && <button type="button" onClick={() => setType("all")}>{pretty(type)} ×</button>}<button className="job-board-clear" type="button" onClick={clearFilters}>Clear all</button></div>}
      {loading ? <div className="job-board-state"><span className="job-board-state-mark">N</span><h3>Finding opportunities</h3><p>Loading the latest vacancies from Nexora organisations…</p></div> :
        error ? <div className="public-careers-empty"><h3>Job board unavailable</h3><p>{error}</p><button type="button" onClick={() => window.location.reload()}>Try again</button></div> :
        filtered.length ? <div className="job-board-list">{filtered.map((job, index) => {
          const closing = dateValue(job.closingDate || "");
          const daysLeft = closing ? Math.ceil((closing.getTime() - Date.now()) / 86400000) : null;
          const posted = dateValue(job.createdAt);
          return <article className="job-board-listing" key={job.id}>
            <div className="job-board-listing-brand">{job.organization.logoData ? <img src={job.organization.logoData} alt={job.organization.name + " logo"} /> : <span>{job.organization.name.slice(0,1).toUpperCase()}</span>}</div>
            <div className="job-board-listing-main">
              <div className="job-board-listing-top"><strong>{job.organization.name}</strong>{job.organization.verificationStatus === "VERIFIED" && <span className="job-board-verified">Verified employer</span>}{index < 3 && sort === "newest" && <span className="job-board-new-tag">Recently posted</span>}</div>
              <h3>{job.title}</h3>
              <div className="job-board-meta"><span>{job.department || "General"}</span><i /> <span>{job.location || "Location not specified"}</span><i /> <span>{pretty(job.employmentType)}</span><i /> <span>{pretty(job.workArrangement || "ON_SITE")}</span>{(job.salaryMin != null || job.salaryMax != null) && <><i /><span>{job.salaryMin != null ? job.salaryMin.toLocaleString() : "—"}–{job.salaryMax != null ? job.salaryMax.toLocaleString() : "—"} {job.salaryCurrency || "KES"}</span></>}</div>
              <p className="job-board-description">{job.description.slice(0, 210)}{job.description.length > 210 ? "…" : ""}</p>
              <div className="job-board-listing-foot"><span>{posted ? "Posted " + dateLabel(job.createdAt) : "Open opportunity"}{closing && <><i />{daysLeft !== null && daysLeft <= 5 && daysLeft >= 0 ? <b className="job-board-closing-soon">Closes in {daysLeft === 0 ? "less than a day" : daysLeft + (daysLeft === 1 ? " day" : " days")}</b> : "Closes " + dateLabel(job.closingDate!)}</>}</span></div>
            </div>
            <div className="job-board-listing-action"><button type="button" className={savedIds.includes(job.id) ? "is-saved" : ""} onClick={() => toggleSaved(job.id)}>{savedIds.includes(job.id) ? "Saved ✓" : "Save +"}</button><a href={"/careers/" + encodeURIComponent(job.organization.slug) + "/" + encodeURIComponent(job.id)}>View role <span>→</span></a></div>
          </article>;
        })}</div> : <div className="job-board-state"><span className="job-board-state-mark">⌕</span><h3>{hasFilters ? "No roles match those filters" : "No open roles just yet"}</h3><p>{hasFilters ? "Try broadening your search or clearing one of the filters." : "New opportunities will appear here as organisations publish vacancies."}</p>{hasFilters && <button type="button" onClick={clearFilters}>Clear filters</button>}</div>}
    </section>
    <footer className="public-careers-footer job-board-footer">A shared place to discover opportunities · Powered by <a href="https://nexorastaff.co.ke">Nexora</a></footer>
  </main>;
}

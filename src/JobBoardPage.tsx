import { useEffect, useMemo, useState } from "react";
import "./public-careers.css";

const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, "") || "http://localhost:4000";
type BoardJob = {
  id: string; title: string; department: string; employmentType: string; location: string;
  description: string; closingDate: string | null; createdAt: string;
  organization: { name: string; slug: string; logoData: string | null };
};
const pretty = (value: string) => value.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());

export default function JobBoardPage() {
  const [jobs, setJobs] = useState<BoardJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [location, setLocation] = useState("all");
  const [type, setType] = useState("all");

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
    return jobs.filter(job => {
      const searchable = [job.title, job.department, job.location, job.organization.name, job.description].join(" ").toLowerCase();
      return (!term || searchable.includes(term)) &&
        (location === "all" || job.location === location) &&
        (type === "all" || job.employmentType === type);
    });
  }, [jobs, search, location, type]);

  return <main className="public-careers-shell job-board-shell">
    <header className="public-careers-header">
      <a className="public-careers-brand" href="/"><span className="public-careers-mark">N</span><span><strong>Nexora</strong><small>Job Board</small></span></a>
      <a className="job-board-employer-link" href="/">For employers · Sign in</a>
    </header>
    <section className="job-board-hero">
      <span className="public-careers-eyebrow">NEXORA CAREER OPPORTUNITIES</span>
      <h1>Find work that<br/>moves you forward.</h1>
      <p>Explore open roles from organisations using Nexora. Find the right opportunity and apply directly.</p>
      <div className="job-board-search">
        <label><span>Search roles or organisations</span><input value={search} onChange={event => setSearch(event.target.value)} placeholder="e.g. HR Officer, Finance, organisation…" /></label>
        <label><span>Location</span><select value={location} onChange={event => setLocation(event.target.value)}><option value="all">All locations</option>{locations.map(item => <option key={item} value={item}>{item}</option>)}</select></label>
        <label><span>Employment type</span><select value={type} onChange={event => setType(event.target.value)}><option value="all">All types</option>{["FULL_TIME","PART_TIME","CONTRACT","INTERN","TEMPORARY"].map(item => <option key={item} value={item}>{pretty(item)}</option>)}</select></label>
      </div>
    </section>
    <section className="job-board-results">
      <div className="public-careers-list-heading"><div><h2>Open opportunities</h2><p>{loading ? "Finding current vacancies…" : error ? "Unable to load vacancies" : filtered.length + (filtered.length === 1 ? " position available" : " positions available")}</p></div></div>
      {loading ? <div className="public-careers-empty"><p>Loading current opportunities…</p></div> : error ? <div className="public-careers-empty"><h3>Job board unavailable</h3><p>{error}</p><button type="button" onClick={() => window.location.reload()}>Try again</button></div> : filtered.length ? <div className="public-careers-grid">{filtered.map(job => <article className="public-careers-card job-board-card" key={job.id}>
        <div className="job-board-company">{job.organization.logoData ? <img src={job.organization.logoData} alt="" /> : <span>{job.organization.name.slice(0,1).toUpperCase()}</span>}<strong>{job.organization.name}</strong></div>
        <span className="public-careers-card-tag">{pretty(job.employmentType)}</span>
        <h3>{job.title}</h3>
        <p>{job.department}{job.location ? " · " + job.location : ""}</p>
        <p className="public-careers-card-description">{job.description.slice(0, 170)}{job.description.length > 170 ? "…" : ""}</p>
        {job.closingDate && <small className="job-board-deadline">Closes {new Date(job.closingDate).toLocaleDateString()}</small>}
        <a href={"/careers/" + encodeURIComponent(job.organization.slug) + "/" + encodeURIComponent(job.id)}>View role & apply →</a>
      </article>)}</div> : <div className="public-careers-empty"><h3>No matching vacancies</h3><p>Try a different search or check back as organisations publish new opportunities.</p></div>}
    </section>
    <footer className="public-careers-footer">A shared place to discover opportunities · Powered by <a href="https://nexorastaff.co.ke">Nexora</a></footer>
  </main>;
}

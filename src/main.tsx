import React, { lazy, Suspense, useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import AuthGate from "./AuthGate";
import nexoraLogo from "../logo.jpg";
import "./index.css";

const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "icon" }));
faviconLink.type = "image/webp";
faviconLink.href = "/favicon.jpg";

const appleTouchIconLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]') ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "apple-touch-icon" }));
appleTouchIconLink.href = "/pwa-icon.svg";

const App = lazy(() => import("./App"));
const PlatformPortal = lazy(() => import("./PlatformPortal"));
const PublicCareersPage = lazy(() => import("./PublicCareersPage"));
const JobBoardPage = lazy(() => import("./JobBoardPage"));

function BootScreen() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timeout = window.setTimeout(() => setSlow(true), 15000);
    return () => window.clearTimeout(timeout);
  }, []);
  return (
    <main className="nexora-boot-screen" aria-label="Loading Nexora">
      <div className="nexora-boot-content">
        <div className="nexora-boot-logo-wrap"><img className="nexora-boot-logo" src={nexoraLogo} alt="Nexora" /></div>
        <p className="nexora-boot-slogan">People, moving forward.</p>
        {!slow && <div className="nexora-boot-progress" aria-hidden="true"><span /></div>}
        {slow ? <>
          <p role="status">Nexora is taking longer than expected to load.</p>
          <p>Please check your connection, then reload the page.</p>
          <button type="button" className="auth-submit" onClick={() => window.location.reload()}>Reload Nexora</button>
        </> : <small>Preparing your workspace</small>}
      </div>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={<BootScreen />}>
      {window.location.pathname.startsWith("/platform") ? <PlatformPortal /> : window.location.pathname === "/jobs" || window.location.pathname.startsWith("/jobs/") ? <JobBoardPage /> : window.location.pathname.startsWith("/careers/") ? <PublicCareersPage /> : <AuthGate><App /></AuthGate>}
    </Suspense>
  </React.StrictMode>,
);
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.error("Nexora offline support could not be registered.", error);
    });
  });
}

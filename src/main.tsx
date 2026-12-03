import React, { lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import AuthGate from "./AuthGate";
import "./index.css";

const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "icon" }));
faviconLink.type = "image/svg+xml";
faviconLink.href = "/favicon.svg";

const appleTouchIconLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]') ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "apple-touch-icon" }));
appleTouchIconLink.href = "/favicon.svg";

const App = lazy(() => import("./App"));
const PlatformPortal = lazy(() => import("./PlatformPortal"));

function BootScreen() {
  return (
    <main className="nexora-boot-screen" aria-label="Loading Nexora">
      <div className="nexora-boot-content">
        <div className="nexora-boot-emblem" aria-hidden="true">
          <span>N</span><i /><b />
        </div>
        <div className="nexora-boot-wordmark">NEXORA</div>
        <p>People, moving forward.</p>
        <div className="nexora-boot-progress" aria-hidden="true"><span /></div>
        <small>Preparing your workspace</small>
      </div>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Suspense fallback={<BootScreen />}>
      {window.location.pathname.startsWith("/platform") ? <PlatformPortal /> : <AuthGate><App /></AuthGate>}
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

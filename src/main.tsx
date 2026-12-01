import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import PlatformPortal from "./PlatformPortal";
import AuthGate from "./AuthGate";
import nexoraLogo from "../logo.jpg";
import nexoraFavicon from "../favicon.jpg";
import "./index.css";

const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "icon" }));
faviconLink.type = "image/jpeg";
faviconLink.href = nexoraFavicon;

const appleTouchIconLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]') ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "apple-touch-icon" }));
appleTouchIconLink.href = nexoraLogo;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{window.location.pathname.startsWith("/platform") ? <PlatformPortal /> : <AuthGate><App /></AuthGate>}</React.StrictMode>,
);
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.error("Nexora offline support could not be registered.", error);
    });
  });
}

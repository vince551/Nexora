import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import PlatformPortal from "./PlatformPortal";
import AuthGate from "./AuthGate";
import "./index.css";
const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
if (faviconLink) {
  faviconLink.type = "image/svg+xml";
  faviconLink.href = "/favicon.svg?v=2";
}
const appleTouchIconLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
if (appleTouchIconLink) appleTouchIconLink.href = "/logo.jpg";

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

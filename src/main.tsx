import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import AuthGate from "./AuthGate";
import "./index.css";
import nexoraFavicon from "../favicon.jpg";
import nexoraAppLogo from "../logo.jpg";

const faviconLink = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
if (faviconLink) faviconLink.href = nexoraFavicon;
const appleTouchIconLink = document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]');
if (appleTouchIconLink) appleTouchIconLink.href = nexoraAppLogo;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode><AuthGate><App /></AuthGate></React.StrictMode>,
);
if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.error("Nexora offline support could not be registered.", error);
    });
  });
}

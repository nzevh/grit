import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { App } from "./App.jsx";
import "./theme.css";
import "../style.css";
import "../ui-theme.css";
import "./dashboard.css";

// Mount exactly once. The core retains ownership of high-rate canvas rendering,
// telemetry text, safety state and native input events; React owns composition.
// Do not wrap this root in StrictMode or re-render its engine-owned subtrees.
const root = createRoot(document.getElementById("root"));
flushSync(() => root.render(<App />));

const boot = document.getElementById("bootError");
const watchdog = setTimeout(() => { boot.hidden = false; }, 10000);
import("../script.js").then(() => {
  clearTimeout(watchdog);
  boot.hidden = true;
}).catch(error => {
  clearTimeout(watchdog);
  boot.hidden = false;
  console.error("NEUMA engine initialization failed", error);
});

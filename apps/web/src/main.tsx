import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";

// After a new deploy a page opened before it asks for chunks that no longer exist (their names carry the old hash):
// Vite reports it here, and one reload fetches the new index.html. At most one reload every 10 s, so a chunk that is
// really missing shows its error instead of reloading in a loop.
const RELOADED_AT = "oam.reloaded-for-chunk";
window.addEventListener("vite:preloadError", (event) => {
  const last = Number(sessionStorage.getItem(RELOADED_AT) ?? 0);
  if (Date.now() - last < 10_000) return;
  sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  event.preventDefault();
  window.location.reload();
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element in index.html");

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

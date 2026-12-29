import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { APP_NAME } from "@workbench/domain";
import { App } from "./App";
import "./shell.css";
import "./study.css";
import "./motion.css";

document.title = APP_NAME;

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing root");
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

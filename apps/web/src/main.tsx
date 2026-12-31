import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { APP_NAME } from "@workbench/domain";
import { App } from "./App";

// 样式的先后就是层叠顺序，后面的可以覆盖前面的。
import "./ui/tokens.css";
import "./shell/frame.css";
import "./ui/surfaces.css";
import "./settings/accent.css";
import "./shell/drawer.css";
import "./pages/tree.css";
import "./ui/controls.css";
import "./files/files.css";
import "./shell/search.css";
import "./shell/sidebar.css";
import "./database/table.css";
import "./editor/page.css";
import "./database/views.css";
import "./pages/templates.css";
import "./subjects/subjects.css";
import "./pages/history.css";
import "./files/html-stand.css";
import "./kaoyan/kaoyan.css";
import "./settings/workspace.css";
import "./settings/backup.css";
import "./kaoyan/study.css";
import "./ui/motion.css";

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

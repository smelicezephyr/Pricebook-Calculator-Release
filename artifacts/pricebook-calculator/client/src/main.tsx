import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { installWorkspaceContext } from "@/lib/workspaceContext";

installWorkspaceContext();

createRoot(document.getElementById("root")!).render(<App />);

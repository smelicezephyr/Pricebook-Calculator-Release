import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { installWorkspaceContext } from "@/lib/workspaceContext";
import { purgeObsoleteWithdrawalEntries } from "@/lib/withdrawalRequestId";

installWorkspaceContext();
purgeObsoleteWithdrawalEntries();

createRoot(document.getElementById("root")!).render(<App />);

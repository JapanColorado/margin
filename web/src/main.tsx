import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { initApi, onAnsweredOnline, onReadOnline } from "./api";
import { App } from "./App";
import { updateFromServer } from "./offline/reading";
import { markAnsweredOnline } from "./offline/store";
import { startAutoSync } from "./offline/sync";
import { registerServiceWorker } from "./pwa/register";
import "@fontsource-variable/dm-sans/wght.css";
import "@fontsource-variable/bricolage-grotesque/wght.css";
import "./styles.css";
import "./styles/theme.css";

registerServiceWorker();

void initApi().then(() => {
  // Offline practice: a question answered online is skipped in the batch kept on the device, and
  // what was answered offline is sent whenever the server can be reached.
  onAnsweredOnline((key) => void markAnsweredOnline(key).catch(() => undefined));
  // Offline reading: a kept section read online meanwhile takes the server's view.
  onReadOnline((unit) => void updateFromServer(unit).catch(() => undefined));
  startAutoSync();
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
});

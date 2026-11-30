import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { initApi } from "./api";
import { App } from "./App";
import { registerServiceWorker } from "./pwa/register";
import "@fontsource-variable/dm-sans/wght.css";
import "@fontsource-variable/bricolage-grotesque/wght.css";
import "./styles.css";
import "./styles/theme.css";

registerServiceWorker();

void initApi().then(() => {
  createRoot(document.getElementById("root") as HTMLElement).render(
    <StrictMode>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </StrictMode>,
  );
});

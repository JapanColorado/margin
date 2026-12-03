// Whether the screen is answering from an offline practice batch (src/offline/). The shared
// answer components read this to change what cannot work without the server: free text is
// self-scored for now, there are no learner-model notes, nothing can be reported.
import { createContext, useContext } from "react";

export const OfflineMode = createContext(false);
export const useOfflineMode = (): boolean => useContext(OfflineMode);

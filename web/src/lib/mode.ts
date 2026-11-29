// Whether the screen is running a session from an offline bundle (src/offline/). The shared
// session components read this to change what cannot work without the server: free text is
// self-scored for now, there are no learner-model notes, exact values exist only at the
// default slider settings.
import { createContext, useContext } from "react";

export const OfflineMode = createContext(false);
export const useOfflineMode = (): boolean => useContext(OfflineMode);

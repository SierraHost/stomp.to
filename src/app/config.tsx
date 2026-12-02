import { createContext, useContext } from "react";
import type { Config } from "./api";

/** What GET /api/config said, read once before the editor renders (App.tsx), for every screen that needs it. */
export const ConfigContext = createContext<Config | null>(null);

/** The config App.tsx read, or null outside it. */
export const useConfig = () => useContext(ConfigContext);

/** The host pages live on, as people type a page's address: "stomp.to", so "stomp.to/maya". */
export const useHost = () => useConfig()?.host ?? location.host;

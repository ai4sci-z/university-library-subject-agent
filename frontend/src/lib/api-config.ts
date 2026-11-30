const DEVELOPMENT_API_URL = "http://127.0.0.1:8787/trpc";

// Production must default to the reverse-proxied, same-origin API. This keeps
// deployments functional even when VITE_API_URL is not explicitly injected.
export const API_URL = import.meta.env.VITE_API_URL
  ?? (import.meta.env.PROD ? "/trpc" : DEVELOPMENT_API_URL);

export const API_ORIGIN = API_URL.replace(/\/trpc\/?$/, "");
export const OAUTH_START_URL = `${API_ORIGIN}/auth/oauth/start`;

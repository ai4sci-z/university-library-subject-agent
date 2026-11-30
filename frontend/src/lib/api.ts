import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { AppRouter } from "../../../backend/src/api/root";
import { getStoredToken } from "./auth";
import { API_URL, API_ORIGIN, OAUTH_START_URL } from "./api-config";

export { API_URL, API_ORIGIN, OAUTH_START_URL };
export const IS_DEMO_MODE = import.meta.env.VITE_DEMO_MODE === "true" || window.location.protocol === "file:";

export const api = createTRPCClient<AppRouter>({
  links: [
    httpBatchLink({
      url: API_URL,
      fetch(url, options) {
        return fetch(url, { ...options, credentials: "include" });
      },
      headers() {
        const token = getStoredToken();
        return token ? { authorization: `Bearer ${token}`, "x-local-auth-token": token } : {};
      }
    })
  ]
});

export function canUseApi() {
  return window.location.protocol === "http:" || window.location.protocol === "https:";
}

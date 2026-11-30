import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { router } from "./router";
import { AuthCacheBoundary } from "@/components/common/AuthCacheBoundary";
import "@/styles/globals.css";
import "@/styles/static-prototype.css";
import "@/styles/public-responsive-repairs.css";
import "@/styles/admin-responsive-panels.css";
import "@/styles/responsive-form-dialog.css";
import "@/styles/help-center.css";

const queryClient = new QueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthCacheBoundary />
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>
);

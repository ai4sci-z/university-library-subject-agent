import { useEffect } from "react";
import { Outlet, useLocation } from "react-router";
import { Header } from "./Header";
import { Footer } from "./Footer";
import { useGlobalReveal } from "@/hooks/useGlobalReveal";
import { ScrollToTop } from "@/components/common/ScrollToTop";

export function AppLayout() {
  useGlobalReveal();
  const { pathname } = useLocation();
  const hideFooter = ["/graph", "/login", "/register"].includes(pathname);
  const route = pathname === "/" ? "home" : pathname.split("/").filter(Boolean)[0] || "home";

  useEffect(() => {
    document.body.dataset.route = route;
    return () => {
      delete document.body.dataset.route;
    };
  }, [route]);

  return (
    <>
      <ScrollToTop />
      <Header />
      <main id="app" tabIndex={-1}>
        <Outlet />
      </main>
      {hideFooter ? null : <Footer />}
    </>
  );
}

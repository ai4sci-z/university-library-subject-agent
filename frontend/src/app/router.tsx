import { createBrowserRouter, createHashRouter } from "react-router";
import { AdminLayout } from "@/components/layout/AdminLayout";
import { AppLayout } from "@/components/layout/AppLayout";
import { ExpertLayout } from "@/components/layout/ExpertLayout";
import { AdminRoute, AuthedRoute, ExpertRoute } from "@/components/common/ProtectedRoute";
import { Home } from "@/pages/Home";
import { Resources } from "@/pages/Resources";
import { ResourceDetailPage } from "@/pages/ResourceDetailPage";
import { Chat } from "@/pages/Chat";
import { ChatSourcePage } from "@/pages/ChatSourcePage";
import { AgentTasks } from "@/pages/AgentTasks";
import { ResearchProjects } from "@/pages/ResearchProjects";
import { ResearchWorkspace } from "@/pages/ResearchWorkspace";
import { Journals } from "@/pages/Journals";
import { JournalDetailPage } from "@/pages/JournalDetailPage";
import { Events } from "@/pages/Events";
import { EventDetailPage } from "@/pages/EventDetailPage";
import { Experts } from "@/pages/Experts";
import { ExpertDetailPage } from "@/pages/ExpertDetailPage";
import { Frontier } from "@/pages/Frontier";
import { FrontierDetailPage } from "@/pages/FrontierDetailPage";
import { Graph } from "@/pages/Graph";
import { Help } from "@/pages/Help";
import { About } from "@/pages/About";
import { Privacy } from "@/pages/Privacy";
import { Login } from "@/pages/Login";
import { ForgotPassword } from "@/pages/ForgotPassword";
import { VerifyEmail } from "@/pages/VerifyEmail";
import { ResetPassword } from "@/pages/ResetPassword";
import { VerifyLogin } from "@/pages/VerifyLogin";
import { Terms } from "@/pages/Terms";
import { Profile } from "@/pages/Profile";
import { Register } from "@/pages/Register";
import { Subject } from "@/pages/Subject";
import { AdminAnalytics } from "@/pages/admin/AdminAnalytics";
import { AdminAudit } from "@/pages/admin/AdminAudit";
import { AdminLLMOps } from "@/pages/admin/AdminLLMOps";
import { AdminDashboard } from "@/pages/admin/AdminDashboard";
import { AdminEvents } from "@/pages/admin/AdminEvents";
import { AdminExperts } from "@/pages/admin/AdminExperts";
import { AdminFeedback } from "@/pages/admin/AdminFeedback";
import { AdminFrontier } from "@/pages/admin/AdminFrontier";
import { AdminFriendLinks } from "@/pages/admin/AdminFriendLinks";
import { AdminHelp } from "@/pages/admin/AdminHelp";
import { AdminJournals } from "@/pages/admin/AdminJournals";
import { AdminMetadataImports } from "@/pages/admin/AdminMetadataImports";
import { AdminGraphUpdates } from "@/pages/admin/AdminGraphUpdates";
import { AdminJournalReviews } from "@/pages/admin/AdminJournalReviews";
import { AdminLLM } from "@/pages/admin/AdminLLM";
import { AdminPartners } from "@/pages/admin/AdminPartners";
import { AdminPublications } from "@/pages/admin/AdminPublications";
import { AdminResources } from "@/pages/admin/AdminResources";
import { AdminRoles } from "@/pages/admin/AdminRoles";
import { AdminConsultations } from "@/pages/admin/AdminConsultations";
import { AdminUserCenter } from "@/pages/admin/AdminUserCenter";
import { AdminUsers } from "@/pages/admin/AdminUsers";
import { ExpertConsultations } from "@/pages/expert/ExpertConsultations";
import { ExpertDashboard } from "@/pages/expert/ExpertDashboard";
import { ExpertProfile } from "@/pages/expert/ExpertProfile";

const routes = [
  {
    path: "/",
    element: <AppLayout />,
    children: [
      { index: true, element: <Home /> },
      { path: "resources", element: <Resources /> },
      { path: "resources/:id", element: <ResourceDetailPage /> },
      { path: "chat", element: <Chat /> },
      { path: "chat/sources/:sourceId", element: <AuthedRoute><ChatSourcePage /></AuthedRoute> },
      { path: "agent", element: <AuthedRoute><AgentTasks /></AuthedRoute> },
      { path: "research", element: <AuthedRoute><ResearchProjects /></AuthedRoute> },
      { path: "research/:projectId", element: <AuthedRoute><ResearchWorkspace /></AuthedRoute> },
      { path: "journals", element: <Journals /> },
      { path: "journals/:id", element: <JournalDetailPage /> },
      { path: "events", element: <Events /> },
      { path: "events/:id", element: <EventDetailPage /> },
      { path: "frontier", element: <Frontier /> },
      { path: "frontier/:id", element: <FrontierDetailPage /> },
      { path: "graph", element: <Graph /> },
      { path: "experts", element: <Experts /> },
      { path: "experts/:id", element: <ExpertDetailPage /> },
      { path: "subject/:subjectId", element: <Subject /> },
      { path: "help", element: <Help /> },
      { path: "about", element: <About /> },
      { path: "privacy", element: <Privacy /> },
      { path: "login", element: <Login /> },
      { path: "forgot-password", element: <ForgotPassword /> },
      { path: "verify-email", element: <VerifyEmail /> },
      { path: "reset-password", element: <ResetPassword /> },
      { path: "verify-login", element: <VerifyLogin /> },
      { path: "terms", element: <Terms /> },
      { path: "register", element: <Register /> },
      {
        path: "profile",
        element: (
          <AuthedRoute>
            <Profile />
          </AuthedRoute>
        )
      }
    ]
  },
  {
    path: "/expert",
    element: (
      <ExpertRoute>
        <ExpertLayout />
      </ExpertRoute>
    ),
    children: [
      { index: true, element: <ExpertDashboard /> },
      { path: "consultations", element: <ExpertConsultations /> },
      { path: "profile", element: <ExpertProfile /> }
    ]
  },
  {
    path: "/admin",
    element: (
      <AdminRoute>
        <AdminLayout />
      </AdminRoute>
    ),
    children: [
      { index: true, element: <AdminDashboard /> },
      { path: "resources", element: <AdminResources /> },
      { path: "journals", element: <AdminJournals /> },
      { path: "metadata-imports", element: <AdminMetadataImports /> },
      { path: "graph-updates", element: <AdminGraphUpdates /> },
      { path: "journal-reviews", element: <AdminJournalReviews /> },
      { path: "events", element: <AdminEvents /> },
      { path: "frontier", element: <AdminFrontier /> },
      { path: "experts", element: <AdminExperts /> },
      { path: "consultations", element: <AdminConsultations /> },
      { path: "users", element: <AdminUsers /> },
      { path: "roles", element: <AdminRoles /> },
      { path: "user-center", element: <AdminUserCenter /> },
      { path: "publications", element: <AdminPublications /> },
      { path: "feedback", element: <AdminFeedback /> },
      { path: "partners", element: <AdminPartners /> },
      { path: "friend-links", element: <AdminFriendLinks /> },
      { path: "help", element: <AdminHelp /> },
      { path: "analytics", element: <AdminAnalytics /> },
      { path: "audit", element: <AdminAudit /> },
      { path: "llm-ops", element: <AdminLLMOps /> },
      { path: "llm", element: <AdminLLM /> }
    ]
  }
];

// 单文件预览通过 file:// 打开时只有哈希路由可用；正式开发与部署环境使用标准路径路由，
// 与 Nginx 的 SPA 回退和文稿列出的路径清单保持一致。
const useHashRouting = typeof window !== "undefined" && window.location.protocol === "file:";
if (!useHashRouting && window.location.hash.startsWith("#/")) {
  window.history.replaceState(null, "", window.location.hash.slice(1) + window.location.search);
}
export const router = useHashRouting ? createHashRouter(routes) : createBrowserRouter(routes);

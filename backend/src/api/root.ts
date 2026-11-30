import { router } from "../trpc.js";
import { authRouter } from "./auth.js";
import { analyticsRouter } from "./analytics.js";
import { auditRouter } from "./audit.js";
import { chatRouter } from "./chat.js";
import { consultationsRouter } from "./consultations.js";
import { databasesRouter } from "./databases.js";
import { eventsRouter } from "./events.js";
import { expertApplicationsRouter } from "./expert-applications.js";
import { expertsRouter } from "./experts.js";
import { faqsRouter } from "./faqs.js";
import { feedbackRouter } from "./feedback.js";
import { browseRouter } from "./browse.js";
import { favoritesRouter } from "./favorites.js";
import { friendLinksRouter } from "./friend-links.js";
import { frontierRouter } from "./frontier.js";
import { graphRouter } from "./graph.js";
import { localAuthRouter } from "./local-auth.js";
import { journalReviewsRouter } from "./journal-reviews.js";
import { notificationsRouter } from "./notifications.js";
import { partnersRouter } from "./partners.js";
import { publicationsRouter } from "./publications.js";
import { registrationsRouter } from "./registrations.js";
import { reportsRouter } from "./reports.js";
import { resourcesRouter } from "./resources.js";
import { reviewsRouter } from "./reviews.js";
import { settingsRouter } from "./settings.js";
import { agentRunsRouter } from "./agent-runs.js";
import { researchProjectsRouter } from "./research-projects.js";
import { researchSourcesRouter } from "./research-sources.js";
import { researchManuscriptsRouter } from "./research-manuscripts.js";
import { researchClaimsRouter } from "./research-claims.js";
import { researchProposalsRouter } from "./research-proposals.js";
import { researchDraftsRouter } from "./research-drafts.js";
import { researchCorporaRouter } from "./research-corpora.js";
import { researchPlansRouter } from "./research-plans.js";
import { researchSummariesRouter } from "./research-summaries.js";
import { researchContextPacketsRouter } from "./research-context-packets.js";
import { researchWordArtifactsRouter } from "./research-word-artifacts.js";
import { researchImagesRouter } from "./research-images.js";
import { researchCodeArtifactsRouter } from "./research-code-artifacts.js";
import { researchRevisionsRouter } from "./research-revisions.js";
import { researchEvalsRouter } from "./research-evals.js";
import { annotationsRouter } from "./annotations.js";
import { statsRouter } from "./stats.js";
import { runtimeExportRouter } from "./runtime-export.js";
import { metadataImportsRouter } from "./metadata-imports.js";
import { graphUpdatesRouter } from "./graph-updates.js";

export const appRouter = router({
  graphUpdates: graphUpdatesRouter,
  metadataImports: metadataImportsRouter,
  agentRuns: agentRunsRouter,
  researchProjects: researchProjectsRouter,
  researchSources: researchSourcesRouter,
  researchManuscripts: researchManuscriptsRouter,
  researchClaims: researchClaimsRouter,
  researchProposals: researchProposalsRouter,
  researchDrafts: researchDraftsRouter,
  researchCorpora: researchCorporaRouter,
  researchPlans: researchPlansRouter,
  researchSummaries: researchSummariesRouter,
  researchContextPackets: researchContextPacketsRouter,
  researchWordArtifacts: researchWordArtifactsRouter,
  researchImages: researchImagesRouter,
  researchCodeArtifacts: researchCodeArtifactsRouter,
  researchRevisions: researchRevisionsRouter,
  researchEvals: researchEvalsRouter,
  analytics: analyticsRouter,
  audit: auditRouter,
  auth: authRouter,
  localAuth: localAuthRouter,
  publications: publicationsRouter,
  resources: resourcesRouter,
  experts: expertsRouter,
  events: eventsRouter,
  frontier: frontierRouter,
  graph: graphRouter,
  databases: databasesRouter,
  faqs: faqsRouter,
  feedback: feedbackRouter,
  browse: browseRouter,
  favorites: favoritesRouter,
  reviews: reviewsRouter,
  journalReviews: journalReviewsRouter,
  reports: reportsRouter,
  partners: partnersRouter,
  friendLinks: friendLinksRouter,
  chat: chatRouter,
  consultations: consultationsRouter,
  registrations: registrationsRouter,
  expertApplications: expertApplicationsRouter,
  notifications: notificationsRouter,
  settings: settingsRouter,
  annotations: annotationsRouter,
  stats: statsRouter,
  runtimeExport: runtimeExportRouter
});

export type AppRouter = typeof appRouter;

export class ResearchPlanContentUnavailableError extends Error {
  constructor() {
    super("Research plan derived content is unavailable");
    this.name = "ResearchPlanContentUnavailableError";
  }
}

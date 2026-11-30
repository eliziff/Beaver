import { a2ajLegalSourceProvider } from "./legalSources/a2aj";
import { courtlistenerLegalSourceProvider } from "./legalSources/courtlistener";
import { foreignCaseProviders } from "./legalSources/foreign";
import { journalLegalSourceProvider } from "./legalSources/journal";
import { hansardLegalSourceProvider } from "./a2ajHansard";
import { createLegalSourceRegistry } from "./legalSources";

/** Shared registry of read-only legal source providers (without server library attachment queueing). */
export const legalSourceProviders = createLegalSourceRegistry<unknown>([
  a2ajLegalSourceProvider,
  courtlistenerLegalSourceProvider,
  ...Object.values(foreignCaseProviders),
  journalLegalSourceProvider,
  hansardLegalSourceProvider,
]);

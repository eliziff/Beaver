/** Full Authorities + Verifier runtime operations for Beaver routes and tests. */
import { assertAuthoritiesBuildUploadSize, createAuthoritiesBookOperations } from "./authoritiesBookOperations";
import { bookSourceServices } from "./authoritiesBook";
import type { OperationsOptions } from "./authoritiesSourceOperations";
import { createAuthoritiesVerifierOperations } from "./authoritiesVerifierOperations";
import { downloadProviderOriginalPdf } from "./providerPdfLibraryBridge";

export { assertAuthoritiesBuildUploadSize, createAuthoritiesBookOperations };

export function createAuthoritiesOperations(options: OperationsOptions = {}) {
  const withBookServices: OperationsOptions = {
    ...options,
    services: { ...bookSourceServices, download: downloadProviderOriginalPdf, ...options.services },
  };
  return {
    ...createAuthoritiesVerifierOperations(options),
    ...createAuthoritiesBookOperations(withBookServices),
  };
}

// @vitest-environment node

import { describe, expect, it } from "vitest";
import type { AuthoritiesProduct } from "./types";
import { activeStep, nextViewedStep, previewEdit, type Step, type ViewedStep } from "./workspaceHelpers";

function sampleProduct(stage: Step = "citations"): AuthoritiesProduct {
  const unitText = "See R v Grant, 2009 SCC 32 at para 45.";
  return {
    id: "draft-1",
    kind: "authorities",
    title: "Test Brief",
    projectId: null,
    revision: 1,
    outputs: {},
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    state: {
      stage,
      import: { kind: "document", fileType: "pdf", bindingRole: "brief", filename: "brief.pdf", sourceSha256: "a".repeat(64) },
      bindings: {},
      cover: {},
      units: [{ id: "u1", kind: "paragraph", ordinal: 0, footnoteId: null, footnoteRefs: [], text: unitText, pageNumbers: [1], occurrenceIds: ["occ-1"] }],
      occurrences: {
        "occ-1": {
          id: "occ-1",
          unitId: "u1",
          kind: "case",
          start: 4,
          end: 29,
          text: unitText.slice(4, 29),
          authoritySpan: { start: 4, end: 29, text: unitText.slice(4, 29) },
          coreSpan: { start: 16, end: 29, text: unitText.slice(16, 29) },
          citation: "2009 SCC 32",
          authorityId: "auth-1",
          reference: null,
          pinpoints: [],
          pinpointSpan: null,
          evidenceIds: [],
          sourceTextSha256: "b".repeat(64),
          localOrdinal: 4,
          reviewed: true,
        },
      },
      authorities: {
        "auth-1": {
          id: "auth-1",
          key: "2009 scc 32",
          kind: "case",
          citation: "2009 SCC 32",
          name: "R v Grant",
          displayName: null,
          excluded: false,
          evidenceIds: [],
          locators: [],
          sourceIdentity: null,
          source: { kind: "unresolved" },
        },
      },
      authorityOrder: ["auth-1"],
      bookParts: {},
      outputMode: "book",
      insertIntoDocument: false,
      settings: {
        profileId: "general",
        sourceMode: "public-online",
        includeIndex: true,
        includeBrief: true,
        tabFormat: "numbered",
        citationSuffix: "tab",
        passageMarking: "margin",
        scannedPdfPolicy: "ask",
        highlightPdfText: true,
        linkCitations: true,
        includeHyperlinks: true,
        keepMissingAuthoritiesInIndex: true,
        finalPdf: false,
      },
    } as AuthoritiesProduct["state"],
  };
}

describe("Authorities workspace helpers", () => {
  it("clears stale viewedStep on stage regression so Next from Citations reaches Sources", () => {
    const onSources = sampleProduct("sources");
    // User clicked Citations tab while draft stage was still sources.
    let viewed: ViewedStep | undefined = { key: "draft-1:sources", value: "citations" };
    expect(activeStep(onSources, viewed)).toBe("citations");

    // Deleting an occurrence moves backend draft stage back to citations.
    const onCitations = sampleProduct("citations");
    viewed = nextViewedStep(viewed, onSources, onCitations, false);
    expect(viewed).toBeUndefined();
    expect(activeStep(onCitations, viewed)).toBe("citations");

    // Clicking Next sets backend draft stage back to sources; it must not revert to stale "citations".
    viewed = nextViewedStep(viewed, onCitations, onSources, false);
    expect(activeStep(onSources, viewed)).toBe("sources");
  });

  it("preserves viewedStep when advancing sets the target stage before adopt lands", () => {
    const onSources = sampleProduct("sources");
    const onHighlights = sampleProduct("highlights");
    const viewed: ViewedStep = { key: "draft-1:sources", value: "highlights" };
    const kept = nextViewedStep(viewed, onSources, onHighlights, false);
    // Advance keys viewedStep by the prior reached key ("draft-1:sources"), so moving to highlights clears the override
    // cleanly without blocking activeStep from showing highlights.
    expect(kept).toBeUndefined();
    expect(activeStep(onHighlights, kept)).toBe("highlights");

    // If a transition helper stored the new target key directly, nextViewedStep keeps it intact.
    const targetKeyed: ViewedStep = { key: "draft-1:highlights", value: "highlights" };
    expect(nextViewedStep(targetKeyed, onSources, onHighlights, false)).toEqual(targetKeyed);
  });

  it("previews switch toggles and pinpoint edits synchronously", () => {
    const base = sampleProduct("citations");

    const toggled = previewEdit(base, { type: "set-document-output", enabled: true });
    expect(toggled?.state.insertIntoDocument).toBe(true);

    const mode = previewEdit(base, { type: "set-output-mode", outputMode: "both" });
    expect(mode?.state.outputMode).toBe("both");

    const settings = previewEdit(base, { type: "set-settings", settings: { finalPdf: true } });
    expect(settings?.state.settings.finalPdf).toBe(true);
    expect(previewEdit(base, { type: "set-settings", settings: { sourceMode: "manual-originals" } })).toBeNull();

    const pinned = previewEdit(base, {
      type: "set-pinpoints",
      occurrenceId: "occ-1",
      pinpoints: [{ start: 30, end: 37, kind: "paragraph" }],
    });
    expect(pinned?.state.occurrences["occ-1"].pinpoints).toEqual([
      { kind: "paragraph", text: "para 45", start: 30, end: 37 },
    ]);
    expect(pinned?.state.occurrences["occ-1"].pinpointSpan).toEqual({
      start: 30,
      end: 37,
      text: "para 45",
    });

    const removed = previewEdit(pinned!, { type: "remove-occurrence", occurrenceId: "occ-1" });
    expect(removed?.state.occurrences["occ-1"]).toBeUndefined();
    expect(removed?.state.units[0].occurrenceIds).toEqual([]);

    const restored = previewEdit(removed!, { type: "restore-occurrence", occurrenceId: "occ-1" });
    expect(restored?.state.occurrences["occ-1"].pinpoints).toHaveLength(1);
    expect(restored?.state.units[0].occurrenceIds).toEqual(["occ-1"]);
  });
});

import { describe, expect, it } from "vitest";
import { attachAuthoritySource, authoritiesInputPlan,
  type AttachedAuthoritySource, type AuthoritySourceDecision } from "mike/shared/authorities-sources.mjs";
import { canliiCasePage, canliiCasePdfUrl, createAuthoritiesDraft } from "mike/shared/authorities-draft.mjs";
import { canliiHandoffs, lookUpAuthorities } from "./authoritiesSources";

const source = (role: string, language: AttachedAuthoritySource["language"] = "en") => ({
  bindingRole: role, filename: `${role}.pdf`, sourceSha256: "a".repeat(64), sourceUrl: null,
  origin: "manual" as const, language,
});
const authority = (sources: AttachedAuthoritySource[], excluded = false) => ({
  excluded, source: { kind: "attached", sources } as AuthoritySourceDecision,
});
function draft() {
  return {
    import: { kind: "document" as const, bindingRole: "source", fileType: "pdf" as "pdf" | "docx" },
    bindings: Object.fromEntries(["en", "fr", "excluded", "cover", "source"].map(role =>
      [role, { handleId: role }])),
    authorities: { included: authority([source("en"), source("fr", "fr")]),
      excluded: authority([source("excluded")], true) },
    bookParts: { cover: source("cover"), index: null },
    outputMode: "both" as "table" | "book" | "both", insertIntoDocument: false,
    stage: "build" as "citations" | "sources" | "highlights" | "build",
  };
}

describe("shared Authorities attachment rules", () => {
  

  

  it.each(["authority", "book", "import"])("does not delete a discarded binding still used by another %s", (consumer) => {
    const state = draft();
    if (consumer === "authority") state.authorities.excluded = authority([source("en")], true);
    if (consumer === "book") state.bookParts.cover = source("en");
    if (consumer === "import") state.import.bindingRole = "en";
    attachAuthoritySource(state, state.authorities.included, source("bilingual", "bilingual"), { handleId: "bi" });
    expect(state.bindings.en).toEqual({ handleId: "en" });
    expect(state.bindings.fr).toBeUndefined();
  });
});

describe("shared Authorities input planning", () => {
  it.each(["book", "both"] as const)("selects included authority and book bytes for %s without losing excluded references", (mode) => {
    const state = draft(); state.outputMode = mode;
    const plan = authoritiesInputPlan(state);
    expect([...plan.byteRoles]).toEqual(["en", "fr", "cover"]);
    expect([...plan.bookRoles]).toEqual(["en", "fr"]);
    expect(plan.authoritySources.map(({ source }) => source.bindingRole)).toEqual(["en", "fr", "excluded"]);
    expect(plan.bookPdfs).toEqual([source("cover")]);
  });

  it.each([
    [false, "pdf", true, []],
    [true, "docx", true, ["source"]],
    [true, "pdf", false, ["source"]],
    [true, "pdf", true, ["en", "fr", "source"]],
  ] as const)("plans table bytes for insertion=%s, %s, filing requirement=%s", (insert, fileType, required, roles) => {
    const state = draft(); state.outputMode = "table"; state.insertIntoDocument = insert;
    state.import.fileType = fileType;
    const plan = authoritiesInputPlan(state, { unlinkedPdfTableSources: required });
    expect([...plan.byteRoles]).toEqual(roles);
    expect(plan.bookRoles.size).toBe(0);
    expect(plan.bookPdfs).toEqual([]);
    expect(plan.authoritySources).toHaveLength(3);
  });

  it("deduplicates uploads without dropping authority references from the verification plan", () => {
    const state = draft();
    state.authorities.excluded = authority([source("en")]);
    const plan = authoritiesInputPlan(state);
    expect([...plan.byteRoles]).toEqual(["en", "fr", "cover"]);
    expect(plan.authoritySources).toHaveLength(3);
  });
});

describe("Authorities CanLII PDF links", () => {
  it("always emits .pdf for EN/FR CanLII case pages and never .html while leaving legislation and other hosts untouched", () => {
    const enCase = "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html";
    const frCase = "https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.html";
    const canliiLaw = "https://www.canlii.org/en/ca/laws/stat/rsc-1985-c-c-46/latest/rsc-1985-c-c-46.html";
    const bailii = "https://www.bailii.org/uk/cases/UKSC/2014/1.html";

    expect(canliiCasePdfUrl(enCase)).toBe("https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.pdf");
    expect(canliiCasePdfUrl(frCase)).toBe("https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.pdf");
    expect(canliiCasePdfUrl(canliiLaw)).toBe(canliiLaw);
    expect(canliiCasePdfUrl(bailii)).toBe(bailii);

    const auth = {
      canlii: [{ en: enCase, fr: frCase, legislation: false }],
      sourceIdentity: null,
    };
    expect(canliiCasePage(auth, "en")).toBe("https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.pdf");
    expect(canliiCasePage(auth, "fr")).toBe("https://www.canlii.org/fr/ca/csc/doc/2014/2014csc71/2014csc71.pdf");
    expect(canliiCasePage({ canlii: [], sourceIdentity: { canliiUrl: enCase } })).toBe(
      "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.pdf",
    );
  });

  it("produces .pdf pending-canlii handoffs even when source.canliiUrl is .html", () => {
    const initial = createAuthoritiesDraft({ kind: "manual" });
    const id = "3:neutral:2014:scc:71";
    initial.authorityOrder.push(id);
    initial.authorities[id] = {
      id,
      key: id,
      kind: "case",
      citation: "Bhasin v Hrynew, 2014 SCC 71",
      name: "Bhasin v Hrynew",
      displayName: null,
      excluded: false,
      evidenceIds: [],
      locators: [],
      canlii: [{ en: "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html", legislation: false }],
      sourceIdentity: {
        provider: "a2aj",
        stableSourceId: "a2aj:2014scc71",
        sourceSha256: "b".repeat(64),
        version: null,
        externalUrl: null,
        canliiUrl: "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html",
      },
      source: { kind: "unresolved" },
      userAdded: false,
    };
    const lookups: Awaited<ReturnType<typeof lookUpAuthorities>> = {
      editor: {
        draft: initial,
        apply(action) {
          if (action.type === "begin-canlii-handoff") {
            initial.authorities[action.authorityId].source = {
              kind: "pending-canlii",
              authorityKey: initial.authorities[action.authorityId].key,
              pageUrl: action.pageUrl,
            };
          }
        },
        result: () => initial,
        taken: () => [],
      },
      draft: initial,
      retrying: undefined,
      resolvedSources: new Map([[
        "a2aj:2014scc71",
        {
          provider: "a2aj",
          canliiUrl: "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.html",
          language: "en" as const,
        } as unknown as NonNullable<Awaited<ReturnType<typeof lookUpAuthorities>>["resolvedSources"] extends Map<string, infer V> ? V : never>,
      ]]),
    };
    canliiHandoffs(lookups, new Set());
    expect(initial.authorities[id].source).toEqual({
      kind: "pending-canlii",
      authorityKey: id,
      pageUrl: "https://www.canlii.org/en/ca/scc/doc/2014/2014scc71/2014scc71.pdf",
    });
  });
});

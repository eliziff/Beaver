import { attachAuthoritySource, attachedAuthoritySources, removeUnusedBinding, replaceSource } from "mike/shared/authorities-sources.mjs";
import { courtCover } from "mike/shared/authorities-cover.mjs";
import { authorityProcedure } from "mike/shared/authorities-order.mjs";
import {
  AuthoritiesDomainError,
  authoritiesProfile,
  isObservedSourceUrl,
  type AuthoritiesAction,
  type AuthoritiesBuildSettings,
  type AuthoritiesDraft,
  type AuthoritiesSettings,
} from "./authoritiesDomain";
import {
  authorityFromSeed,
  clearAutomaticSources,
  dismiss,
  ignoredOccurrenceKey,
  ingestLedger,
  refresh,
  replaceOccurrences,
  requireRecord,
  resolveAuthority,
  unattached,
} from "./authoritiesLedger";

const setOptional = <T extends object, K extends keyof T>(target: T, key: K, value: T[K] | null | undefined) => {
  if (value !== null && value !== undefined && value !== "") target[key] = structuredClone(value);
  else delete target[key];
};
const insertOccurrence = (draft: AuthoritiesDraft, unit: AuthoritiesDraft["units"][number], item: AuthoritiesDraft["occurrences"][string]) => {
  const after = unit.occurrenceIds.findIndex((id) => draft.occurrences[id]?.start >= item.end);
  draft.occurrences[item.id] = item;
  unit.occurrenceIds.splice(after < 0 ? unit.occurrenceIds.length : after, 0, item.id);
};

export function applyAuthoritiesAction(draft: AuthoritiesDraft, action: AuthoritiesAction) {
  switch (action.type) {
    case "ingest-ledger": ingestLedger(draft, action.ledger); break;
    case "add-seed": {
      const authority = authorityFromSeed(action.seed);
      if (draft.authorities[authority.id]) throw new AuthoritiesDomainError("Authority already exists.");
      draft.authorities[authority.id] = authority;
      draft.authorityOrder.push(authority.id);
      break;
    }
    case "add-authority": {
      if (draft.authorities[action.authority.id]) throw new AuthoritiesDomainError("Authority already exists.");
      draft.authorities[action.authority.id] = structuredClone(action.authority);
      draft.authorityOrder.push(action.authority.id);
      break;
    }
    case "set-stage":
      draft.stage = action.stage;
      break;
    case "move-authority": {
      // A move is made in the order the user sees, and from then on that order is theirs: the
      // book's order is written down, and kept as arranged, where the court leaves it free.
      draft.authorityOrder = authorityProcedure(draft).map(({ id }) => id);
      if (!authoritiesProfile(draft.settings.profileId).locked?.settings?.tableOrder)
        draft.settings.tableOrder = "custom";
      const from = draft.authorityOrder.indexOf(action.authorityId);
      if (from < 0 || action.toIndex >= draft.authorityOrder.length)
        throw new AuthoritiesDomainError("Choose an existing authority slot.");
      draft.authorityOrder.splice(from, 1);
      draft.authorityOrder.splice(action.toIndex, 0, action.authorityId);
      break;
    }
    case "remove-authority":
      if (Object.values(draft.occurrences).some(({ authorityId }) => authorityId === action.authorityId)) {
        throw new AuthoritiesDomainError("Relink occurrences before removing their authority.");
      }
      {
        const removed = requireRecord(draft.authorities, action.authorityId, "authority");
        delete draft.authorities[action.authorityId];
        draft.authorityOrder = draft.authorityOrder.filter((id) => id !== action.authorityId);
        attachedAuthoritySources(removed.source).forEach(({ bindingRole }) =>
          removeUnusedBinding(draft, bindingRole));
      }
      break;
    case "exclude-authority":
      requireRecord(draft.authorities, action.authorityId, "authority").excluded = action.excluded;
      break;
    case "set-authority-excerpt":
      requireRecord(draft.authorities, action.authorityId, "authority").excerpt = action.excerpt;
      break;
    case "set-annotations": {
      const seen = new Set<string>();
      for (const entry of action.entries) {
        const authority = requireRecord(draft.authorities, entry.authorityId, "authority");
        const source = attachedAuthoritySources(authority.source).find(item => item.bindingRole === entry.bindingRole);
        const key = `${entry.authorityId}\0${entry.bindingRole}`;
        if (!source || seen.has(key)) throw new AuthoritiesDomainError("Annotation source is no longer attached.");
        seen.add(key);
        if (entry.annotations.sourceSha256 !== source.sourceSha256)
          throw new AuthoritiesDomainError("This PDF changed. Reopen it before saving highlights.");
        authority.annotations = { ...authority.annotations, [source.bindingRole]: entry.annotations };
      }
      break;
    }
    case "set-highlight-exclusion": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      const { kind, label } = action.locator;
      const key = `${kind}\0${label}`;
      const current = authority.highlightExclusions ?? [];
      const filtered = current.filter((item) => `${item.kind}\0${item.label}` !== key);
      if (action.excluded) filtered.push({ kind, label });
      if (filtered.length) authority.highlightExclusions = filtered
        .sort((left, right) => left.kind.localeCompare(right.kind) ||
          left.label.localeCompare(right.label));
      else delete authority.highlightExclusions;
      break;
    }
    case "edit-authority": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      if (draft.import.kind !== "manual" && !authority.userAdded) {
        throw new AuthoritiesDomainError("Only a manual authority can be edited directly.");
      }
      const citation = action.citation.trim();
      if (citation !== authority.citation) {
        delete authority.sourceVerificationUrl; delete authority.sourceDownloadFailure;
        delete authority.sourceLookupFailure;
      }
      if (authority.source.kind === "pending-canlii" && citation !== authority.citation)
        replaceSource(draft, authority, unattached(authority));
      authority.kind = action.kind;
      authority.citation = citation;
      authority.name = action.name?.trim() || null;
      authority.displayName = null;
      break;
    }
    // A citation A2AJ holds another case at: the case the brief names is meant, its citation taken and
    // its source looked up afresh, or the citation is right and the authority takes that case's name.
    case "use-named-case":
    case "keep-cited-case": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      const cited = authority.citedCase;
      if (!cited) throw new AuthoritiesDomainError("This authority's citation names no other case.");
      if (action.type === "use-named-case") {
        const named = cited.named;
        if (!named) throw new AuthoritiesDomainError("No case was found for the name the brief gives.");
        authority.citation = named.citation;
        authority.sourceIdentity = null;
        if (authority.source.kind !== "attached") replaceSource(draft, authority, { kind: "unresolved" });
        delete authority.sourceVerificationUrl; delete authority.sourceDownloadFailure;
      } else authority.name = cited.name;
      delete authority.sourceLookupFailure; delete authority.citedCase;
      break;
    }
    case "rename-authority":
      requireRecord(draft.authorities, action.authorityId, "authority").displayName =
        action.displayName?.trim() || null;
      break;
    case "set-authority-tab-label":
      setOptional(requireRecord(draft.authorities, action.authorityId, "authority"), "tabLabel", action.label?.trim());
      break;
    case "set-authority-link": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority"), url = action.url?.trim() || null;
      if (url !== null && !isObservedSourceUrl(url)) throw new AuthoritiesDomainError("A source link must be a web address.");
      setOptional(authority, "sourceUrl", url);
      break;
    }
    case "add-occurrence": {
      const item = structuredClone(action.occurrence);
      const unit = draft.units.find(({ id }) => id === item.unitId);
      if (!unit) throw new AuthoritiesDomainError(`Unknown unit: ${item.unitId}`);
      if (draft.occurrences[item.id]) throw new AuthoritiesDomainError("This citation is already on the review list.");
      if (item.start < 0 || item.end <= item.start || item.end > unit.text.length ||
          unit.occurrenceIds.some((id) => draft.occurrences[id] &&
            item.start < draft.occurrences[id].end && draft.occurrences[id].start < item.end)) {
        throw new AuthoritiesDomainError("A new citation must cover free text inside its review unit.");
      }
      insertOccurrence(draft, unit, item);
      break;
    }
    case "split-occurrence":
      replaceOccurrences(draft, [action.occurrenceId], action.replacements); break;
    case "merge-occurrences": {
      const items = action.occurrenceIds.map((id) =>
        requireRecord(draft.occurrences, id, "occurrence"));
      if (action.replacement.start !== items[0].start ||
          action.replacement.end !== items[1].end) {
        throw new AuthoritiesDomainError("Merged occurrence must cover both original spans.");
      }
      replaceOccurrences(draft, action.occurrenceIds, [action.replacement]); break;
    }
    case "replace-occurrences": {
      const unit = draft.units.find(({ id }) =>
        id === requireRecord(draft.occurrences, action.occurrenceIds[0] ?? "", "occurrence").unitId)!;
      const ids = [...new Set(action.occurrenceIds)].sort((left, right) =>
        unit.occurrenceIds.indexOf(left) - unit.occurrenceIds.indexOf(right));
      replaceOccurrences(draft, ids, [...action.replacements].sort((left, right) =>
        left.start - right.start), true);
      break;
    }
    case "remove-occurrence": {
      const occurrence = requireRecord(draft.occurrences, action.occurrenceId, "occurrence");
      draft.discrepancyDecisions[ignoredOccurrenceKey(occurrence)] = "ignore";
      dismiss(draft, occurrence);
      replaceOccurrences(draft, [action.occurrenceId], []);
      break;
    }
    case "restore-occurrence": {
      const saved = draft.dismissedOccurrences?.[action.occurrenceId];
      if (!saved) throw new AuthoritiesDomainError("This citation cannot be restored.");
      const item = structuredClone(saved.occurrence);
      const unit = draft.units.find(({ id }) => id === item.unitId);
      // Offsets only mean the same words while the text around them is unchanged.
      if (!unit || unit.occurrenceIds.some((id) => draft.occurrences[id] &&
          draft.occurrences[id].sourceTextSha256 !== item.sourceTextSha256) ||
          unit.text.slice(item.start, item.end) !== item.text ||
          unit.occurrenceIds.some((id) => draft.occurrences[id] &&
            item.start < draft.occurrences[id].end && draft.occurrences[id].start < item.end)) {
        throw new AuthoritiesDomainError("The text around this citation has changed. Mark it again.");
      }
      if (saved.authority && !draft.authorities[saved.authority.id]) {
        draft.authorities[saved.authority.id] = structuredClone(saved.authority);
        draft.authorityOrder.push(saved.authority.id);
      }
      if (item.authorityId && !draft.authorities[item.authorityId]) item.authorityId = null;
      insertOccurrence(draft, unit, item);
      delete draft.discrepancyDecisions[ignoredOccurrenceKey(item)];
      delete draft.dismissedOccurrences![item.id];
      break;
    }
    case "relink-occurrence": {
      const occurrence = requireRecord(draft.occurrences, action.occurrenceId, "occurrence");
      if (action.authorityId) requireRecord(draft.authorities, action.authorityId, "authority");
      occurrence.authorityId = action.authorityId;
      // The engine's resolution (its origin and named citations) was of the authority the user replaced.
      if (occurrence.reference) occurrence.reference = action.authorityId
        ? { kind: occurrence.reference.kind, targetAuthorityId: action.authorityId } : null;
      occurrence.reviewed = true;
      break;
    }
    case "set-reviewed":
      requireRecord(draft.occurrences, action.occurrenceId, "occurrence").reviewed = action.reviewed;
      break;
    case "set-occurrence-links": {
      // All or nothing: every citation must exist and every link be a web address.
      const targets = action.links.map(({ occurrenceId, url }) => {
        if (url !== null && !isObservedSourceUrl(url)) throw new AuthoritiesDomainError("A citation link must be a web address.");
        return { occurrence: requireRecord(draft.occurrences, occurrenceId, "occurrence"), url };
      });
      for (const { occurrence, url } of targets) setOptional(occurrence, "link", url);
      break;
    }
    case "set-reference": {
      const occurrence = requireRecord(draft.occurrences, action.occurrenceId, "occurrence");
      if (action.reference && occurrence.referenceKind &&
          action.reference.kind !== occurrence.referenceKind) {
        throw new AuthoritiesDomainError("Reference kind does not match the parsed citation.");
      }
      if (action.reference) requireRecord(draft.authorities,
        action.reference.targetAuthorityId, "authority");
      occurrence.reference = structuredClone(action.reference);
      if (action.reference) occurrence.referenceKind = action.reference.kind;
      occurrence.authorityId = action.reference?.targetAuthorityId ?? null;
      occurrence.kind = "reference";
      occurrence.reviewed = true;
      break;
    }
    case "resolve-authority": {
      resolveAuthority(draft, action);
      break;
    }
    case "attach-source": {
      if (!action.bindingRole) throw new AuthoritiesDomainError("Attachment binding role is required.");
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      // A PDF the user gives ends the publisher's story; one prepared automatically keeps it.
      if ((action.origin ?? "manual") === "manual") {
        delete authority.sourceVerificationUrl; delete authority.sourceDownloadFailure;
      }
      delete authority.sourceLookupFailure;
      attachAuthoritySource(draft, authority, {
        bindingRole: action.bindingRole, filename: action.filename,
        sourceSha256: action.sourceSha256, sourceUrl: action.sourceUrl,
        origin: action.origin ?? "manual", language: action.language,
        ...(action.pageCount && { pageCount: action.pageCount }),
        ...(action.pageLabels && { pageLabels: action.pageLabels }),
        ...(action.pagesNeedingOcr && { pagesNeedingOcr: action.pagesNeedingOcr }),
      }, action.binding);
      break;
    }
    case "clear-authority-source": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      replaceSource(draft, authority, unattached(authority));
      break;
    }
    case "set-source-verification": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      setOptional(authority, "sourceVerificationUrl", action.pageUrl);
      setOptional(authority, "sourceDownloadFailure", action.pageUrl ? action.reason : undefined);
      break;
    }
    case "set-cited-case":
      setOptional(requireRecord(draft.authorities, action.authorityId, "authority"), "citedCase", action.citedCase);
      break;
    case "set-source-lookup-failure":
      setOptional(requireRecord(draft.authorities, action.authorityId, "authority"), "sourceLookupFailure", action.failure);
      break;
    case "begin-canlii-handoff": {
      const authority = requireRecord(draft.authorities, action.authorityId, "authority");
      replaceSource(draft, authority, { kind: "pending-canlii", authorityKey: authority.key, pageUrl: action.pageUrl });
      break;
    }
    case "set-book-part": {
      const previous = draft.bookParts[action.slot];
      const pdf = {
        ...structuredClone(action.pdf),
        bindingRole: action.pdf.bindingRole.trim(), filename: action.pdf.filename.trim(),
      };
      if (pdf.bindingRole !== previous?.bindingRole && Object.hasOwn(draft.bindings, pdf.bindingRole))
        throw new AuthoritiesDomainError(`Binding is assigned more than once: ${pdf.bindingRole}`);
      draft.bindings[pdf.bindingRole] = structuredClone(action.binding);
      draft.bookParts[action.slot] = pdf;
      removeUnusedBinding(draft, previous?.bindingRole);
      break;
    }
    case "clear-book-part": {
      const previous = draft.bookParts[action.slot];
      draft.bookParts[action.slot] = null;
      removeUnusedBinding(draft, previous?.bindingRole);
      break;
    }
    case "set-cover":
      draft.cover = structuredClone(action.cover);
      break;
    case "set-profile": {
      const profile = authoritiesProfile(action.profileId);
      if (draft.import.kind === "manual" && profile.locked?.outputMode === "table") {
        throw new AuthoritiesDomainError("That court profile requires a filing document.");
      }
      // A setting still at the outgoing court's default was never chosen, so it takes the new court's;
      // any other is the user's and stays, unless the new court locks it or does not offer it.
      const previous = authoritiesProfile(draft.settings.profileId);
      const defaults: Partial<AuthoritiesBuildSettings> = previous.defaults.settings;
      const unchosen = (key: string, value: unknown) => Object.hasOwn(defaults, key) &&
        JSON.stringify(defaults[key as keyof AuthoritiesBuildSettings]) === JSON.stringify(value);
      const chosen = Object.entries(draft.settings).filter(([key, value]) => key !== "profileId" &&
        !unchosen(key, value) && (key !== "filingMedium" && key !== "bookRole" ||
          !!profile.options?.[key]?.some((option) => option.value === value)));
      const settings: AuthoritiesSettings = {
        profileId: action.profileId,
        ...structuredClone(profile.defaults.settings), ...structuredClone(Object.fromEntries(chosen)),
        ...structuredClone(profile.locked?.settings ?? {}),
      };
      if (profile.requirements?.markedPassages && settings.passageMarking === "none")
        settings.passageMarking = profile.defaults.settings.passageMarking;
      const sourceModeChanged = settings.sourceMode !== draft.settings.sourceMode;
      draft.outputMode = draft.import.kind === "manual" ? "book" : profile.locked?.outputMode ??
        (draft.outputMode === previous.defaults.outputMode ? profile.defaults.outputMode : draft.outputMode);
      draft.settings = settings;
      draft.cover = courtCover(draft.cover, previous.id, profile.id);
      if (draft.import.kind === "document" && draft.import.fileType === "pdf" &&
          draft.insertIntoDocument === !!previous.requirements?.documentOutputDefault)
        draft.insertIntoDocument = !!profile.requirements?.documentOutputDefault;
      if (sourceModeChanged) clearAutomaticSources(draft);
      break;
    }
    case "set-settings": {
      const locked = authoritiesProfile(draft.settings.profileId).locked?.settings ?? {};
      if (Object.entries(action.settings).some(([key, value]) =>
        key in locked && locked[key as keyof AuthoritiesBuildSettings] !== value)) {
        throw new AuthoritiesDomainError("That court profile fixes this output setting.");
      }
      const sourceModeChanged = action.settings.sourceMode !== undefined &&
        action.settings.sourceMode !== draft.settings.sourceMode;
      draft.settings = { ...draft.settings, ...structuredClone(action.settings) };
      if (sourceModeChanged) clearAutomaticSources(draft);
      break;
    }
    case "set-output-mode": {
      if (draft.import.kind === "manual" && action.outputMode !== "book") {
        throw new AuthoritiesDomainError("Manual PDF drafts produce a Book of Authorities.");
      }
      const locked = authoritiesProfile(draft.settings.profileId).locked?.outputMode;
      if (locked && action.outputMode !== locked) {
        throw new AuthoritiesDomainError("That court profile fixes the output type.");
      }
      draft.outputMode = action.outputMode;
      break;
    }
    case "set-document-output": {
      draft.insertIntoDocument = action.enabled;
      break;
    }
    case "resolve-discrepancy":
      (draft.discrepancyDecisions ??= {})[action.id] = action.action;
      if (action.correction) (draft.discrepancyCorrections ??= {})[action.id] = structuredClone(action.correction);
      break;
    case "reopen-discrepancy": {
      const corrected = draft.discrepancyCorrections?.[action.id];
      delete draft.discrepancyDecisions[action.id];
      if (draft.discrepancyCorrections) delete draft.discrepancyCorrections[action.id];
      const before = corrected?.authority, authority = before && draft.authorities[before.id];
      if (authority) {
        authority.citation = before.citation;
        authority.name = before.name;
        authority.citedCase = structuredClone(before.citedCase);
        authority.sourceIdentity = null;
        if (authority.source.kind !== "attached") replaceSource(draft, authority, { kind: "unresolved" });
      }
      break;
    }
    case "refresh": refresh(draft, action.review); break;
  }
  if (["clear-authority-source", "add-authority", "remove-authority",
    "edit-authority", "begin-canlii-handoff"].includes(action.type) && draft.stage !== "citations")
    draft.stage = "sources";
  if (action.type === "refresh") draft.stage = draft.import.kind === "manual" ? "sources" : "citations";
  if (draft.import.kind === "document" && ["add-occurrence", "split-occurrence", "merge-occurrences", "replace-occurrences", "remove-occurrence", "restore-occurrence",
    "relink-occurrence", "set-reference"].includes(action.type)) draft.stage = "citations";
}

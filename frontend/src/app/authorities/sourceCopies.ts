import { useEffect, useMemo, useState } from "react";
import { attachedAuthoritySources, authorityExcerpt, authorityPassagesCited } from "../../../../shared/authorities-sources.mjs";
import type { AuthoritiesHost } from "./host";
import type { AuthoritiesProduct } from "./types";

/** A row's book copy: whether it can be chosen, and excerpt or whole (a statute's unknown until its
 *  length is); `cited`: whether the brief cites a passage of it, which an excerpt needs. */
export type SourceCopy = { choosable: boolean; excerpt?: boolean; cited?: boolean };

/**
 * The book copy of each authority the book reproduces, its PDF attached or not, by authority: as chosen in `shown`, else a statute
 * by its length, recorded when its PDF was attached, and any other as the book's setting says. An excerpt the build would
 * put in whole, nothing it cites being placed in its PDF, says so once its PDFs are read as a build reads them.
 */
export function useSourceCopies(host: AuthoritiesHost, product: AuthoritiesProduct | undefined,
  shown: AuthoritiesProduct | undefined, active: boolean) {
  const [counted, setCounted] = useState<{ id: string; pages: Record<string, number | null> }>();
  useEffect(() => {
    if (!active || !product || !host.excerptPages) return;
    let current = true;
    void host.excerptPages(product).then((pages) => { if (current) setCounted({ id: product.id, pages }); }, () => {});
    return () => { current = false; };
  }, [host, product, active]);
  return useMemo(() => {
    const rows = new Map<string, SourceCopy>(), state = shown?.state;
    if (!active || !product || !state || state.import.kind !== "document" || state.outputMode === "table" && !state.settings.finalPdf)
      return rows;
    for (const id of state.authorityOrder) {
      const authority = state.authorities[id];
      if (!authority) continue;
      const sources = attachedAuthoritySources(authority.source);
      if (authority.excluded) { rows.set(id, { choosable: false }); continue; }
      // A row still waiting for its PDF is chosen now, the book's setting until it is: the choice holds once it arrives.
      if (!sources.length) {
        const copy = authority.kind === "legislation" ? state.settings.legislationCopy
          : authority.kind === "case" ? state.settings.caseCopy : state.settings.otherCopy;
        rows.set(id, { choosable: true, excerpt: authority.excerpt ?? (copy === "excerpt" ? true : copy === "whole" ? false : undefined),
          cited: authority.kind === "legislation" || authorityPassagesCited(state, authority) });
        continue;
      }
      const counts = authority.kind !== "legislation" ? undefined : sources.map(({ pageCount }) => pageCount);
      const whole = counted?.id === product.id && counted.pages[id] === null;
      rows.set(id, { choosable: true, excerpt: !whole && authorityExcerpt(state, authority, counts),
        cited: !whole && (authority.kind === "legislation" || authorityPassagesCited(state, authority)) });
    }
    return rows;
  }, [product, shown, counted, active]);
}

import { useCallback, useEffect, useEffectEvent, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { autoFetchToast } from "../../../../shared/auto-fetch-toast.mjs";
import { folderWatch, type FolderWatchState } from "../../../../shared/folder-watch.mjs";
import { toValue, useMachine } from "@/app/lib/useMachine";
import type { AuthoritiesBookSlot, AuthoritiesHost, AuthoritiesSourceIssue } from "./host";
import type { AuthoritiesProduct, AuthoritySourceLanguage } from "./types";
import {
  bookPreferences, errorText, folderFileId, isAbortError, isLibraryDocument, isPdfChoice, pdfChoiceName,
  requiresBilingualSources, requiresPdf, sourcesInputs, type FolderPickerWindow, type PdfChoice,
  type StartPreferences, type Step, type WatchedFolder,
} from "./workspaceHelpers";

/** A draft's sources, gathered as its citations are read: its rows look for PDFs until every source is found, and its
 *  quotation check and Sources' help wait for the gathering to end. `inputs`: what was gathered for (sourcesInputs). */
export type Gathering = { id: string; inputs: string; phase: "running" | "found" | "done" | "failed"; note?: string };
const NOT_GATHERING: Gathering = { id: "", inputs: "", phase: "done" };

export type GatherWork = { kind: "idle" } | { kind: "working"; label: string; movingTo?: Step } |
  { kind: "searching"; label: string; request: AbortController; movingTo?: Step; note?: string } |
  { kind: "building"; request: AbortController };

export function useSourceGathering({
  host, draft, draftRef, settled, citationKey, stage, busy, projectId, manualTitle, preferences,
  missingPdfsCount, app, appFinding, latestWork, setWork, adopt, adoptSourceWrite, run, doing,
  setMessage, setFailure, setLanguageDialog, setSourceIssueState,
}: {
  host: AuthoritiesHost; draft?: AuthoritiesProduct; draftRef: MutableRefObject<AuthoritiesProduct | undefined>;
  settled?: AuthoritiesProduct; citationKey: string; stage: Step; busy: boolean; projectId?: string;
  manualTitle: string; preferences: StartPreferences; missingPdfsCount: number; app?: boolean; appFinding?: boolean;
  latestWork: MutableRefObject<GatherWork>; setWork: (next: GatherWork) => void;
  adopt: (next?: AuthoritiesProduct, navigate?: boolean, preserveTab?: boolean) => boolean;
  adoptSourceWrite: (next: AuthoritiesProduct) => boolean;
  run: <T>(operationFn: () => Promise<T>, done: (value: T) => void, success?: string, started?: GatherWork) => Promise<void>;
  doing: <T>(label: string, task: () => Promise<T>) => Promise<T>;
  setMessage: Dispatch<SetStateAction<string>>;
  setFailure: Dispatch<SetStateAction<{ text: string; inStep?: boolean } | undefined>>;
  setLanguageDialog: (authorityId: string, selected: PdfChoice) => void;
  setSourceIssueState: Dispatch<SetStateAction<{ draftId: string; sourceKey: string; issues: Record<string, AuthoritiesSourceIssue> }>>;
}) {
  const draftId = draft?.id;
  // Gatherings run one at a time; what waits on one (a build, Sources) waits only until its sources are found, not
  // for the page numbers read after.
  const gatherQueue = useRef(Promise.resolve()), sourcesFound = useRef(Promise.resolve());
  const [gathering, setGathering, latestGathering] = useMachine(toValue<Gathering>, NOT_GATHERING);
  const finding = gathering.id === draftId && gathering.phase === "running";
  const gathered = gathering.id === draftId && (gathering.phase === "done" || gathering.phase === "failed");
  const sourcesNote = useRef("");
  const noteSources = useCallback((note: string) => {
    sourcesNote.current = note;
    const active = latestGathering.current;
    if (active.phase === "running" || active.phase === "found") setGathering({ ...active, note });
    const now = latestWork.current;
    if (now.kind === "searching") setWork({ ...now, note });
  }, [latestGathering, latestWork, setGathering, setWork]);

  /** The PDFs a draft cites are gathered as soon as its citations are known, not on request; `found` once every
   *  source is found or not. */
  const gatherSources = useEffectEvent(async (found: () => void) => {
    const current = draftRef.current;
    if (!current || current.state.import.kind !== "document") return found();
    let mine: Gathering = { id: current.id, inputs: sourcesInputs(current), phase: "running" };
    const move = (phase: Gathering["phase"], inputs = mine.inputs) => {
      if (latestGathering.current === mine)
        setGathering(mine = { ...mine, inputs, phase, ...(phase !== "running" && { note: "" }) });
    };
    setGathering(mine);
    try {
      const next = await host.prepareSources(current.id, {
        progress: noteSources, saved: adopt,
        found: () => { sourcesNote.current = ""; move("found"); found(); },
      });
      adopt(next);
      sourcesNote.current = "";
      move("done", sourcesInputs(next));
    } catch (caught) {
      sourcesNote.current = "";
      move("failed");
      setFailure({ text: `The sources could not be looked up. ${errorText(caught)}` });
    } finally { sourcesNote.current = ""; found(); }
  });

  const gatheredKey = useRef("");
  useEffect(() => {
    const current = draftRef.current, key = `${draftId}\0${citationKey}`;
    // An app's documents find their sources at once (startImport), not behind a review.
    if (app || !settled || !current || current.id !== draftId || current.state.stage !== "citations" ||
        current.state.import.kind !== "document" || key === gatheredKey.current) return;
    gatheredKey.current = key;
    let found = () => {};
    sourcesFound.current = new Promise((resolve) => { found = resolve; });
    gatherQueue.current = gatherQueue.current.then(() => gatherSources(found));
  }, [app, settled, draftId, citationKey, draft?.state.stage, draftRef]);

  function findSources() {
    if (!draftRef.current) return;
    // Sources still being gathered in the background: Sources opens now, and they arrive in it.
    const background = latestGathering.current;
    if ((background.phase === "running" || background.phase === "found") && background.id === draftRef.current.id) {
      const id = draftRef.current.id;
      void run(() => host.act(id, { type: "set-stage", stage: "sources" }),
        adopt, "", { kind: "working", label: "Opening Sources", movingTo: "sources" });
      return;
    }
    const request = new AbortController();
    let unavailable = "";
    void run(async () => {
      await sourcesFound.current;
      const id = draftRef.current?.id;
      if (!id) throw new Error("Open a draft first.");
      // A legal-source service that is down or limiting requests leaves the sources to add by
      // hand: the step still opens, and says why nothing was found.
      const unanswered = (current: AuthoritiesProduct) => (caught: unknown) => {
        if ((caught as { status?: number })?.status !== 503) throw caught;
        unavailable = errorText(caught); return current;
      };
      const now = draftRef.current!, last = latestGathering.current;
      if (last.id !== id || last.phase !== "done" || last.inputs !== sourcesInputs(now))
        await host.prepareSources(id, { signal: request.signal, progress: noteSources, saved: adopt })
          .catch(unanswered(now));
      request.signal.throwIfAborted();
      return host.act(id, { type: "set-stage", stage: "sources" });
    }, (next) => { adopt(next); if (unavailable) setMessage(unavailable); }, "",
    { kind: "searching", label: "Finding source PDFs", request, movingTo: "sources", note: sourcesNote.current });
  }

  function retryPublisherSource(authorityId: string) {
    const id = draftRef.current?.id;
    if (!id) return;
    const request = new AbortController();
    void run(() => host.prepareSources(id, { signal: request.signal, authorityId, saved: adopt }), adopt,
      "", { kind: "searching", label: "Retrying source PDF", request });
  }

  const writeBookFile = (id: string, slot: AuthoritiesBookSlot, selected: PdfChoice) => isLibraryDocument(selected)
    ? host.attachLibraryPdf!(id, selected, { kind: "book", slot }) : host.attachBookPdf!(id, slot, selected);
  const writeAuthorityFile = (id: string, authorityId: string, selected: PdfChoice,
    language?: AuthoritySourceLanguage) => isLibraryDocument(selected)
    ? host.attachLibraryPdf!(id, selected, { kind: "authority", authorityId, language: language ?? "en" })
    : host.attach(id, authorityId, selected, language);

  function appendManual(files: PdfChoice[]) {
    const pdfs = files.filter(isPdfChoice);
    if (!pdfs.length) { setFailure({ text: "Add one or more PDFs." }); return; }
    void run(async () => {
      const manualPreferences = bookPreferences(preferences), open = draftRef.current;
      let current = open?.state.import.kind === "manual" ? open : await host.create({
        source: { kind: "manual" }, title: manualTitle.trim() || "Book of Authorities",
        // A table-only court's "none" is not a choice for a book; any other marking is the reader's own.
        projectId, settings: { ...manualPreferences, sourceMode: "manual-originals", outputMode: "book",
          passageMarking: manualPreferences.passageMarking === "none" ? "margin" : manualPreferences.passageMarking },
      });
      if (current !== open) { adopt(current, true); }
      for (let index = 0; index < pdfs.length; index += 1) {
        const selected = pdfs[index], before = new Set(current.state.authorityOrder);
        const filename = pdfChoiceName(selected);
        const label = filename.replace(/\.pdf$/iu, "").replace(/[_-]+/gu, " ").trim()
          || `Authority ${index + 1}`;
        setMessage(`Adding ${index + 1} of ${pdfs.length}`);
        current = await host.act(current.id, { type: "add-authority", kind: "other", citation: label, name: label });
        adopt(current);
        const authorityId = current.state.authorityOrder.find((id) => !before.has(id));
        if (!authorityId) throw new Error("The PDF could not be added.");
        current = await writeAuthorityFile(current.id, authorityId, selected);
        adoptSourceWrite(current);
      }
      return current;
    }, (next) => { adopt(next, true); }, `${pdfs.length} PDF${pdfs.length === 1 ? "" : "s"} added`);
  }

  function attach(authorityId: string, selected?: PdfChoice, language?: AuthoritySourceLanguage) {
    const current = draftRef.current, authority = current?.state.authorities[authorityId];
    if (!current || !authority || !selected) return;
    if (!language && requiresBilingualSources(current.state, authority)) {
      setLanguageDialog(authorityId, selected); return;
    }
    void run(() => writeAuthorityFile(current.id, authorityId, selected, language), adoptSourceWrite,
      `${pdfChoiceName(selected)} attached`);
  }

  function attachBookFiles(slot: AuthoritiesBookSlot, [selected]: PdfChoice[]) {
    // Saved to the draft as it is once the changes asked for before it (an output choice) are saved.
    const id = draftRef.current?.id;
    if (!id || !selected || (!host.attachBookPdf && !host.attachLibraryPdf)) return;
    void run(() => {
      setMessage("Adding file");
      return writeBookFile(id, slot, selected);
    }, adoptSourceWrite, `${pdfChoiceName(selected)} added`);
  }

  function relinkAdopted(next: AuthoritiesProduct, role: string) {
    if (!adoptSourceWrite(next)) return;
    setSourceIssueState((current) => {
      const { [role]: _resolved, ...issues } = current.issues;
      return { ...current, issues };
    });
  }

  function relinkSource(role: string) {
    const id = draftRef.current?.id;
    if (!id || !host.relinkSource) return;
    void run(() => host.relinkSource!(id, role), (next) => relinkAdopted(next, role),
      "Source relinked");
  }

  // Auto-fetch from folder: the reader chooses the folder Chrome saves into once, and it is kept for
  // the next visit. While the tab is open, each PDF saved there that is an authority still without
  // a PDF is attached to it, looked for every two seconds and whenever the tab is come back to.
  const [watching, setWatching] = useState<FolderWatchState<WatchedFolder>>({ kind: "off" });
  const watchedFolder = watching.kind === "watching" ? watching.handle.name : undefined;
  const folderAccess = watching.kind === "asking" ? watching : undefined;
  const folderTried = useRef(new Set<string>());
  const busyRef = useRef(busy), scanRef = useRef<(handle: WatchedFolder) => Promise<void>>(async () => {});
  busyRef.current = busy;
  const [folder] = useState(() => folderWatch<WatchedFolder>({
    held: () => busyRef.current,
    scan: (handle) => scanRef.current(handle),
    changed: (next) => { if (next.kind === "watching") folderTried.current.clear(); setWatching(next); },
    failed: (caught) => setMessage(`Stopped watching the folder. ${errorText(caught)}`),
  }));
  useEffect(() => { folderTried.current.clear(); }, [draftId]);
  useEffect(() => {
    let active = true;
    const look = () => void folder.look();
    window.addEventListener("focus", look);
    void host.watchedFolder?.get().then(async (kept) => {
      if (active && kept) await folder.restore(kept as WatchedFolder);
    }).catch(() => { /* No folder is kept. */ });
    return () => { active = false; window.removeEventListener("focus", look); };
  }, [host, folder]);
  useEffect(() => () => folder.stop(), [folder]);
  const nowWatching = ({ name }: WatchedFolder) => setMessage(`Watching ${name}. Each PDF saved there is added to the authority it belongs to.`);
  async function allowFolder() {
    const handle = folderAccess?.handle;
    if (await folder.allow() && handle) nowWatching(handle);
  }

  /** Each PDF not looked at before, newest first, is asked which authority still without a PDF it
   *  is; one that is none stays where it is. Only a match holds the workspace while it attaches. */
  async function attachFromFolder(files: File[], quiet: boolean) {
    const current = draftRef.current, matches: Array<{ authorityId: string; file: File }> = [];
    if (!current || !host.pdfAuthority) return;
    const waiting = () => Object.values(current.state.authorities).some((authority) => authority.kind === "case" &&
      !authority.excluded && authority.source.kind !== "attached" && requiresPdf(current.state, authority) &&
      !matches.some(({ authorityId }) => authorityId === authority.id));
    for (const file of files.filter((file) => /\.pdf$/iu.test(file.name) && file.size <= 100 * 1024 * 1024 &&
      !folderTried.current.has(folderFileId(file))).sort((left, right) => right.lastModified - left.lastModified)) {
      if (draftRef.current?.id !== current.id || !waiting()) break;
      folderTried.current.add(folderFileId(file));
      const authorityId = await host.pdfAuthority(current, file).catch(() => null);
      if (authorityId && !matches.some((match) => match.authorityId === authorityId)) matches.push({ authorityId, file });
    }
    if (!matches.length) {
      if (!quiet) setMessage("None of the PDFs there belongs to an authority that still needs one.");
      return;
    }
    await run(async () => {
      let added = 0;
      const failures: string[] = [];
      for (const { authorityId, file } of matches) {
        if (draftRef.current?.id !== current.id) break;
        try {
          if (adopt(await host.attach(current.id, authorityId, { file, autoFetched: true }))) added += 1;
        } catch (caught) { failures.push(`${file.name}: ${errorText(caught)}`); }
      }
      return { added, failures };
    }, ({ added, failures }) => {
      setMessage(""); autoFetchToast(added);
      if (failures.length) setFailure({ text: failures.join("\n") });
    },
    "", { kind: "working", label: "Adding PDFs from the folder" });
  }

  scanRef.current = async (watched) => {
    const files: File[] = [];
    for await (const entry of watched.values())
      if (entry.kind === "file" && /\.pdf$/iu.test(entry.name)) files.push(await entry.getFile());
    await attachFromFolder(files, true);
  };

  async function watchFolder() {
    if (watchedFolder) {
      void host.watchedFolder?.set(null);
      folder.stop();
      return setMessage("Stopped watching the folder.");
    }
    if (folderAccess) return folder.showAsking(true);
    const picker = (window as FolderPickerWindow).showDirectoryPicker;
    if (!picker) {
      // Without folder access (Firefox, Safari) the folder is read once.
      const input = Object.assign(document.createElement("input"),
        { type: "file", multiple: true, webkitdirectory: true });
      input.onchange = () => void attachFromFolder(Array.from(input.files ?? [])
        .filter((file) => file.webkitRelativePath.split("/").length <= 2), false);
      input.click();
      return;
    }
    let handle: WatchedFolder;
    try { handle = await picker({ id: "authorities-downloads", mode: "read", startIn: "downloads" }); }
    catch (caught) {
      if (!isAbortError(caught)) setFailure({ text: errorText(caught) });
      return;
    }
    void host.watchedFolder?.set(handle);
    nowWatching(handle);
    void folder.watch(handle);
  }

  // How to add the PDFs that could not be fetched, shown once every source is found or not with some missing, on
  // Sources (the page numbers read after it change no source).
  const explainedRef = useRef(new Set<string>());
  const [explainingFor, setExplainingFor] = useState("");
  const explaining = !!draftId && explainingFor === draftId;
  const closeExplainer = useCallback(() => setExplainingFor(""), []);
  useEffect(() => {
    if (draftId && stage === "sources" && !appFinding && gathering.id === draftId && !finding &&
        missingPdfsCount > 0 && !explainedRef.current.has(draftId)) {
      explainedRef.current.add(draftId);
      setExplainingFor(draftId);
    }
  }, [draftId, stage, appFinding, gathering.id, finding, missingPdfsCount]);

  const changeSources = (sourceMode: AuthoritiesProduct["state"]["settings"]["sourceMode"],
    act: (action: { type: "set-settings"; settings: { sourceMode: typeof sourceMode } }, done: (next: AuthoritiesProduct) => void) => void,
    onDone?: () => void) => {
    onDone?.();
    act({ type: "set-settings", settings: { sourceMode } }, (next) => doing("Finding source PDFs", async () => {
      adopt(await host.prepareSources(next.id, { progress: noteSources, saved: adopt }));
    }));
  };

  return {
    gathering, finding, gathered, sourcesFound, findSources, retryPublisherSource,
    appendManual, attach, attachBookFiles, writeBookFile, relinkAdopted, relinkSource,
    watchedFolder, explaining, closeExplainer, changeSources, watchFolder,
    folderAccess: folderAccess && {
      name: folderAccess.handle.name, open: folderAccess.open, allow: allowFolder,
      close: () => folder.showAsking(false),
      deny: () => { folder.stop(); void host.watchedFolder?.set(null); },
    },
  };
}

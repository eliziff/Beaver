import type { PDFDocumentProxy, PDFPageProxy, TextLayer } from 'pdfjs-dist';
import type * as ViewerModule from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import { createPdfViewer } from '../browser-pdf.mjs';
import { attachPdfAnnotationLayer, focusPdfAnnotation, type PdfAnnotationEditorPort } from './pdfAnnotationLayer';
import { attachPdfTextSelection } from './pdfTextSelection';
import { createPdfPageTextLayer, type PdfPageTextLoader } from './pdfPageTextLayer';
import type { RecognizedPage } from './pdfRecognizedText';
import type { PdfAnnotation } from '../pdf-annotations.mjs';

export const PDF_ZOOM_MIN = .5, PDF_ZOOM_MAX = 3, PDF_ZOOM_STEP = .25;
export type PdfViewPosition = { pageNumber: number; left: number; top: number; zoom: number; renderZoom: number };
export type PdfInitialView = Pick<PdfViewPosition, 'pageNumber'> & Partial<PdfViewPosition>;
/** PDF.js's RenderingStates.FINISHED: a page view whose canvas is painted. */
const FINISHED = 3;
const clampZoom = (value: number) => Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, value));

/** PDF.js owns raster work; this session owns Beaver's resident text, marks and interaction. */
export function createPdfSession(options: {
  lib: Pick<typeof ViewerModule, 'PDFViewer' | 'EventBus'>; TextLayer: typeof TextLayer;
  pdf: PDFDocumentProxy; container: HTMLElement; element: HTMLElement; signal: AbortSignal;
  readEditor?: () => PdfAnnotationEditorPort | undefined;
  readText?: (number: number) => RecognizedPage | undefined;
  readTextLoader?: () => PdfPageTextLoader | undefined;
  onTextReady?: (number: number, element: HTMLElement) => void;
  onPage?: (number: number) => void; onZoom?: (zoom: number) => void;
  initialView?: PdfInitialView; onViewChange?: (view: PdfViewPosition) => void;
  onRendered?: (number: number, error?: unknown) => void; onError: (error: unknown) => void;
}) {
  const {pdf,container,element}=options, abort=new AbortController(), {signal}=abort;
  const {viewer,eventBus,destroy:destroyViewer}=createPdfViewer(options.lib,container,element,signal);
  const pendingText=new Set<number>();
  const pages: HTMLElement[]=[], layers=new Map<number, {
    holder: HTMLElement; scale: number; layer: ReturnType<typeof createPdfPageTextLayer>;
  }>();
  let annotations: ReturnType<typeof attachPdfAnnotationLayer> | undefined;
  let zoom=options.initialView?.zoom ?? 1, fit=1, frame=0, settle=0, navigation=0;
  const zooming=()=>settle!==0; // The timer that ends a zoom is set for as long as one lasts.
  // PDF.js rounds gesture scales; preserve the drawn zoom as well as the control's requested zoom.
  let renderZoom=options.initialView?.renderZoom ?? zoom;
  let requestedZoom=zoom, origin: number[] | undefined, restoring=!!options.initialView;
  const release=(number: number)=>{
    const entry=layers.get(number);entry?.layer.destroy();entry?.holder.remove();layers.delete(number);
  };
  const updateAnnotations=(number?: number)=>{
    if(!options.readEditor?.()) { annotations?.destroy();annotations=undefined;return; }
    // A mark's page is described before its mark is drawn: the mark is placed by the page's size.
    for(const mark of options.readEditor()!.marks)for(const {pageNumber} of mark.fragments)
      if(pages[pageNumber-1] && !pages[pageNumber-1].dataset.pdfScale)sync(pageNumber);
    annotations ??= attachPdfAnnotationLayer(container,pages,()=>options.readEditor!()!);
    annotations.update(number);
  };
  const sync=(number: number)=>{
    const view=viewer.getPageView(number-1);if(!view)return;
    pages[number-1]=view.div;
    const {viewport}=view;
    Object.assign(view.div.dataset,{pdfScale:String(viewport.scale),pdfWidth:String(viewport.width/viewport.scale),
      pdfHeight:String(viewport.height/viewport.scale),
      geometryReady:String(!!view.pdfPage),legalBlock:'',locatorKind:'page',locatorValue:String(number)});
    view.div.ariaLabel=`Page ${number}`;
    view.div.style.visibility=view.pdfPage?'':'hidden';
    const entry=layers.get(number);
    if(entry) {
      if(!entry.holder.isConnected)release(number);
      else { entry.holder.style.transform=view.viewport.scale===entry.scale?'':`scale(${view.viewport.scale/entry.scale})`;
        entry.holder.style.pointerEvents=zooming()?'none':''; }
    }
  };
  // A long PDF's pages are described in idle time, a hundred at a time, those around the page on
  // screen and those holding marks first: describing all of a 1,453-page statute at once held the
  // main thread for a frame the reader saw. A page drawn, prepared or marked is described at once.
  let unsynced: number[]=[], idle=0;
  const drain=(deadline?: IdleDeadline)=>{
    idle=0;if(signal.aborted)return;
    for(let done=0;unsynced.length && done<100 && (!deadline || deadline.timeRemaining()>1 || deadline.didTimeout);done++)sync(unsynced.shift()!);
    if(unsynced.length)idle=requestIdleCallback(drain,{timeout:500});
  };
  const syncAll=()=>{
    const count=viewer.pagesCount, at=viewer.currentPageNumber||1, marked=new Set(options.readEditor?.()?.marks
      .flatMap(mark=>mark.fragments.map(({pageNumber})=>pageNumber)));
    for(let number=1;number<=count;number++)pages[number-1]=viewer.getPageView(number-1).div;
    const now=[...new Set([...Array.from({length:5},(_,i)=>at-2+i),...marked])].filter(number=>number>=1 && number<=count);
    now.forEach(sync);
    const done=new Set(now);
    unsynced=Array.from({length:count},(_,i)=>i+1).filter(number=>!done.has(number))
      .sort((a,b)=>Math.abs(a-at)-Math.abs(b-at));
    if(!idle && unsynced.length)idle=requestIdleCallback(drain,{timeout:500});
  };
  const ensureText=(number: number)=>{
    if(signal.aborted)return Promise.resolve();
    const view=viewer.getPageView(number-1);if(!view?.pdfPage)return Promise.resolve();
    let entry=layers.get(number);
    if(entry && (!entry.holder.isConnected || entry.scale!==view.viewport.scale)) {release(number);entry=undefined;}
    if(!entry) {
      const holder=document.createElement('div');
      Object.assign(holder.style,{position:'absolute',inset:'0',transformOrigin:'0 0'});view.div.append(holder);
      const layer=createPdfPageTextLayer({wrapper:holder,page:Promise.resolve(view.pdfPage),pageNumber:number,
        scale:view.viewport.scale,TextLayer:options.TextLayer,source:options.readText?.(number),loader:options.readTextLoader?.(),
        onReady:()=>{if(!signal.aborted)options.onTextReady?.(number,view.div);}});
      entry={holder,layer,scale:view.viewport.scale};layers.set(number,entry);
    }
    return entry.layer.ready;
  };
  const preparePage=async(number: number)=>{
    if(!Number.isInteger(number) || number<1 || number>pdf.numPages || signal.aborted)return false;
    try {
      const view=viewer.getPageView(number-1),page=view.pdfPage ?? await pdf.getPage(number);
      if(signal.aborted)return false;
      if(!view.pdfPage)view.setPdfPage(page);
      sync(number);updateAnnotations(number);return true;
    } catch(error) { if(!signal.aborted)options.onError(error);return false; }
  };
  /** Draws a page and its text where it is, off screen or not, so a view moved to it shows it
   *  painted rather than blank while PDF.js paints it. False when it could not be drawn. */
  const drawPage=async(number: number)=>{
    if(!await preparePage(number) || signal.aborted)return false;
    const view=viewer.getPageView(number-1);
    const drawn=view.renderingState===FINISHED || await new Promise<boolean>(resolve=>{
      const done=({pageNumber,error}: {pageNumber:number;error?:unknown})=>{
        if(pageNumber!==number)return;
        eventBus.off('pagerendered',done);resolve(!error);
      };
      eventBus.on('pagerendered',done);
      signal.addEventListener('abort',()=>{eventBus.off('pagerendered',done);resolve(false);},{once:true});
      if(!viewer.renderingQueue?.renderView(view)){eventBus.off('pagerendered',done);resolve(view.renderingState===FINISHED);}
    });
    if(drawn && !signal.aborted)await ensureText(number);
    return drawn && !signal.aborted;
  };
  const navigate=async(number: number,mark?: PdfAnnotation)=>{
    const request=++navigation;
    if(!await preparePage(number) || request!==navigation || signal.aborted)return false;
    if(mark)focusPdfAnnotation(container,pages,mark);else viewer.scrollPageIntoView({pageNumber:number});
    return true;
  };
  const setZoom=(value: number,at?: number[])=>{
    requestedZoom=clampZoom(value);origin=at;
    if(frame)return;
    frame=requestAnimationFrame(()=>{
      frame=0;if(signal.aborted || !viewer.pagesCount)return;
      zoom=requestedZoom;clearTimeout(settle);
      settle=window.setTimeout(()=>{
        settle=0;
        for(const number of new Set([...layers.keys(),...pendingText])) {
          const view=viewer.getPageView(number-1);
          if(view?.div.querySelector('canvas')) {sync(number);void ensureText(number);} else release(number);
        }
        pendingText.clear();
      },170);
      // PDFViewer subtracts offsetTop/Left, not the viewport rect (nested modals differ).
      const box=container.getBoundingClientRect();
      const anchor=origin && [origin[0]-box.left+container.offsetLeft,origin[1]-box.top+container.offsetTop];
      viewer.updateScale({scaleFactor:fit*zoom/viewer.currentScale,origin:anchor,drawingDelay:150});
      renderZoom=viewer.currentScale/fit;
      options.onZoom?.(zoom);
    });
  };
  // From the width last observed, not read from the box: a read after PDF.js adds its pages lays them all out at once.
  const fitOf=(first: PDFPageProxy)=>Math.max(.1,(width-24)/first.getViewport({scale:1}).width)/(96/72);
  const resize=()=>{
    const first=viewer.getPageView(0)?.pdfPage;if(!first)return;
    fit=fitOf(first);viewer.currentScale=fit*renderZoom;
  };
  let width=container.clientWidth;
  const observer=new ResizeObserver(()=>{
    // A viewer leaving the page, or hidden, has no width to fit: its scale stays as it was.
    if(!container.isConnected || !container.clientWidth)return;
    if(width!==container.clientWidth){width=container.clientWidth;resize();}
  });
  observer.observe(container);
  const detachSelection=attachPdfTextSelection(container,()=>!zooming() && !options.readEditor?.()?.disabled && options.readEditor?.()?.tool!=='draw');
  container.addEventListener('wheel',event=>{
    if(!event.ctrlKey)return;
    event.preventDefault();
    const delta=event.deltaMode===0?event.deltaY/300:event.deltaY*.1;
    setZoom(requestedZoom*Math.exp(-delta),[event.clientX,event.clientY]);
  },{passive:false,signal});
  let distance=0, pinchZoom=1;
  const touchDistance=(touches: TouchList)=>Math.hypot(touches[0].clientX-touches[1].clientX,touches[0].clientY-touches[1].clientY);
  container.addEventListener('touchstart',event=>{
    if(event.touches.length===2){distance=touchDistance(event.touches);pinchZoom=requestedZoom;}
  },{passive:true,signal});
  container.addEventListener('touchmove',event=>{
    if(event.touches.length!==2 || !distance)return;
    event.preventDefault();setZoom(pinchZoom*touchDistance(event.touches)/distance,
      [(event.touches[0].clientX+event.touches[1].clientX)/2,(event.touches[0].clientY+event.touches[1].clientY)/2]);
  },{passive:false,signal});
  for(const type of ['touchend','touchcancel'])container.addEventListener(type,()=>{distance=0;},{passive:true,signal});
  const ready=new Promise<void>(resolve=>{
    signal.addEventListener('abort',()=>resolve(),{once:true});
    eventBus.on('pagesinit',async()=>{
      if(signal.aborted)return;
      const view=options.initialView;
      if(view && viewer.getPageView(view.pageNumber-1))viewer.currentPageNumber=view.pageNumber;
      syncAll();
      resize();updateAnnotations();
      void ensureText(view ? view.pageNumber : 1);
      if(view && await preparePage(view.pageNumber) && !signal.aborted) viewer.scrollPageIntoView({
        pageNumber:view.pageNumber,destArray:[null,{name:'XYZ'},view.left??null,view.top??null,null],
        ignoreDestinationZoom:true,allowNegativeOffset:true,
      });
      restoring=false;options.onZoom?.(zoom);resolve();
    });
  });
  eventBus.on('updateviewarea',({location}: {location: {pageNumber:number;left:number;top:number}})=>{
    if(!signal.aborted && !restoring)options.onViewChange?.({...location,zoom,renderZoom:viewer.currentScale/fit});
  });
  eventBus.on('pagesloaded',()=>{if(!signal.aborted)syncAll();});
  eventBus.on('scalechanging',()=>{if(!signal.aborted)for(const number of layers.keys())sync(number);});
  eventBus.on('pagechanging',({pageNumber}: {pageNumber:number})=>{if(!signal.aborted)options.onPage?.(pageNumber);});
  eventBus.on('pagerendered',({pageNumber,error,cssTransform}: {pageNumber:number;error?:unknown;cssTransform?:boolean})=>{
    rendered=true;if(signal.aborted)return;
    // PDF.js may evict another page while rendering this one. Release only detached layers.
    for(const [number,entry] of layers)if(!entry.holder.isConnected)release(number);
    sync(pageNumber);updateAnnotations(pageNumber);
    if(!error && !cssTransform) {if(zooming())pendingText.add(pageNumber);else void ensureText(pageNumber);}
    options.onRendered?.(pageNumber,error);
  });
  // Once a page is drawn, PDF.js reads every other page of the document; the viewer is taken down
  // only once it has (or after 15 s), so no read is cut off by the document closing under it.
  // `closed` is when the document may be closed.
  let rendered=false, closed=Promise.resolve();
  const destroy=()=>{
    if(signal.aborted)return;abort.abort();navigation++;observer.disconnect();cancelIdleCallback(idle);
    cancelAnimationFrame(frame);clearTimeout(settle);detachSelection();annotations?.destroy();
    for(const number of layers.keys())release(number);
    options.signal.removeEventListener('abort',destroy);
    const reading=rendered && viewer.pagesPromise;
    if(!reading) {destroyViewer();return;}
    (viewer as unknown as {_cancelRendering(): void})._cancelRendering();
    closed=Promise.race([reading.catch(()=>{}),new Promise(resolve=>setTimeout(resolve,15_000))]).then(destroyViewer);
  };
  options.signal.addEventListener('abort',destroy,{once:true});
  // Pages are made at the scale they will fit (this runs before PDF.js reads its first page), so
  // opening a long PDF does not lay every page out once more when the first resize fits it.
  // The document is given to PDF.js only once its first page is read, so a viewer closed before
  // then leaves PDF.js nothing in flight.
  void pdf.getPage(1).then(first=>{
    if(signal.aborted || options.signal.aborted)return;
    if(width)(viewer as unknown as {_currentScale: number})._currentScale=fitOf(first)*renderZoom;
    viewer.setDocument(pdf);void viewer.pagesPromise?.catch((error: unknown)=>{if(!signal.aborted)options.onError(error);});
  },(error: unknown)=>{if(!signal.aborted)options.onError(error);});
  if(options.signal.aborted)destroy();
  return {viewer,pages,ready,preparePage,ensureText,drawPage,navigate,setZoom,updateAnnotations,destroy,
    get zoom(){return requestedZoom;},get closed(){return closed;},
    focusAnnotation(mark: PdfAnnotation){return navigate(mark.fragments[0].pageNumber,mark);},
    refreshText(){for(const [number,entry] of layers)entry.layer.refresh(options.readText?.(number),options.readTextLoader?.());},
  };
}
export type PdfSession = ReturnType<typeof createPdfSession>;

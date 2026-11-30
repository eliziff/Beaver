import { annotationLineBands, selectedPdfFragments } from "./pdfSelectionGeometry";
import { markContains, validRect, type AnnotationFragment, type AnnotationRect,
  type PdfAnnotation } from '../pdf-annotations.mjs';
export type AnnotationTool = 'select' | 'highlight' | 'draw';
export type PdfAnnotationEditorPort = {
  marks: PdfAnnotation[]; selectedId: string | null; tool: AnnotationTool; disabled?: boolean;
  focus?: { id: string; request: number };
  onSelect(id: string | null): void;
  onCreate(fragments: AnnotationFragment[], text: string): void;
};
const NS = 'http://www.w3.org/2000/svg';
const clamp = (v: number) => Math.min(1, Math.max(0, v));
function point(page: HTMLElement, x: number, y: number) {
  const b = page.getBoundingClientRect();
  return [clamp((x-b.left)/b.width), clamp((y-b.top)/b.height)] as const;
}
function styleSelectionRect(shape: Element, mark: PdfAnnotation, selected: boolean) {
  shape.setAttribute('fill-opacity', String(Math.min(1, mark.opacity + (selected ? .1 : 0))));
  if (selected && mark.kind === 'margin') {
    shape.setAttribute('stroke', '#334155'); shape.setAttribute('stroke-width', '1');
    shape.setAttribute('vector-effect', 'non-scaling-stroke');
  } else {
    shape.removeAttribute('stroke'); shape.removeAttribute('stroke-width'); shape.removeAttribute('vector-effect');
  }
}
function rectangle(parent: SVGElement, r: AnnotationRect, color: string, opacity: number, selected = false) {
  const shape = document.createElementNS(NS, 'rect');
  for (const [key,value] of Object.entries({ x:r[0], y:r[1], width:r[2]-r[0], height:r[3]-r[1], 'fill-opacity':opacity }))
    shape.setAttribute(key, String(value));
  shape.setAttribute('fill', color);
  if(selected) { shape.setAttribute('stroke','#334155'); shape.setAttribute('stroke-width','1');
    shape.setAttribute('vector-effect','non-scaling-stroke'); }
  parent.appendChild(shape); return shape;
}

/** Reads and clears the active PDF text selection inside `root`, scanning only rendered pages with a text layer. */
export function takePdfSelection(root: ParentNode | null = document, givenPages?: HTMLElement[]): {
  fragments: AnnotationFragment[]; text: string;
} | null {
  if (!root) return null;
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  let pages = givenPages;
  if (!pages) {
    const common = range.commonAncestorContainer;
    const single = (common instanceof Element ? common : common.parentElement)?.closest<HTMLElement>('[data-page-number]');
    if (single && root.contains(single) && single.querySelector('.pdf-text-layer')) pages = [single];
    else {
      pages = [];
      for (const page of root.querySelectorAll<HTMLElement>('[data-page-number]')) {
        if (page.querySelector('.pdf-text-layer') && !page.closest('[aria-hidden="true"]')) pages.push(page);
      }
    }
  }
  const fragments = selectedPdfFragments(pages, range);
  if (!fragments.length) return null;
  const text = selection.toString().replace(/\s+/gu, ' ').trim().slice(0, 2_000);
  selection.removeAllRanges();
  return { fragments, text };
}
/** The renderer owns page DOM. Marks never paint the source canvas or modify its text. */
export function attachPdfAnnotationLayer(scroller: HTMLElement, pages: HTMLElement[], read: () => PdfAnnotationEditorPort) {
  const overlays=new Map<HTMLElement,SVGSVGElement>();
  const groups=new Map<string,{ mark:PdfAnnotation; selected:boolean; nodes:SVGGElement[]; fragments:AnnotationFragment[] }>();
  const overlay=(page:HTMLElement)=>{
    let svg=overlays.get(page); if(svg?.parentNode === page) return svg;
    svg=document.createElementNS(NS,'svg');
    svg.setAttribute('viewBox','0 0 1 1'); svg.setAttribute('preserveAspectRatio','none'); svg.setAttribute('aria-hidden','true');
    svg.dataset.pdfAnnotations='true';
    Object.assign(svg.style,{position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none',zIndex:'2',mixBlendMode:'multiply'});
    page.appendChild(svg); overlays.set(page,svg); return svg;
  };
  const priorCursor=scroller.style.cursor;
  const update=(pageNumber?: number)=>{
    const port=read(), ids=new Set(port.marks.map(mark=>mark.id));
    scroller.style.cursor=port.disabled ? 'default' : port.tool === 'draw' ? 'crosshair' : 'auto';
    for(const [id,entry] of groups) if(!ids.has(id)) { entry.nodes.forEach(node=>node.remove()); groups.delete(id); }
    for(const mark of port.marks) {
      if(pageNumber && !mark.fragments.some(fragment=>fragment.pageNumber===pageNumber))continue;
      const selected=mark.id===port.selectedId, old=groups.get(mark.id);
      if(old?.mark===mark && old.nodes.every(node=>node.isConnected)) {
        if (old.selected !== selected) {
          for (const node of old.nodes) for (const rect of node.children) styleSelectionRect(rect, mark, selected);
          old.selected = selected;
        }
        continue;
      }
      old?.nodes.forEach(node=>node.remove());
      const nodes:SVGGElement[]=[], fragments:AnnotationFragment[]=[];
      for(const fragment of mark.fragments) {
        const page=pages[fragment.pageNumber-1]; if(!page) continue;
        const group=document.createElementNS(NS,'g'); group.dataset.annotationId=mark.id; overlay(page).appendChild(group);
        // The page's size from its data, not its box: reading the box after drawing the last mark
        // laid the whole viewer out again for every mark.
        const rects=mark.kind==='highlight' ? annotationLineBands(fragment.rects,
          Number(page.dataset.pdfWidth),Number(page.dataset.pdfHeight)) : fragment.rects;
        fragments.push({pageNumber:fragment.pageNumber,rects});
        for(const r of rects) rectangle(group,r,`rgb(${mark.rgb.map(v=>Math.round(v*255)).join(' ')})`,
          Math.min(1,mark.opacity+(selected ? .1 : 0)),selected && mark.kind==='margin');
        nodes.push(group);
      }
      groups.set(mark.id,{mark,selected,nodes,fragments});
    }
    for(const [page,svg] of overlays) if(!svg.childNodes.length) { svg.remove(); overlays.delete(page); }
  };
  let drag: {page:HTMLElement;x:number;y:number;clientX:number;clientY:number;pointerId:number;preview?:SVGRectElement}|undefined;
  const down=(event:PointerEvent)=>{
    const port=read();
    if(port.disabled || event.button!==0 || !event.isPrimary) return;
    const page=event.target instanceof Element ? event.target.closest<HTMLElement>('[data-page-number]') : null;
    if(!page || pages[Number(page.dataset.pageNumber)-1]!==page) return;
    const [x,y]=point(page,event.clientX,event.clientY);
    drag={page,x,y,clientX:event.clientX,clientY:event.clientY,pointerId:event.pointerId};
    if(port.tool === 'draw') {
      event.preventDefault(); window.getSelection()?.removeAllRanges(); scroller.setPointerCapture(event.pointerId);
    }
  };
  const area=(event:PointerEvent):AnnotationRect|null=>{
    if(!drag) return null; const [x,y]=point(drag.page,event.clientX,event.clientY);
    return [Math.min(x,drag.x),Math.min(y,drag.y),Math.max(x,drag.x),Math.max(y,drag.y)];
  };
  const move=(event:PointerEvent)=>{
    if(!drag || drag.pointerId!==event.pointerId || read().tool !== 'draw') return;
    const rect=area(event); drag.preview?.remove();
    if(rect && validRect(rect)) drag.preview=rectangle(overlay(drag.page),rect,'#ffe270',.35,true);
  };
  const cancel=()=>{
    if(!drag) return; drag.preview?.remove();
    if(scroller.hasPointerCapture(drag.pointerId)) scroller.releasePointerCapture(drag.pointerId);
    drag=undefined;
  };
  const up=(event:PointerEvent)=>{
    const port=read();
    if(!drag || drag.pointerId!==event.pointerId) return;
    const start=drag, rect=area(event);
    const moved=Math.hypot(event.clientX-start.clientX,event.clientY-start.clientY)>3; cancel();
    if(port.disabled) return;
    if(port.tool==='draw') {
      if(!moved || !rect || !validRect(rect)) return;
      const fragments=[{pageNumber:Number(start.page.dataset.pageNumber),rects:[rect]}];
      port.onCreate(fragments,'');
      return;
    }
    const selection=window.getSelection();
    if(selection?.rangeCount && !selection.isCollapsed && port.tool==='highlight') {
      const taken = takePdfSelection(scroller, pages);
      if (taken) port.onCreate(taken.fragments, taken.text);
    } else if(!moved && (!selection || selection.isCollapsed)) {
      const [x,y]=point(start.page,event.clientX,event.clientY);
      const tolerance = 5 / start.page.getBoundingClientRect().width;
      const hits=port.marks.filter(mark=>markContains({...mark,fragments:groups.get(mark.id)?.fragments ?? mark.fragments},Number(start.page.dataset.pageNumber),x,y) ||
        mark.kind==='margin' && mark.fragments.some(fragment=>
          fragment.pageNumber===Number(start.page.dataset.pageNumber) && fragment.rects.some(r=>
            x>=r[0]-tolerance && x<=r[2]+tolerance && y>=r[1] && y<=r[3])));
      const index=hits.findIndex(mark=>mark.id===port.selectedId);
      // Cycle overlapping marks rather than making an inner quote impossible to select.
      scroller.focus({preventScroll:true});
      port.onSelect(hits.length ? hits[(index+1)%hits.length].id : null);
    }
  };
  scroller.addEventListener('pointerdown',down); scroller.addEventListener('pointermove',move);
  window.addEventListener('pointerup',up); scroller.addEventListener('pointercancel',cancel);
  update();
  return {update, destroy:()=>{
    cancel(); scroller.style.cursor=priorCursor;
    scroller.removeEventListener('pointerdown',down); scroller.removeEventListener('pointermove',move);
    window.removeEventListener('pointerup',up); scroller.removeEventListener('pointercancel',cancel);
    overlays.forEach(svg=>svg.remove()); groups.clear(); overlays.clear();
  }};
}
export function focusPdfAnnotation(scroller:HTMLElement,pages:HTMLElement[],mark:PdfAnnotation) {
  const fragment=mark.fragments[0],page=pages[fragment.pageNumber-1]; if(!page) return;
  const b=page.getBoundingClientRect(),c=scroller.getBoundingClientRect(),r=fragment.rects[0];
  scroller.scrollTo({top:Math.max(0,scroller.scrollTop+b.top-c.top+b.height*(r[1]+r[3])/2-scroller.clientHeight/2),
    left:Math.max(0,scroller.scrollLeft+b.left-c.left+b.width*(r[0]+r[2])/2-scroller.clientWidth/2),behavior:'instant'});
}

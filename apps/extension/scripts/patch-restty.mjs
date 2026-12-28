/**
 * Build-time patches applied to the vendored restty bundle
 * (`node_modules/restty/dist/restty.esm.js` → `vendor/restty.esm.js`).
 *
 * restty 0.3.2 gates every render tick behind DEC synchronized output (`?2026h` /
 * `?2026l`). Resizing the webview or scrolling with the wheel updates the WASM
 * viewport and canvas backing store, but the paint is skipped until the TUI
 * closes the synchronized frame. With a TUI holding `?2026h` open while streaming
 * this leaves the old-width frame squashed into the new canvas and makes wheel
 * scrolling look frozen. Allow local interactions (recent resize / scroll input)
 * to paint immediately; PTY output keeps waiting for `?2026l`.
 *
 * Also ports the zero-size guard from restty PR #41: a hidden webview
 * (`display: none` → 0×0 rect) must not collapse the grid to 1×1 and resize the
 * PTY to one column.
 *
 * Also enhances primary-screen scrollback selection interactions: wider
 * distance-accelerated edge autoscroll, Shift+Click selection extension,
 * Shift+Wheel deltaX fallback (macOS/Chromium), immediate focus refresh on
 * wheel scroll during drag, dynamic scrollback row bounds, and minimal
 * interaction API hooks (`scrollViewportByLines`, `getScrollMetrics`,
 * `isAltScreen`) for local keyboard paging and alt-screen preview hints.
 */

const SCROLL_REPAINT_WINDOW_MS = 200;

export const RESTTY_PATCHES = [
  {
    name: "render during synchronized output for resize/scroll interactions",
    find: "isSynchronizedOutput:()=>e.inputHandler.isSynchronizedOutput?.()??!1,tickWebGPU:A.tickWebGPU,tickWebGL:A.tickWebGL}",
    replace:
      "isSynchronizedOutput:()=>{if(!(e.inputHandler.isSynchronizedOutput?.()??!1))return!1;let o=performance.now(),c=t.resizeState.lastAt||0,u=e.interaction?.scrollbarState?.lastInputAt||0;return!(o-c<=A.RESIZE_ACTIVE_MS||u>0&&o-u<=" +
      SCROLL_REPAINT_WINDOW_MS +
      ")},tickWebGPU:A.tickWebGPU,tickWebGL:A.tickWebGL}"
  },
  {
    name: "ignore zero-sized canvas measurements",
    find: "g=d.getBoundingClientRect(),E=Math.max(1,Math.floor(g.width*p)),h=Math.max(1,Math.floor(g.height*p));",
    replace:
      "g=d.getBoundingClientRect();if(g.width<=0||g.height<=0)return;let E=Math.max(1,Math.floor(g.width*p)),h=Math.max(1,Math.floor(g.height*p));"
  },
  {
    name: "widen drag autoscroll edge zone",
    find: "var wo=1,lS=15;",
    replace: "var wo=28,lS=15;"
  },
  {
    name: "accelerate drag autoscroll based on edge distance",
    find: "let e0=e.getBoundingClientRect();if(e0.height<=0)return 0;if(V.clientY<=e0.top+wo)return-1;if(V.clientY>=e0.bottom-wo)return 1;return 0}",
    replace:
      "let e0=e.getBoundingClientRect();if(e0.height<=0)return 0;let resttyEdge=Math.min(wo,e0.height*.2);if(V.clientY<=e0.top+resttyEdge){let resttyOver=e0.top-V.clientY;return-(resttyOver>0?Math.min(6,1+Math.floor(resttyOver/24)):.5)}if(V.clientY>=e0.bottom-resttyEdge){let resttyOver=V.clientY-e0.bottom;return resttyOver>0?Math.min(6,1+Math.floor(resttyOver/24)):.5}return 0}"
  },
  {
    name: "extend existing selection on Shift+Click",
    find: "if(V.button!==0)return;V.preventDefault();let n0=E(h(V));I(n0),b.pendingPointerId=V.pointerId,b.pendingCell=n0,b.startedWithActiveSelection=a.active}",
    replace:
      "if(V.button!==0)return;V.preventDefault();let n0=E(h(V));if(V.shiftKey&&a.active&&a.anchor){j(a.anchor,V.pointerId),a.focus=n0,w(V),I(null),q(),B();return}I(n0),b.pendingPointerId=V.pointerId,b.pendingCell=n0,b.startedWithActiveSelection=a.active}"
  },
  {
    name: "accept onAfterWheel hook in pointer aux handlers",
    find: "function Oo(x){let{inputHandler:e,shouldRoutePointerToAppMouse:t,scrollViewportByWheel:r=()=>{},getWasmReady:n",
    replace:
      "function Oo(x){let{inputHandler:e,shouldRoutePointerToAppMouse:t,scrollViewportByWheel:r=()=>{},onAfterWheel:resttyOnAfterWheel=()=>{},getWasmReady:n"
  },
  {
    name: "invoke onAfterWheel after local wheel scroll",
    find: "onWheel:(h)=>{if(t(h.shiftKey)){if(e.sendMouseEvent(\"wheel\",h)){h.preventDefault();return}}if(!n()||!A()||!a().cellH)return;r(h),h.preventDefault()}",
    replace:
      "onWheel:(h)=>{if(t(h.shiftKey)){if(e.sendMouseEvent(\"wheel\",h)){h.preventDefault();return}}if(!n()||!A()||!a().cellH)return;r(h),resttyOnAfterWheel(h),h.preventDefault()}"
  },
  {
    name: "update drag focus immediately after wheel scroll",
    find: "x0=Oo({inputHandler:_,shouldRoutePointerToAppMouse:K,scrollViewportByWheel:g,getWasmReady:k",
    replace:
      "x0=Oo({inputHandler:_,shouldRoutePointerToAppMouse:K,scrollViewportByWheel:g,onAfterWheel:(V)=>{if(M=V.clientX,D=V.clientY,a.dragging)a.focus=E(h({clientX:M,clientY:D})),I(null),q(),B()},getWasmReady:k"
  },
  {
    name: "fallback to deltaX for Shift+Wheel vertical scrolling",
    find: "y=(B)=>{let{cellH:I,rows:v}=A();if(!I)return;if(B.deltaMode===0){let S=B.deltaY*2,F=u+S;if(Math.abs(F)<I){u=F,h();return}let P=F/I;if(u=F-Math.trunc(P)*I,P)m(Math.trunc(P));return}if(u=0,B.deltaMode===1){let S=B.deltaY>0?Math.max(B.deltaY,1):Math.min(B.deltaY,-1);m(S*3);return}let C=v>0?v:24;m(B.deltaY*C)}",
    replace:
      "y=(B)=>{let{cellH:I,rows:v}=A();if(!I)return;let resttyDy=B.shiftKey&&B.deltaY===0&&B.deltaX!==0?B.deltaX:B.deltaY;if(B.deltaMode===0){let S=resttyDy*2,F=u+S;if(Math.abs(F)<I){u=F,h();return}let P=F/I;if(u=F-Math.trunc(P)*I,P)m(Math.trunc(P));return}if(u=0,B.deltaMode===1){let S=resttyDy>0?Math.max(resttyDy,1):Math.min(resttyDy,-1);m(S*3);return}let C=v>0?v:24;m(resttyDy*C)}"
  },
  {
    name: "scale selection shift row clamp to scrollback total",
    find: "let{rows:I}=A(),v=Math.max(1024,(I||24)*128);",
    replace:
      "let{rows:I}=A(),resttyHandle=b(),resttyExports=i(),resttyTotal=resttyHandle&&resttyExports?.restty_scrollbar_total?resttyExports.restty_scrollbar_total(resttyHandle)||0:0,v=Math.max(1024,(I||24)*128,resttyTotal+(I||24));"
  },
  {
    name: "expose scrollViewportByLines and getScrollMetrics from interaction runtime",
    find: "updateImePosition:w,syncScrollbar:S.syncScrollbar,bindCanvasEvents:Q}}",
    replace:
      "updateImePosition:w,syncScrollbar:S.syncScrollbar,scrollViewportByLines:S.scrollViewportByLines,getScrollMetrics:()=>{let resttyHandle=s(),resttyExports=u();if(!resttyHandle||!resttyExports?.restty_scrollbar_total)return{total:0,offset:0,len:i().rows||0};let resttyTotal=resttyExports.restty_scrollbar_total(resttyHandle)||0,resttyLen=resttyExports.restty_scrollbar_len?resttyExports.restty_scrollbar_len(resttyHandle):i().rows||0,resttyOffset=resttyExports.restty_scrollbar_offset?resttyExports.restty_scrollbar_offset(resttyHandle):0;return{total:resttyTotal,offset:resttyOffset,len:resttyLen}},bindCanvasEvents:Q}}"
  },
  {
    name: "expose scroll and alt-screen helpers on public interaction API",
    find: "selectWordAtClientPoint:t.selectWordAtClientPoint,resize:r.resize,focus:r.focus,blur:r.blur,updateSize:r.updateSize}}",
    replace:
      "selectWordAtClientPoint:t.selectWordAtClientPoint,scrollViewportByLines:t.scrollViewportByLines,getScrollMetrics:t.getScrollMetrics,isAltScreen:()=>x.isAltScreen(),resize:r.resize,focus:r.focus,blur:r.blur,updateSize:r.updateSize}}"
  }
];

export function patchResttyBundle(source) {
  let output = source;
  for (const patch of RESTTY_PATCHES) {
    const matches = output.split(patch.find).length - 1;
    if (matches !== 1) {
      throw new Error(
        `restty patch "${patch.name}" expected exactly 1 anchor match, found ${matches}. ` +
          "Verify the restty bundle version before updating the patch."
      );
    }
    output = output.replace(patch.find, patch.replace);
  }
  return output;
}

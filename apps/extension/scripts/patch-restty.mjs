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

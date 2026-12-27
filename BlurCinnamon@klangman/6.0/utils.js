const GLib = imports.gi.GLib;
const Cogl = imports.gi.Cogl;
const Meta = imports.gi.Meta;
const Signals = imports.signals;

const UUID = "BlurCinnamon@klangman";

// Debugging output, off unless the log() call is uncommented
function debugMsg(...params) {
   //log(...params);
}

// In use for the effects, to prevent boilerplate code
function setup_params(outer_this, params) {
    // setup each parameter, either with the given or the default value
    for (const params_name in outer_this.constructor.default_params) {
        outer_this["_" + params_name] = null;
        outer_this[params_name] = params_name in params ?
            params[params_name] :
            outer_this.constructor.default_params[params_name];
    }
}

function get_shader_source(shader_filename) {
    let file_name = GLib.get_user_data_dir() + '/cinnamon/extensions/' + UUID + "/6.0/" + shader_filename;
    let [ok, content] = GLib.file_get_contents(file_name);
    return (new TextDecoder().decode(content));
}

// Muffin's ClutterOffscreenEffect sizes its texture from the actor's paint volume, but always
// sets the offscreen framebuffer's viewport to the size of the *stage*
// (clutter_offscreen_effect_pre_paint()). GL clips everything outside the viewport, so when
// the actor is about as wide (or tall) as the screen, e.g. a screen-wide window whose surface
// also holds a client-side shadow, the part of the texture past the stage size is never drawn
// and the right (or bottom) side of the effect disappears.
// Call this right after the parent pre_paint(): it widens the viewport around its centre by a
// whole number of pixels on each side and scales the projection's x and y down to match, so
// every actor pixel still lands on the same texture pixel, but the whole texture is covered.
let viewportErrorLogged = false;

// get_framebuffer() pins the offscreen framebuffer (and its texture) in VRAM until the JS garbage
// collector frees its wrapper (see extendOffscreenViewport()). When we had to fetch it, ask for a
// collection once the activity settles, or every FB_GC_MAX_DELAY_MS while it doesn't (a long resize of a
// window hanging off a screen edge makes a new texture every frame). A collection sweeps all of
// Cinnamon's JS and can take long enough to drop a frame, so it never runs on a fixed timer, only after
// we actually fetched a framebuffer. It runs from a main-loop source, never inside a paint.
const FB_GC_SETTLE_MS = 1000;
const FB_GC_MAX_DELAY_MS = 3000;
let fbGcTimeoutId = 0;
let fbGcPendingSince = 0;
let fbGcForced = false;

function scheduleFramebufferGC() {
    let now = GLib.get_monotonic_time() / 1000;
    if (!fbGcPendingSince)
        fbGcPendingSince = now;
    if (fbGcTimeoutId) {
        if (fbGcForced)
            return;   // already due as soon as the main loop gets to it
        GLib.source_remove(fbGcTimeoutId);
    }
    fbGcForced = (now - fbGcPendingSince >= FB_GC_MAX_DELAY_MS);
    fbGcTimeoutId = GLib.timeout_add(GLib.PRIORITY_LOW, fbGcForced ? 0 : FB_GC_SETTLE_MS, () => {
        fbGcTimeoutId = 0;
        fbGcPendingSince = 0;
        fbGcForced = false;
        imports.system.gc();
        return GLib.SOURCE_REMOVE;
    });
}

// Drop a pending collection, for disable()
function cancelFramebufferGC() {
    if (fbGcTimeoutId) {
        GLib.source_remove(fbGcTimeoutId);
        fbGcTimeoutId = 0;
    }
    fbGcPendingSince = 0;
    fbGcForced = false;
}

// True if the actor's paint box (what ClutterOffscreenEffect sizes its texture from) is inside the stage,
// in which case extendOffscreenViewport() has nothing to do.
function actorInsideStage(actor) {
    let stage = actor.get_stage();
    if (!stage)
        return false;
    let [ok, box] = actor.get_paint_box();
    if (!ok)
        return false;
    // Round outwards like the offscreen effect does. Touching the stage edge exactly is still inside: a blur
    // viewport clamped to the stage (a window over a panel at the screen edge) must take this early return.
    return Math.floor(box.x1) >= 0 && Math.floor(box.y1) >= 0 &&
           Math.ceil(box.x2) <= stage.width && Math.ceil(box.y2) <= stage.height;
}
function viewportExtension(start, size, fbSize) {
    // Pixels to add on each side so that [start - e, start + size + e] covers [0, fbSize]
    return Math.max(0, Math.ceil(start), Math.ceil(fbSize - (start + size)));
}
//
// actor (optional, the effect's actor): when its paint box lies inside the stage there is nothing to
// extend, so return without touching the framebuffer. That matters for memory, not just speed:
// get_framebuffer() hands JS a wrapper that keeps the offscreen framebuffer - and the texture it renders
// into - alive until the JS garbage collector runs. While the actor's size changes every frame (dragging
// a blurred window along a screen edge or over a panel, where the blur's expanded rect gets clamped to the
// stage; resizing a window) ClutterOffscreenEffect makes a new texture each frame, and every one of them
// stayed pinned in VRAM by its wrapper until the next GC, so VRAM climbed during the drag and only fell
// some time after it stopped.
function extendOffscreenViewport(paintContext, actor = null) {
    try {
        if (actor && actorInsideStage(actor))
            return;
        let fb = paintContext.get_framebuffer();
        scheduleFramebufferGC();
        let [vx, vy, vw, vh] = fb.get_viewport4fv();
        if (!(vw > 0 && vh > 0))
            return;
        let ex = viewportExtension(vx, vw, fb.get_width());
        let ey = viewportExtension(vy, vh, fb.get_height());
        if (ex === 0 && ey === 0)
            return;
        let newWidth = vw + 2 * ex, newHeight = vh + 2 * ey;
        // projection' = scale(vw / newWidth, vh / newHeight) * projection (scales NDC x/y)
        let projection = fb.get_projection_matrix();
        let scale = projection.copy();
        scale.init_identity();
        scale.scale(vw / newWidth, vh / newHeight, 1);
        let result = projection.copy();
        result.multiply(scale, projection);
        fb.set_projection_matrix(result);
        fb.set_viewport(vx - ex, vy - ey, newWidth, newHeight);
    } catch (e) {
        if (!viewportErrorLogged) {
            viewportErrorLogged = true;
            logError(e, "BlurCinnamon: couldn't extend the offscreen viewport");
        }
    }
}

// Shared notifier between this extension and the "Rounded Corners" extension, published as
// global.roundedCornersNotifier. Whichever extension loads first creates it, and neither ever removes
// it, so either can connect to it at any time, whatever the load order. Each extension disconnects only
// its own handlers. Rounded Corners emits:
//   "enabled"                     it started; metaWindow._roundedCornersRadius is now set on every window it rounds
//   "radius-changed" (metaWindow) that window's _roundedCornersRadius ([top, bottom] in logical pixels,
//                                 null where Rounded Corners isn't rounding those corners) was set, changed
//                                 or cleared (undefined)
//   "disabled"                    it stopped; no window has _roundedCornersRadius any more
// and keeps notifier.enabled true while it's running.
function getRoundedCornersNotifier() {
   let notifier = global.roundedCornersNotifier;
   if (!notifier || typeof notifier.connect !== "function" || typeof notifier.emit !== "function") {
      notifier = { enabled: false };
      Signals.addSignalMethods(notifier);
      global.roundedCornersNotifier = notifier;
   }
   return notifier;
}

// Shared notifier between this extension and the "Desktop Cube Reloaded" extension, published as
// global.desktopCubeNotifier. Whichever extension loads first creates it, and neither ever removes
// it, so either can use it at any time, whatever the load order. Each extension only clears or
// disconnects what it added itself.
//   notifier.active               true while the cube is shown. The window group (and with it the
//                                 desklet container and our desklet backgrounds) is hidden and only
//                                 drawn through the cube's clones.
//   notifier.deskletBlurProvider  set by BlurDesklets while desklets are blurred (see
//                                 BlurDesklets.createDeskletBlur()); the cube calls it for each
//                                 desklet on each cube face.
//   notifier.panelBlurProvider    set by BlurPanels while panels are blurred (see
//                                 BlurPanels.createPanelBlur()); the cube calls it for each panel
//                                 on each cube face, when it draws the panels on the faces.
// Desktop Cube emits "cube-starting" and "cube-finished" around the time it is shown. While it is
// shown, BlurPanels limits Dynamic panel blurs to the desktop window (see
// BlurPanels._onCubeStarting()).
function getCubeNotifier() {
   let notifier = global.desktopCubeNotifier;
   if (!notifier || typeof notifier.connect !== "function" || typeof notifier.emit !== "function") {
      notifier = { active: false, deskletBlurProvider: null, panelBlurProvider: null };
      Signals.addSignalMethods(notifier);
      global.desktopCubeNotifier = notifier;
   }
   return notifier;
}

// The window csd-background draws the wallpaper into on Wayland (see WallpaperTracker)
const WALLPAPER_WM_CLASS = "Csd-background";

function isWallpaperWindow(metaWindow) {
   return !!metaWindow && metaWindow.get_window_type() === Meta.WindowType.DESKTOP && metaWindow.get_wm_class() === WALLPAPER_WM_CLASS;
}

// True when background carries WallpaperTracker clones (Wayland, non-Transparent)
function hasStaticWallpaper(background) {
   return !!background._blurCinnamonWallpaperClones;
}

// True when Muffin can create the wallpaper actors itself (Cinnamon 6.8+, layer-shell wallpaper)
function hasLayerShellBackgrounds() {
   return typeof Meta.create_background_for_monitor === "function";
}

// Painting a window clone paints its source window, including that window's own blurred background
// and the window clones in it. If following those clones leads back to `background`, adding a clone
// of `source` to it would make the stage paint loop forever ("too much recursion" in UiActor.vfunc_paint,
// then a crash). createWindowClone() already removes the direct A <-> B case; this also catches longer
// loops (A -> B -> C -> A) left behind when only some backgrounds have been rescanned after a stacking
// change (i.e. restoring a minimized window). Returns the window backgrounds on the way, or null if
// there is no loop.
function findCloneLoop(background, source) {
   let seen = new Set();
   let visited = [];
   let stack = [source];
   let loop = false;
   while (stack.length) {
      let actor = stack.pop();
      if (!actor || seen.has(actor))
         continue;
      seen.add(actor);
      if (actor.contains(background))
         loop = true;
      let bg = actor._blurCinnamonDataWindow ? actor._blurCinnamonDataWindow.background : null;
      if (!bg || !bg._blurCinnamonWinClones)
         continue;
      visited.push(bg);
      for (const clone of bg._blurCinnamonWinClones)
         stack.push(clone.get_source());
   }
   return loop ? visited : null;
}

// Log that a clone of metaWindow was not added to background because of the loop findCloneLoop() found.
function logCloneLoop(background, metaWindow, loopBackgrounds) {
   let owner = background._blurCinnamonMetaWindowOwner;
   let names = loopBackgrounds.map( (bg) => bg._blurCinnamonMetaWindowOwner ? `"${bg._blurCinnamonMetaWindowOwner.get_title()}"` : bg._blurCinnamonName );
   log( `BlurCinnamon: not cloning "${metaWindow.get_title()}" into the background of ${owner ? `"${owner.get_title()}"` : background._blurCinnamonName}, it would paint itself through ${names.join(" -> ")}` );
}

// Geometry helpers shared by the blur classes and the code that builds what a Dynamic blur shows

// Cinnamon 6.8's xlet importer only exposes top-level var/function names (see importLocal() in
// extension.js), so anything here that is used from another file can't be a const, let or class.

const Main     = imports.ui.main;
const Meta     = imports.gi.Meta;

// Name the corner effect is added under, see getBackgroundClip()
var CORNER_EFFECT_NAME = "corner";

function rectOverlap(aX, aY, aX2, aY2, bX, bY, bX2, bY2) {
   if (aX < bX2 && aX2 > bX && // X-axis overlap
       aY < bY2 && aY2 > bY)   // Y-axis overlap
   {
      return true;
   }
   return false;
}

// The area a blur over the given visible rect may sample, as [x, y, width, height]: the box around the monitors
// the rect is on, or the whole stage when it is on none of them. The wallpaper is a single stage-sized image,
// so a blur that samples past the edge of its monitor picks up the wallpaper of the monitor next to it. For a
// rect on two monitors that don't line up, the box also takes in some of the stage that neither shows. Less
// than half a pixel on a monitor doesn't count: the rect of a window that is being animated isn't exact.
function getSamplingBounds(x, y, width, height) {
   let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
   for (let monitor of Main.layoutManager.monitors) {
      let monitorX2 = monitor.x + monitor.width;
      let monitorY2 = monitor.y + monitor.height;
      if (rectOverlap(x + 0.5, y + 0.5, x + width - 0.5, y + height - 0.5, monitor.x, monitor.y, monitorX2, monitorY2)) {
         x1 = Math.min(x1, monitor.x);
         y1 = Math.min(y1, monitor.y);
         x2 = Math.max(x2, monitorX2);
         y2 = Math.max(y2, monitorY2);
      }
   }
   if (x1 === Infinity)
      return [0, 0, global.stage.width, global.stage.height];
   return [x1, y1, x2 - x1, y2 - y1];
}

// The visible rect grown by margin on every side, then cut to the box around its monitors, as [x, y, width, height].
// Nothing outside the stage is ever cloned, so any part of the viewport out there would be transparent.
// The blur would then mix that transparency into the pixels near the screen edge, and every inner pass
// of the effect chain (blur passes, desaturate) stores partial alpha as a*a (see SNIPPET_CODE in
// effect_base.js), compounding pass after pass. The final pass then lets the unblurred scene behind show
// through over the blurred colour: a bright, glowing band along the screen edge wherever a window hangs
// off the screen (worst with Dual Kawase, which has the most passes). Cut to its monitors (see
// getSamplingBounds()), the FBO holds only real, opaque content, and the shaders' own edge clamp applies at
// their edges, including an edge shared with another monitor, so the blur doesn't take in that monitor's
// wallpaper. The corner effect's clip stays the full visible rect, so off-screen corners stay off screen.
// bounds is the rect to cut to, in the coordinates of x and y: the rect's sampling bounds, unless those
// aren't stage coordinates.
function getExpandedRect(x, y, width, height, margin, bounds = getSamplingBounds(x, y, width, height)) {
   if (![x, y, width, height, margin, ...bounds].every(Number.isFinite) || width <= 0 || height <= 0)
      return [0, 0, 0, 0];

   margin = Math.max(0, margin);
   let x1 = Math.max(Math.ceil(bounds[0]), Math.floor(x - margin));
   let y1 = Math.max(Math.ceil(bounds[1]), Math.floor(y - margin));
   let x2 = Math.min(Math.floor(bounds[0] + bounds[2]), Math.ceil(x + width + margin));
   let y2 = Math.min(Math.floor(bounds[1] + bounds[3]), Math.ceil(y + height + margin));

   // Entirely off the stage: nothing to show
   if (x2 <= x1 || y2 <= y1)
      return [0, 0, 0, 0];

   return [x1, y1, x2 - x1, y2 - y1];
}

function getBackgroundClip(background) {
   // When a background has been wrapped in a "viewport" actor (see
   // BlurBase._createBackgroundAndEffects's useViewport), the corner/blur/desaturate effects live on
   // the viewport instead, and background itself carries a plain Clutter clip matching the viewport's
   // *expanded* rect (the visible rect plus the blur's sampling margin - see _applyBackgroundClip()).
   // That expanded rect is what CloneManager must use to decide which windows need cloning, since the
   // blur samples the whole margin, not just the visible rect.
   if (background._blurCinnamonViewport)
      return background.get_clip();
   let effect = background.get_effect(CORNER_EFFECT_NAME);
   let clip;
   if (effect) {
      clip = effect.clip;
   } else {
      clip = background.get_clip();
   }
   return clip;
}

// Stage position of an actor, from the x/y properties of it and its ancestors, ignoring any
// scale/pivot. BMW containers are never scaled or rotated, and x/y (unlike the allocation) are up
// to date as soon as BMW moves them from its timeline, so the clone never lags a frame behind.
// Also used, through _stageTransform(), to position a window's blur inside its compositor actor.
function _stagePosition(actor) {
   let x = 0, y = 0;
   for (let a = actor ; a && a !== global.stage ; a = a.get_parent()) {
      x += a.x;
      y += a.y;
   }
   return [x, y];
}

// Where a window actor draws its contents, as [ox, oy, sx, sy]: a point (x, y) in the actor's
// coordinates lands on the stage at (ox + sx*x, oy + sy*y). On top of _stagePosition() this follows
// what Cinnamon's window animations change: the actor's scale around its pivot point (open, close,
// minimize) and its translation (animated size change). Like _stagePosition() it reads properties,
// which are current as soon as a transition advances, while the allocation only catches up at the
// next layout. Rotation is not followed.
//
// An actor with an opacity of 0 isn't drawn itself. What can still show it is a clone, which draws its
// source without the source's transform: BMW animates a clone of the window that way, placed at
// the actor's position, while the actor keeps the scale Cinnamon's own animation started with.
// So only the position counts then.
function _stageTransform(actor) {
   let [ox, oy] = _stagePosition(actor);
   if (actor.opacity === 0)
      return [ox, oy, 1, 1];
   let sx = actor.scale_x, sy = actor.scale_y;
   let pivot = actor.pivot_point;
   ox += actor.translation_x + pivot.x * actor.width * (1 - sx);
   oy += actor.translation_y + pivot.y * actor.height * (1 - sy);
   return [ox, oy, sx, sy];
}

// What changes _stageTransform() without changing the actor's allocation. A hidden actor isn't
// allocated, and one that is moved and hidden before the next layout doesn't notify its new position,
// hence notify::visible.
var STAGE_TRANSFORM_SIGNALS = ["notify::position", "notify::scale-x", "notify::scale-y", "notify::translation-x", "notify::translation-y",
                               "notify::pivot-point", "notify::opacity", "notify::visible"];

// The window manager signals, besides "switch-workspace", after which Cinnamon may move a window actor with a
// transition of x or y (e.g. the "fly" effects). Each is emitted with that actor.
var WINDOW_EFFECT_SIGNALS = ["map", "minimize", "unminimize", "destroy"];

// A window's frame rect in its actor's coordinates. While the actor doesn't draw the window at its
// current size it draws the frame where it was, so this returns lastRect (what this returned before)
// then. The actor can be behind: Muffin freezes it until the client has redrawn for a resize. Its own
// size doesn't always tell: while an open or minimize animation runs Muffin leaves it at the size it
// had, and only the texture it draws gets the window's new size (and emits "size-changed"). Nor does
// the texture's size alone, which Muffin divides by the scale of a Wayland buffer. So either one will
// do. And a closing window is no longer managed: it has lost its decorations, and Muffin has given a
// maximized one its unmaximized frame rect back, while the actor draws the window as it was until the
// close animation ends.
function _frameInActorCoordinates(metaWindow, actor, lastRect) {
   let frameRect = metaWindow.get_frame_rect();
   let bufferRect = metaWindow.get_buffer_rect();
   if (lastRect) {
      let texture = actor.get_texture();
      let [hasSize, width, height] = texture ? texture.get_preferred_size() : [false];
      let drawsCurrentSize = (actor.width === bufferRect.width && actor.height === bufferRect.height) ||
                             (hasSize && width === bufferRect.width && height === bufferRect.height);
      if (metaWindow.get_compositor_private() !== actor || !drawsCurrentSize)
         return lastRect;
   }
   return { x: frameRect.x - bufferRect.x, y: frameRect.y - bufferRect.y, width: frameRect.width, height: frameRect.height };
}

// A stage rect in a window actor's coordinates (see _stageTransform()), as [x, y, width, height], for
// getExpandedRect() to cut a viewport inside that actor to. Muffin leaves part of an effect's texture
// undrawn when the texture is larger than the stage (see Utils.extendOffscreenViewport()), which a
// viewport inside a scaled-down actor could be. So the rect is never larger than the stage itself: it
// is then the part of the given rect around (centerX, centerY).
function _stageRectInActorCoordinates([ox, oy, sx, sy], [stageX, stageY, stageWidth, stageHeight], centerX, centerY) {
   let limit = (start, size, maxSize, center) => {
      if (size <= maxSize)
         return [start, size];
      return [Math.min(Math.max(center - maxSize / 2, start), start + size - maxSize), maxSize];
   };
   let [x, width] = limit((stageX - ox) / sx, stageWidth / sx, global.stage.width, centerX);
   let [y, height] = limit((stageY - oy) / sy, stageHeight / sy, global.stage.height, centerY);
   return [x, y, width, height];
}

// True when the panel is hidden because its monitor has a fullscreen window. Cinnamon still shows panels over a
// fullscreen window in some cases (e.g. while the menu or Alt-Tab is open on that monitor, or a raised panel on 6.8+).
// Its Chrome tracks that with skip_paint on Main.uiGroup rather than the actor's visibility, so follow that.
function panelHiddenByFullscreen(panel) {
   if (!global.display.get_monitor_in_fullscreen(panel.monitorIndex))
      return false;
   if (typeof Main.uiGroup.get_skip_paint === "function")
      return Main.uiGroup.get_skip_paint(panel.actor);
   return true;
}

// The panel's visible rect in its parent's coordinates, as [x, y, width, height]. Read from the allocation box,
// not x/y/get_width()/get_height(): while a relayout is pending those return the fixed position/size the panel
// code set, which still includes CSS margins (e.g. "margin-left: 100px" to shrink the panel), so the blur would
// extend past the panel's ends. A relayout that leaves the allocation unchanged emits no notify::allocation,
// so that wrong clip would stick until something else re-clipped. The allocation box is the last real layout:
// if the pending relayout changes it, notify::allocation follows and re-clips (see connectDeferredClip()).
// get_allocation_box() is untransformed, which matches the old x/y/width/height semantics (Centered Cinnamon
// Dock's scale-to-zero is handled by _syncPanelOpacity(), not the clip). get_width()/get_height() in the
// fallback: Cinnamon 6.8's Panel overrides the height property (deprecated, and it returns the applet zone size).
function getPanelRect(actor) {
   if (actor.has_allocation() || actor.get_allocation_box().get_width() > 0) {
      let box = actor.get_allocation_box();
      return [box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1];
   }
   // Never allocated yet: take the requested geometry minus the theme margins; notify::allocation corrects it
   let left = actor.margin_left || 0, right = actor.margin_right || 0;
   let top = actor.margin_top || 0, bottom = actor.margin_bottom || 0;
   return [actor.x + left, actor.y + top, actor.get_width() - (left + right), actor.get_height() - (top + bottom)];
}

// Keep a blur's clip in step with actor's geometry by calling fn() before the next stage relayout.
// notify::allocation is emitted inside the relayout, and repositioning/resizing our background, viewport
// or clones there leaves them (and their ancestors) needing an allocation when the stage updates its
// views right after ("Can't update stage views actor ... because it needs an allocation"). Clutter emits
// notify::position/notify::size when the actor's fixed position/size is set (i.e. a panel's auto-hide
// slide, a menu being placed), before the relayout, so for those the deferred call still lands in the
// frame that draws the change; only layout-driven size changes are picked up a frame later. Calls are
// coalesced to one per frame, and dropped once signalManager no longer has these handlers connected.
function connectDeferredClip(signalManager, actor, fn) {
   let laterId = 0;
   const queue = () => {
      if (laterId)
         return;
      laterId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
         laterId = 0;
         if (signalManager.isConnected("notify::allocation", actor, queue))
            fn();
         return false;
      });
   };
   signalManager.connect(actor, "notify::allocation", queue);
   signalManager.connect(actor, "notify::position", queue);
   signalManager.connect(actor, "notify::size", queue);
}

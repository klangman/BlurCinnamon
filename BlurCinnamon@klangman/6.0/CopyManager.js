// The other way (see CloneManager.js for the first) to get what a Dynamic blur shows: a copy of the pixels that
// Muffin has already drawn behind it in the frame being painted. attachCopy() sets that up for a background, and
// CopyManager makes sure that the background is painted again when what is behind it changes.

const Clutter = imports.gi.Clutter;
const Cogl    = imports.gi.Cogl;
const GObject = imports.gi.GObject;
const Main    = imports.ui.main;
const Meta    = imports.gi.Meta;

// See importLocal() in extension.js. The xlet importer only exposes top-level var/function names, so
// CopyManager has to be a var, not a class declaration.
const Me = (typeof global !== 'undefined' && imports.ui.extension.getCurrentExtension) ?
              imports.ui.extension.getCurrentExtension() : null;
function importLocal(name) {
   return Me ? Me.imports[name] : require("./" + name);
}

const Utils    = importLocal("utils");
const Geometry = importLocal("geometry");

const debugMsg = Utils.debugMsg;

const GTYPE_SUFFIX = Math.floor(Math.random() * 100000) + 1;

var CAPTURE_EFFECT_NAME = "blurcinnamon-capture";
const LAYER_EFFECT_NAME = "blurcinnamon-layer";

// Muffin's Cogl has the older name of this function, and only this deprecated way to make an empty texture from JS
const blitFramebuffer = Cogl.Framebuffer.prototype.blit ? (src, ...args) => src.blit(...args) : Cogl.blit_framebuffer;
const newTexture = (Cogl.Texture && Cogl.Texture.new_with_size) || Cogl.texture_new_with_size;
const TEXTURE_FORMAT = (Cogl.PixelFormat && Cogl.PixelFormat.RGBA_8888_PRE) || 147;   // The enum isn't always exposed
const HAS_STAGE_VIEWS = typeof Clutter.Actor.prototype.peek_stage_views === "function";

// Whether copying works here. Without peek_stage_views() (Cinnamon 6.6) the position in the framebuffer isn't known
// on Wayland, where every monitor has a framebuffer of its own. On X11 there is one, with the size of the stage.
function isSupported() {
   return !!blitFramebuffer && !!newTexture && (HAS_STAGE_VIEWS || !Meta.is_wayland_compositor());
}

// The view that actor is drawn on, as {fb, layout, scale}: a point (x, y) of the stage is at
// ((x - layout.x) * scale, (y - layout.y) * scale) in its framebuffer. That is also the framebuffer to copy from when
// something above actor in the scene is painted into an offscreen one, which doesn't have what is behind it.
function getSourceView(actor, paintContext, x, y) {
   if (!HAS_STAGE_VIEWS)
      return { fb: paintContext.get_framebuffer(), layout: {x: 0, y: 0}, scale: 1 };
   let view = actor.peek_stage_views()[0];
   // An actor that has only just been shown may not know its views yet: look for the one that has the point (x, y)
   if (!view) {
      view = global.stage.peek_stage_views().find( ({layout}) => x >= layout.x && x < layout.x + layout.width &&
                                                                 y >= layout.y && y < layout.y + layout.height );
      if (!view)
         return null;
   }
   // Not get_layout(): it has no annotations, so it can't return anything to JS
   return { fb: view.get_framebuffer(), layout: view.layout, scale: view.get_scale() };
}

// What a copy is made into: {texture, offscreen, pipeline, width, height}. Tooltips, menus and the like come and go all
// the time in all sizes, and a texture that isn't used any more stays in VRAM until the garbage collector frees its JS
// wrapper. So they are larger than needed, for the next size, and kept for the next background when they are released.
const BUFFER_STEP = 128;
const MAX_SPARE_BUFFERS = 3;
let spareBuffers = [];

function roundUp(size) {
   return Math.ceil(size / BUFFER_STEP) * BUFFER_STEP;
}

// Whether a buffer has room for width x height without being far larger than that
function bufferFits(buffer, width, height) {
   return buffer.width >= width && buffer.height >= height &&
          buffer.width * buffer.height <= 4 * roundUp(width) * roundUp(height);
}

function acquireBuffer(width, height, context) {
   const idx = spareBuffers.findIndex( (spare) => bufferFits(spare, width, height) );
   if (idx !== -1)
      return spareBuffers.splice(idx, 1)[0];
   const buffer = { width: roundUp(width), height: roundUp(height) };
   buffer.texture = newTexture(buffer.width, buffer.height, Cogl.TextureFlags.NO_SLICING | Cogl.TextureFlags.NO_AUTO_MIPMAP, TEXTURE_FORMAT);
   buffer.offscreen = Cogl.Offscreen.new_with_texture(buffer.texture);
   buffer.offscreen.allocate();
   buffer.pipeline = Cogl.Pipeline.new(context);
   buffer.pipeline.set_layer_texture(0, buffer.texture);
   return buffer;
}

function releaseBuffer(buffer) {
   spareBuffers.push(buffer);
   if (spareBuffers.length > MAX_SPARE_BUFFERS) {
      spareBuffers.shift();
      Utils.scheduleFramebufferGC();
   }
}

// For when the extension is disabled
function dropSpareBuffers() {
   spareBuffers = [];
}

// Burn-My-Windows draws some of its effects above all of the windows (see the comment on it in CloneManager.js), and the
// windows that are above the animated one again on top of that, as clones in a layer. So such a window is painted twice in
// a frame, and what is behind it the second time, which is the one that the user sees, is different.
//
// That layer comes right after the one with the animated window, in both ways that Burn-My-Windows builds them
// (LayeredEffect.create() and _setupEffect() there).
function getLayersAboveEffects() {
   const layers = [];
   for (const actor of global.get_window_actors()) {
      const container = actor._bmwEffectContainer;
      const layer = container && container.get_stage() ? container.get_next_sibling() : null;
      if (layer)
         layers.push(layer);
   }
   return layers;
}

// The layer of those that is being painted now, if any
let paintingLayer = null;

// Goes on such a layer, to keep paintingLayer up to date
const LayerEffect = GObject.registerClass({
   GTypeName: `BlurCinnamonLayerEffect_${GTYPE_SUFFIX}`
}, class LayerEffect extends Clutter.Effect {
   vfunc_paint(paintContext, flags) {
      const actor = this.get_actor();
      const previous = paintingLayer;
      paintingLayer = actor;
      try {
         actor.continue_paint(paintContext);
      } finally {
         paintingLayer = previous;
      }
   }
});

// Copies what is behind the viewport it is on, into copy.buffer (see attachCopy()). It draws nothing itself.
//
// This has to be the first effect of the viewport, before the corner effect. The others are offscreen effects: once
// the first of those paints, the current framebuffer is its own, and the copy would have to be drawn into that.
//
// Only copies when the viewport is dirty. When it isn't, it is just painted again because something else in the same
// place was: the blur effect then draws the result it still has and wouldn't look at a new copy. Such a frame may also
// have redrawn only a part of what is behind the viewport, so the rest of a copy would have the blur itself in it.
// A dirty viewport has queued a redraw of its whole area, which includes the margin that the blur samples.
const CaptureEffect = GObject.registerClass({
   GTypeName: `BlurCinnamonCaptureEffect_${GTYPE_SUFFIX}`
}, class CaptureEffect extends Clutter.Effect {
   vfunc_paint(paintContext, flags) {
      const actor = this.get_actor();
      const copy = this.copy;
      const dirty = !!(flags & Clutter.EffectPaintFlags.ACTOR_DIRTY);
      const layer = actor.is_in_clone_paint() ? paintingLayer : null;
      if (copy && !copy.failed && !copy.paused && (dirty || layer) && this._canCapture(actor, copy, layer)) {
         try {
            this._capture(actor, copy, paintContext, layer);
            // It was painted before in this frame, so the next effects would draw the result that they still have. This
            // makes them see a dirty actor. The redraw it queues doesn't start a frame, as one is being painted now.
            if (layer && !dirty)
               actor.queue_redraw();
         } catch (e) {
            copy.failed = true;   // Not on every frame
            global.logError(e, "BlurCinnamon: couldn't copy what is behind a blurred background");
         }
      }
      actor.continue_paint(paintContext);
   }

   // Keep the last copy when what belongs behind the viewport isn't drawn there now: when it is painted through a clone
   // or, for one that stays in place meanwhile, while the windows are hidden (Expo, Overview).
   // But Burn-My-Windows' clones, of the window that it animates and of those above that one, are at the window's own
   // place and above what is behind it.
   _canCapture(actor, copy, layer) {
      if (!global.window_group.visible)
         return !copy.keepWithoutWindows && !actor.is_in_clone_paint();
      return !actor.is_in_clone_paint() || !!layer || !!actor.get_parent()._bmwEffectContainer;
   }

   // layer: only copy the part inside of this actor, and keep the rest of the copy that was made earlier in the frame.
   // The window itself has been painted there since then.
   _capture(actor, copy, paintContext, layer) {
      const [x, y] = actor.get_transformed_position();
      const [width, height] = actor.get_transformed_size();
      if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
         return;
      const view = getSourceView(actor, paintContext, x + width / 2, y + height / 2);
      if (!view)
         return;
      const {fb, layout, scale} = view;
      const copyWidth = Math.ceil(width * scale);
      const copyHeight = Math.ceil(height * scale);
      if (copy.buffer && !bufferFits(copy.buffer, copyWidth, copyHeight)) {
         releaseBuffer(copy.buffer);
         copy.buffer = null;
         copy.rect = null;
      }
      if (!copy.buffer)
         copy.buffer = acquireBuffer(copyWidth, copyHeight, fb.get_context());

      // Only what is inside the framebuffer can be copied
      const left = Math.round((x - layout.x) * scale);
      const top = Math.round((y - layout.y) * scale);
      let x1 = Math.max(0, left), y1 = Math.max(0, top);
      let x2 = Math.min(fb.get_width(), left + copyWidth);
      let y2 = Math.min(fb.get_height(), top + copyHeight);
      const onlyLayer = !!layer && !!copy.rect;
      if (onlyLayer) {
         const [layerX, layerY] = layer.get_transformed_position();
         const [layerWidth, layerHeight] = layer.get_transformed_size();
         x1 = Math.max(x1, Math.ceil((layerX - layout.x) * scale));
         y1 = Math.max(y1, Math.ceil((layerY - layout.y) * scale));
         x2 = Math.min(x2, Math.floor((layerX + layerWidth - layout.x) * scale));
         y2 = Math.min(y2, Math.floor((layerY + layerHeight - layout.y) * scale));
      }
      if (x2 <= x1 || y2 <= y1)
         return;
      blitFramebuffer(fb, copy.buffer.offscreen, x1, y1, x1 - left, y1 - top, x2 - x1, y2 - y1);
      if (onlyLayer)
         return;
      // Not the parts that couldn't be copied (of a window that is partly off the screen): those still have whatever was
      // in the buffer before
      copy.rect = [x + (x1 - left) / scale, y + (y1 - top) / scale, x + (x2 - left) / scale, y + (y2 - top) / scale,
                   (x1 - left) / copy.buffer.width, (y1 - top) / copy.buffer.height,
                   (x2 - left) / copy.buffer.width, (y2 - top) / copy.buffer.height];
   }
});

// Draws the copy where it was made. For an actor in a background, whose coordinates are the stage's.
const DrawCopyEffect = GObject.registerClass({
   GTypeName: `BlurCinnamonDrawCopyEffect_${GTYPE_SUFFIX}`
}, class DrawCopyEffect extends Clutter.Effect {
   vfunc_paint(paintContext, flags) {
      const copy = this.copy;
      if (copy && copy.rect && !copy.paused)
         paintContext.get_framebuffer().draw_textured_rectangle(copy.buffer.pipeline, ...copy.rect);
      this.get_actor().continue_paint(paintContext);
   }
});

// Make background, a new one made for a viewport, show a copy of what is behind it at the bottom of its group.
// Returns the effect to add to the viewport before any other effect.
function attachCopy(background) {
   // buffer: what the copy is in, see acquireBuffer(). rect: where it belongs on the stage and where it is in the
   // buffer's texture, as [x1, y1, x2, y2, u1, v1, u2, v2], or null when there is no copy. failed: copying threw an
   // error. paused: neither copy nor draw it, see BlurBase._setCopyPaused(). keepWithoutWindows: don't make a new copy
   // while the windows are hidden. mappedId: signal of the viewport, see CopyManager.addBackground().
   const copy = { buffer: null, rect: null, failed: false, paused: false, keepWithoutWindows: false, mappedId: 0 };
   const group = background._blurCinnamonGroup;
   const actor = new Clutter.Actor({ reactive: false, width: group.width, height: group.height });
   const drawEffect = new DrawCopyEffect();
   drawEffect.copy = copy;
   actor.add_effect(drawEffect);
   group.insert_child_at_index(actor, 0);
   background._blurCinnamonCopy = copy;
   const captureEffect = new CaptureEffect();
   captureEffect.copy = copy;
   return captureEffect;
}

// Drop the copy that background has, if any. It gets a new one when its viewport is painted again.
function releaseCopy(background) {
   const copy = background._blurCinnamonCopy;
   if (!copy || !copy.buffer)
      return;
   releaseBuffer(copy.buffer);
   copy.buffer = null;
   copy.rect = null;
}

// A window's shadow is drawn outside of its actor, up to about this far
const SHADOW_REACH = 40;

// Paints the backgrounds that show a copy (see attachCopy()) again when something behind them changes, which a copy,
// unlike a clone, doesn't do by itself. Has the same methods as CloneManager, for the calls in extension.js.
//
// The windows, the desktop, the desklets and the wallpaper are all in global.window_group. Clutter emits "queue-redraw"
// on it for everything in it that is going to be redrawn, before the frame is painted and early enough for more
// redraws to be queued for that same frame. That includes the blurred backgrounds inside of windows. So a background
// is only painted again for what is below it: otherwise it would do that for itself, without end. A change below a
// stack of blurred windows goes up through all of them this way, in the same frame.
//
// The exception is a window above a background that moves, or that changes in another way that can uncover what is
// below it. Muffin doesn't paint what is hidden by an opaque window, so there a copy has whatever was in the framebuffer
// before, which must not stay in it once that part can be seen.
//
// Other extensions can draw right above that group and still below the backgrounds. Burn-My-Windows does for the effects
// that need more room than the window has (see the comment on it in CloneManager.js). So the same goes for the actors in
// Main.uiGroup between global.window_group and backgroundParent, the one that the backgrounds are in.
var CopyManager = class CopyManager {

   constructor(backgroundParent) {
      this._backgrounds = [];
      this._backgroundParent = backgroundParent;
      // The backgrounds that are already going to be painted again in this frame. Once is enough, as it is for the whole
      // viewport. It also makes sure that two of them can never keep redrawing each other, which would hang Cinnamon:
      // Clutter handles the redraws that are queued while it handles others until there are none left.
      this._redrawn = new Set();
      this._layersChecked = false;
      this._windowsAboveEffects = new Set();
      this._beforeUpdateId = global.stage.connect("before-update", () => {
         this._redrawn.clear();
         this._layersChecked = false;
      });
      this._uiRedrawId = Main.uiGroup.connect("queue-redraw", (group, origin) => {
         this._onUiQueueRedraw(origin);
         return false;
      });
      this._windowGroup = global.window_group;
      this._queueRedrawId = this._windowGroup.connect("queue-redraw", (group, origin) => {
         this._onQueueRedraw(origin);
         return false;   // Let it go on to the stage
      });
   }

   // For everything in Main.uiGroup, which includes the backgrounds themselves: those must not lead to another redraw
   _onUiQueueRedraw(origin) {
      if (!origin || !this._windowGroup.visible)
         return;
      // The group itself is redrawn when something in it is shown, hidden, destroyed or restacked
      let below = (origin === Main.uiGroup);
      if (!below) {
         let child = origin;
         for (let parent = child.get_parent() ; parent && parent !== Main.uiGroup ; parent = child.get_parent())
            child = parent;
         if (child === this._windowGroup || child === this._backgroundParent)
            return;
         let sibling = this._backgroundParent.get_previous_sibling();
         while (sibling && sibling !== this._windowGroup && sibling !== child)
            sibling = sibling.get_previous_sibling();
         below = (sibling === child);
      }
      // No check for overlap: an effect can draw outside of its actor. The backgrounds in windows are below it.
      if (!below)
         return;
      this._backgrounds.forEach( (background) => {
         if (!this._windowGroup.contains(background))
            this._redraw(background);
      });
      this._redrawAboveEffects();
   }

   // Paint the backgrounds in the windows that Burn-My-Windows draws on top of its effect again, see
   // getLayersAboveEffects(). Once per frame, as those are cloned: their own redraws end up here too.
   _redrawAboveEffects() {
      if (this._layersChecked)
         return;
      this._layersChecked = true;
      // Including those that were there last time, so that the end of the effect doesn't stay in their copy
      const windows = new Set(this._windowsAboveEffects);
      this._windowsAboveEffects.clear();
      for (const layer of getLayersAboveEffects()) {
         if (!layer.get_effect(LAYER_EFFECT_NAME))
            layer.add_effect_with_name(LAYER_EFFECT_NAME, new LayerEffect());
         for (const clone of layer.get_children()) {
            const source = clone instanceof Clutter.Clone ? clone.get_source() : null;
            if (source) {
               windows.add(source);
               this._windowsAboveEffects.add(source);
            }
         }
      }
      if (windows.size === 0)
         return;
      this._backgrounds.forEach( (background) => {
         if (windows.has(background.get_parent()))
            this._redraw(background);
      });
   }

   _onQueueRedraw(origin) {
      // Expo and Overview hide the group, but the windows in it are still redrawn for their clones. Nothing is behind
      // the backgrounds then. Showing the group again redraws all of it.
      if (!this._windowGroup.visible)
         return;
      // The group itself is redrawn when something in it is shown, hidden, destroyed or restacked
      if (!origin || origin === this._windowGroup) {
         this._backgrounds.forEach( (background) => this._redraw(background) );
         return;
      }
      // Go by the whole window rather than the actor in it, as the window's transform isn't on that one
      let windowActor = null;
      const path = new Map([[origin, null]]);   // Each actor from origin up to the group, with its child on that path
      for (let actor = origin ; actor && actor !== this._windowGroup ; actor = actor.get_parent()) {
         if (actor instanceof Meta.WindowActor)
            windowActor = actor;
         path.set(actor.get_parent(), actor);
      }
      const rect = this._getRect(windowActor || origin);
      // A window that moves away has to disappear from the backgrounds it was behind
      let oldRect = null;
      let uncovers = false;   // Whether this can change which part of the backgrounds below the window is hidden by it
      if (windowActor && rect) {
         const old = windowActor._blurCinnamonCopyState;
         // Muffin does paint what is below a translucent window, and below one with an effect. A window that hides nothing,
         // now or before, needs no new copies: they would only cost time. (One that is translucent by itself, like some
         // terminals, can't be told from an opaque one here.)
         const hides = windowActor.opacity === 255 && !windowActor.has_effects() &&
                       (!windowActor.meta_window || windowActor.meta_window.opacity === 255);
         oldRect = old ? old.rect : null;
         uncovers = old ? (hides !== old.hides || (hides && rect.some( (value, i) => value !== oldRect[i] ))) : hides;
         windowActor._blurCinnamonCopyState = { rect, hides };
      }
      this._backgrounds.forEach( (background) => {
         if (this._redrawn.has(background) || !(uncovers || this._isBehind(origin, path, background)))
            return;
         const [x, y, width, height] = Geometry.getBackgroundClip(background);
         const overlaps = (r) => r && Geometry.rectOverlap(r[0] - SHADOW_REACH, r[1] - SHADOW_REACH, r[2] + SHADOW_REACH, r[3] + SHADOW_REACH,
                                                      x, y, x + width, y + height);
         if (!rect || overlaps(rect) || overlaps(oldRect))
            this._redraw(background);
      });
   }

   // Whether origin, in global.window_group, is drawn before background. For path see _onQueueRedraw().
   _isBehind(origin, path, background) {
      // Find the closest actor that has both in it
      let child = background;
      let parent = child.get_parent();
      while (parent && !path.has(parent)) {
         child = parent;
         parent = child.get_parent();
      }
      if (!parent)
         return true;   // Not in the group, so above all of it
      if (parent === origin)
         return !(origin instanceof Meta.WindowActor);   // The window that background is in, or a group of actors
      const originChild = path.get(parent);
      let sibling = child.get_previous_sibling();
      while (sibling && sibling !== originChild)
         sibling = sibling.get_previous_sibling();
      return !!sibling;
   }

   // Where actor is drawn on the stage, as [x1, y1, x2, y2], or null when that isn't known.
   //
   // Don't read the width or height of an actor that is waiting for its layout: Clutter then works out its preferred
   // size, which clears a part of the actor's "layout queued" state. The next layout queued inside of it is then passed
   // on again to its parents and its clones, for which it was already queued.
   _getRect(actor) {
      if (!actor.has_allocation())
         return null;
      const [x, y, scaleX, scaleY] = Geometry._stageTransform(actor);
      return [x, y, x + actor.width * scaleX, y + actor.height * scaleY];
   }

   _redraw(background) {
      const viewport = background._blurCinnamonViewport;
      if (viewport && viewport.is_mapped() && !this._redrawn.has(background)) {
         this._redrawn.add(background);
         viewport.queue_redraw();
      }
   }

   _redrawIfAdded(background) {
      if (this.isDynamicEffectActive(background))
         this._redraw(background);
   }

   getBackgroundCount() {
      return this._backgrounds.length;
   }

   isDynamicEffectActive(background) {
      return this._backgrounds.indexOf(background) !== -1;
   }

   // desktopOnly is only kept for the callers: a copy always has everything that is drawn behind the background
   addBackground(background, owner, desktopOnly) {
      if (this.isDynamicEffectActive(background)) {
         debugMsg( `Not adding existing background "${background._blurCinnamonName}"` );
         return;
      }
      this._backgrounds.push(background);
      background._blurCinnamonDesktopOnly = desktopOnly;
      // What is behind it can have changed while it wasn't shown (minimized, on another workspace)
      const viewport = background._blurCinnamonViewport;
      if (viewport)
         background._blurCinnamonCopy.mappedId = viewport.connect("notify::mapped", () => this._redraw(background));
      this._redraw(background);
      debugMsg( `Added a background with a copy, currently have ${this._backgrounds.length}` );
   }

   removeBackground(background) {
      const idx = this._backgrounds.indexOf(background);
      if (idx === -1)
         return;
      this._backgrounds.splice(idx, 1);
      this._redrawn.delete(background);
      const copy = background._blurCinnamonCopy;
      if (copy.mappedId && background._blurCinnamonViewport)
         background._blurCinnamonViewport.disconnect(copy.mappedId);
      copy.mappedId = 0;
      delete background._blurCinnamonDesktopOnly;
      releaseCopy(background);
      debugMsg( `Removed a background with a copy, currently have ${this._backgrounds.length}` );
   }

   backgroundClipChanged(background) { this._redrawIfAdded(background); }
   backgroundClipChangedNow(background) { this._redrawIfAdded(background); }
   refreshBackground(background) { this._redrawIfAdded(background); }
   refreshBackgroundNow(background) { this._redrawIfAdded(background); }

   raiseDeskletBackground(background) {
      background._blurCinnamonDesktopOnly = false;
      this._redrawIfAdded(background);
   }

   lowerDeskletBackground(background) {
      background._blurCinnamonDesktopOnly = true;
      this._redrawIfAdded(background);
   }

   // Only of use for clones: a redraw is never put off, and there are no window or wallpaper clones here
   cancelPendingRefresh(background) {}
   flushPendingRefresh(background) {}
   dropWallpaperClones(background) {}
   updateArtifactMitigation(enabled) {}

   destroy() {
      global.stage.disconnect(this._beforeUpdateId);
      Main.uiGroup.disconnect(this._uiRedrawId);
      this._windowGroup.disconnect(this._queueRedrawId);
      for (const background of [...this._backgrounds])
         this.removeBackground(background);
      global.get_window_actors().forEach( (actor) => { delete actor._blurCinnamonCopyState; } );
   }
};

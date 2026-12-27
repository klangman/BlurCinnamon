// The clones of windows that a Dynamic blur shows behind it: creating them, keeping them in step with their
// windows and destroying them. CloneManager at the end of this file is the only part other files use.

const Cinnamon      = imports.gi.Cinnamon;
const Clutter       = imports.gi.Clutter;
const Main          = imports.ui.main;
const Mainloop      = imports.mainloop;
const Meta          = imports.gi.Meta;
const SignalManager = imports.misc.signalManager;

// See importLocal() in extension.js. The xlet importer only exposes top-level var/function names, so
// CloneManager has to be a var, not a class declaration.
const Me = (typeof global !== 'undefined' && imports.ui.extension.getCurrentExtension) ?
              imports.ui.extension.getCurrentExtension() : null;
function importLocal(name) {
   return Me ? Me.imports[name] : require("./" + name);
}

const Utils    = importLocal("utils");
const Geometry = importLocal("geometry");

const debugMsg = Utils.debugMsg;

// Detect workspace API availability once when the module is loaded, used by "windowIsOnWorkspace"
const HAS_LOCATED_ON_WORKSPACE = typeof Meta.Window.prototype.located_on_workspace === 'function';
const HAS_IS_ON_ALL_WORKSPACES = typeof Meta.Window.prototype.is_on_all_workspaces === 'function';
const HAS_GET_WORKSPACE = typeof Meta.Window.prototype.get_workspace === 'function';

let cloneCount = 0;

// Is metaWindow minimized with its actor still shown, as it is until the minimize animation ends.
// Muffin leaves that actor where it was among the window actors until then (see
// meta_compositor_sync_stack()), while the stacking order can already have the window that got the
// focus above it. So the window's place among the actors is the one to go by meanwhile.
function isMinimizing(metaWindow) {
   let compositor = metaWindow.get_compositor_private();
   return metaWindow.minimized && !!compositor && compositor.visible;
}

// Is metawindow a above b
function isAbove(a, b) {
   if (a === b) return false;
   if (isMinimizing(a) || isMinimizing(b)) {
      const actors = global.get_window_actors();
      return actors.indexOf(a.get_compositor_private()) > actors.indexOf(b.get_compositor_private());
   }
   const windows = global.display.sort_windows_by_stacking([a, b]);
   return windows[0] === b;
}

// Hack: To fix artifacts after a lower z-order clone is updated, redraw the clone that is one higher in the z-order (the window directly above).
// This is only needed for application window backgrounds.
//
// Preferred trigger: the source window actor's "damaged" signal. It fires only when that window's content
// really changes, and before the stage paints, so the extra redraw lands in the same frame.
//
// Fallback (Muffin builds without "damaged"): the clone's "paint" signal. That fires whenever the blur group
// repaints (for any reason, every clone in it), and queue_redraw() called from inside a paint is serviced in
// the NEXT frame, where every clone paints again and would queue its neighbour again, forever. So the frame
// our redraws cause is a "forced frame" in which clonePainted() does nothing; the stage then goes idle.
let artifactUseDamaged = true;       // Cleared the first time connecting to "damaged" fails
let artifactRedrawQueued = false;   // We queued redraws during the frame currently being painted
let artifactForcedFrame = false;    // The frame currently being painted was caused by our redraws
let artifactAfterPaintId = 0;
let artifactMitigationEnabled = false;   // The user's setting, see CloneManager.updateArtifactMitigation()

function artifactAfterPaint() {
   artifactForcedFrame = artifactRedrawQueued;
   artifactRedrawQueued = false;
   if (!artifactForcedFrame) {
      // Idle again, no need to watch the stage until clonePainted() queues something.
      stopArtifactMitigationGuard();
   }
}

function stopArtifactMitigationGuard() {
   if (artifactAfterPaintId) {
      global.stage.disconnect(artifactAfterPaintId);
      artifactAfterPaintId = 0;
   }
   artifactRedrawQueued = false;
   artifactForcedFrame = false;
}

// Queue a redraw of the first drawn clone above "actor" in background's z-order, if the two windows overlap.
// Returns true if a redraw was queued.
function redrawCloneAbove(background, actor) {
   let clones = background._blurCinnamonWinClones;
   if (!clones) {
      return false;
   }
   // Use the already-maintained, already-ordered (bottom -> top) clone list instead of asking Clutter
   // for the group's full child list (which also holds the dimmer, corner-effect actor, desklet clone,
   // etc.) and linear-scanning it every time.
   let idx = clones.indexOf(actor);
   if (idx === -1) {
      return false;
   }
   // Find the first clone above that is actually drawn. A clone whose window is hidden or at opacity 0
   // (e.g. Burn-My-Windows hides the real window and draws its effect container instead) gets no paint,
   // so redrawing it does nothing; its effect clone, if any, is what is visible in its place.
   for (let i = idx+1 ; i < clones.length ; i++) {
      let next = clones[i];
      let fx = next._blurCinnamonEffectClone;
      let nextDrawn = next.visible && next.opacity > 0;
      if (!nextDrawn && !fx) {
         continue;
      }
      // Skip clones that can't possibly show the artifact: if the two windows don't overlap on screen
      // there's no shared seam between them for a stale-pixel gap to appear in.
      let a = actor._metaWindow.get_buffer_rect();
      let b = next._metaWindow.get_buffer_rect();
      if (Geometry.rectOverlap(a.x, a.y, a.x + a.width, a.y + a.height, b.x, b.y, b.x + b.width, b.y + b.height)) {
         //log( `[artifact] ${actor._metaWindow.get_title()} updated, queuing redraw for ${next._metaWindow.get_title()}` );
         if (nextDrawn) {
            next.queue_redraw();
         }
         if (fx) {
            fx.queue_redraw();
         }
         return true;
      }
      return false;
   }
   return false;
}

// Fallback trigger, see above.
function clonePainted(background, actor) {
   if (artifactForcedFrame) {
      return;
   }
   if (redrawCloneAbove(background, actor)) {
      artifactRedrawQueued = true;
      if (!artifactAfterPaintId) {
         artifactAfterPaintId = global.stage.connect("after-paint", artifactAfterPaint);
      }
   }
}

function connectArtifactMitigation(background, windowClone, compositor) {
   if (windowClone._artifactHandler) {
      return;
   }
   if (artifactUseDamaged && compositor) {
      try {
         let id = compositor.connect("damaged", () => redrawCloneAbove(background, windowClone));
         windowClone._artifactHandler = { obj: compositor, id: id };
         return;
      } catch (e) {
         // This Muffin has no "damaged" signal on window actors.
         artifactUseDamaged = false;
         debugMsg( `No "damaged" signal on window actors, using the paint signal for artifact mitigation` );
      }
   }
   let id = windowClone.connect("paint", () => clonePainted(background, windowClone));
   windowClone._artifactHandler = { obj: windowClone, id: id };
}

function disconnectArtifactMitigation(windowClone) {
   let h = windowClone._artifactHandler;
   if (h) {
      try {
         h.obj.disconnect(h.id);
      } catch (e) {
         // The window actor is already gone (closed window), its handlers went with it.
      }
      delete windowClone._artifactHandler;
   }
}

function getWindowCloneRect(metaWindow, background) {
   if (background._blurCinnamonName !== "OsdWindow") {
      let rect = metaWindow.get_buffer_rect();
      // For a window's blur to stay on while a workspace switch slides the windows, the windows in
      // it have to be where they are drawn now, not where they will end up. Only a window's position
      // is followed: a clone draws its source without the source's transform, so a window scaled
      // by its own animation keeps its buffer rect, and a translation isn't followed either.
      // The other backgrounds (panels, menus, ...) place their clones as they always did.
      let actor = metaWindow.get_compositor_private();
      if (background._blurCinnamonMetaWindowOwner && actor && actor.scale_x === 1 && actor.scale_y === 1) {
         let [x, y] = Geometry._stagePosition(actor);
         return { x: x, y: y, width: rect.width, height: rect.height };
      }
      return rect;
   }

   const compositor = metaWindow.get_compositor_private();
   if (!compositor || !compositor.get_stage())
      return null;

   const box = Cinnamon.util_get_transformed_allocation(compositor);
   const width = box.x2 - box.x1;
   const height = box.y2 - box.y1;
   if (![box.x1, box.y1, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
      return null;

   return {x: box.x1, y: box.y1, width, height};
}

function updateWindowCloneGeometry(windowClone, background, rect) {
   windowClone.set_position(rect.x, rect.y);
   if (background._blurCinnamonName === "OsdWindow")
      windowClone.set_size(rect.width, rect.height);
}

// Log a clone loop that was refused and rescan the backgrounds on it, so they rebuild their clones
// from the current stacking order.
function refuseCloneLoop(background, metaWindow, loopBackgrounds) {
   Utils.logCloneLoop(background, metaWindow, loopBackgrounds);
   for (const bg of loopBackgrounds)
      cloneWindowsForBackground(bg, bg._blurCinnamonDesktopOnly);
   cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly);
}

function createWindowClone(metaWindow, background, desktopOnly) {
   // The wallpaper already comes from the WallpaperTracker clone at the bottom of the group
   if (Utils.hasStaticWallpaper(background) && Utils.isWallpaperWindow(metaWindow))
      return null;
   let owner = background._blurCinnamonMetaWindowOwner;
   if (background.is_mapped() && owner !== metaWindow && (!desktopOnly || metaWindow.get_window_type() === Meta.WindowType.DESKTOP) &&
      (!owner || owner.get_window_type() !== Meta.WindowType.DESKTOP || metaWindow.get_window_type() === Meta.WindowType.DESKTOP) ) {
      // Debugging check
      if( background._blurCinnamonWinClones.find( (element) => element._metaWindow === metaWindow) ) {
         log( `Warning! Tried to add a window clone to a background that already has a clone for that window.` );
         return;
      }
      let rect = getWindowCloneRect(metaWindow, background);
      let compositor = metaWindow.get_compositor_private();
      if (!rect || !compositor)
         return null;
      // Remove any clones of the backgrounds window in metaWindow's clones. Required to avoid a recurrsion during painting.
      if (owner && compositor) {
         let blurData = compositor._blurCinnamonDataWindow;
         if (blurData && blurData.background &&  blurData.background._blurCinnamonWinClones) {
            destroyClones(blurData.background, (clone) => clone._metaWindow === owner );
         }
      }
      let loopBackgrounds = Utils.findCloneLoop(background, compositor);
      if (loopBackgrounds) {
         refuseCloneLoop(background, metaWindow, loopBackgrounds);
         return null;
      }
      let windowClone = new Clutter.Clone({reactive: false, x: rect.x, y: rect.y });
      updateWindowCloneGeometry(windowClone, background, rect);
      cloneCount++;
      if (owner) {
         debugMsg( `Created clone ${windowClone} of ${metaWindow.get_title()}/${metaWindow.get_id()} for background ${background._blurCinnamonName} "${owner.get_title()}"/"${owner.get_wm_class()}"` );
      } else {
         debugMsg( `Created clone ${windowClone} of ${metaWindow.get_title()}/${metaWindow.get_id()} for background ${background._blurCinnamonName}` );
      }
      if (metaWindow.get_window_type() === Meta.WindowType.DESKTOP && background._blurCinnamonDeskletClone) {
         background._blurCinnamonGroup.insert_child_below(windowClone, background._blurCinnamonDeskletClone);
      } else {
         background._blurCinnamonGroup.insert_child_below(windowClone, background._blurCinnamonDimmer);
      }
      // Set the source only after the clone is in the group. Mapping a clone that has a source reads
      // its allocation, and from inside a window's allocation that runs a nested stage relayout that
      // drops the window group's pending relayout. With no source yet, mapping doesn't read it.
      windowClone.set_source(compositor);
      background._blurCinnamonWinClones.push(windowClone);
      windowClone._metaWindow = metaWindow;
      if (artifactMitigationEnabled && owner) {
         connectArtifactMitigation(background, windowClone, compositor);
      }
      // Follow the window actor's opacity and any Burn-My-Windows effect container (see
      // syncWindowCloneWithSource()). Done after the clone is in the group, since an effect
      // clone gets inserted right above it.
      windowClone._blurCinnamonSource = compositor;
      windowClone._blurCinnamonOpacityId = compositor.connect("notify::opacity", () => syncWindowCloneWithSource(background, windowClone));
      syncWindowCloneWithSource(background, windowClone);
      return windowClone;
   } else {
      debugMsg( "Not creating an unnecessary clone." );
   }
}

// ---------------------------------------------------------------------------------------------
// Burn-My-Windows (CinnamonBurnMyWindows@klangman) interop
//
// A Clutter.Clone ignores its source's opacity (ClutterClone overrides the source's paint opacity
// with its own), and BMW effects that need more room than the window (Apparition, Broken Glass,
// Doom, Matrix, Snap, T-Rex) or draw on several layers (Aperture Panels, Morph, Wormhole) don't
// draw on the window actor at all: they set actor.opacity = 0 and render a clone of the window,
// with the shader, on a separate actor in Main.uiGroup (above global.window_group). Without the
// code below, every blurred background keeps showing the plain, un-animated window for the whole
// animation.
//
// BMW's contract (see _setupEffect() and the effects' createLayers()):
//   * actor._bmwEffectContainer is set BEFORE actor.opacity drops to 0 and cleared BEFORE it is
//     restored to 255, so a notify::opacity handler always sees the right container.
//   * The container only ever holds a clone of the animating window itself (never clones of other
//     windows), so cloning it can't recurse any more than cloning the window already could.
//   * Effects that draw directly on the window actor (most of them) need nothing: the offscreen
//     shader paints its FBO with the current modelview, so it renders correctly through clones.
// ---------------------------------------------------------------------------------------------

function _positionEffectClone(windowClone) {
   let fx = windowClone._blurCinnamonEffectClone;
   if (fx && windowClone._blurCinnamonEffectSource) {
      let [x, y] = Geometry._stagePosition(windowClone._blurCinnamonEffectSource);
      fx.set_position(Math.round(x), Math.round(y));
   }
}

function _destroyEffectClone(windowClone) {
   let fx = windowClone._blurCinnamonEffectClone;
   if (!fx) return;
   for (let [obj, id] of windowClone._blurCinnamonEffectHandlers) {
      try {
         obj.disconnect(id);
      } catch (e) {
         // Already destroyed together with the BMW container.
      }
   }
   delete windowClone._blurCinnamonEffectHandlers;
   delete windowClone._blurCinnamonEffectSource;
   delete windowClone._blurCinnamonEffectClone;
   let parent = fx.get_parent();
   if (parent) parent.remove_child(fx);
   fx.destroy();
}

// Keep the effect clone directly above its window clone (call after restacking windowClone).
function restackEffectClone(windowClone) {
   let fx = windowClone._blurCinnamonEffectClone;
   let parent = windowClone.get_parent();
   if (fx && parent && fx.get_parent() === parent) {
      parent.set_child_above_sibling(fx, windowClone);
   }
}

// Make windowClone look like its source window actor right now: same opacity, and while a BMW
// effect runs elsewhere, a clone of the BMW effect container stacked right above it.
function syncWindowCloneWithSource(background, windowClone) {
   let source = windowClone._blurCinnamonSource;
   if (!source) return;
   windowClone.opacity = source.opacity;

   let container = source._bmwEffectContainer || null;
   // The BMW container is a plain Clutter.Actor on the stage. Never clone one that contains this
   // background (impossible with the current BMW code, but it would recurse forever if it did).
   if (container && (container.contains(background) || !container.get_stage())) {
      container = null;
   }
   if (container === (windowClone._blurCinnamonEffectSource || null)) {
      return;
   }
   _destroyEffectClone(windowClone);
   if (!container) {
      return;
   }
   let parent = windowClone.get_parent();
   if (!parent) {
      return;
   }
   let fx = new Clutter.Clone({reactive: false});
   parent.insert_child_above(fx, windowClone);
   // Source set after inserting, for the same reason as in createWindowClone()
   fx.set_source(container);
   windowClone._blurCinnamonEffectClone = fx;
   windowClone._blurCinnamonEffectSource = container;
   // BMW moves the canvas (unscaled-canvas effects) or the layer group holding the container
   // (layered effects) once a frame while a window opens; follow any of them.
   let handlers = [];
   for (let a = container ; a && a !== global.stage ; a = a.get_parent()) {
      handlers.push([a, a.connect("notify::x", () => _positionEffectClone(windowClone))]);
      handlers.push([a, a.connect("notify::y", () => _positionEffectClone(windowClone))]);
   }
   handlers.push([container, container.connect("destroy", () => _destroyEffectClone(windowClone))]);
   windowClone._blurCinnamonEffectHandlers = handlers;
   _positionEffectClone(windowClone);
   debugMsg( `Cloned the Burn-My-Windows effect of "${windowClone._metaWindow ? windowClone._metaWindow.get_title() : "?"}" into background ${background._blurCinnamonName}` );
}

// Destroy a clone, but does not remove the clone reference
function _destroyWindowClone(windowClone, background) {
   if (!windowClone._metaWindow) {
      debugMsg( `No _metaWindow for clone ${windowClone}` );
   }
   if (background._blurCinnamonMetaWindowOwner) {
      debugMsg( `Removing clone ${windowClone} of "${windowClone._metaWindow.get_title()}"/${windowClone._metaWindow.get_id()} from background ${background._blurCinnamonName} / ${background._blurCinnamonMetaWindowOwner.get_title()} with ${background._blurCinnamonWinClones.length} clones` );
   } else {
      debugMsg( `Removing clone ${windowClone} of "${windowClone._metaWindow.get_title()}"/${windowClone._metaWindow.get_id()} from background ${background._blurCinnamonName} with ${background._blurCinnamonWinClones.length} clones` );
   }
   disconnectArtifactMitigation(windowClone);
   if (windowClone._blurCinnamonOpacityId) {
      try {
         windowClone._blurCinnamonSource.disconnect(windowClone._blurCinnamonOpacityId);
      } catch (e) {
         // The window actor is already gone (closed window), its handlers went with it.
      }
      delete windowClone._blurCinnamonOpacityId;
   }
   delete windowClone._blurCinnamonSource;
   _destroyEffectClone(windowClone);
   background._blurCinnamonGroup.remove_child(windowClone);
   windowClone.destroy();
   cloneCount--;
}

// Destroy and removes the referece to the clone.
// This should never be called from within a forEach on _blurCinnamonWinClones since this function mutates the array
// Use destroyClones() instead!
function destroyWindowClone(windowClone, background) {
   _destroyWindowClone(windowClone, background);
   let idx = background._blurCinnamonWinClones.indexOf(windowClone);
   if (idx != -1 ) {
      background._blurCinnamonWinClones.splice(idx, 1);
      debugMsg( `Removed clone array element idx ${idx} leaving ${background._blurCinnamonWinClones.length} clones in the array` );
   }
}

function destroyAllWindowsClones(background) {
   debugMsg( `Removing ${background._blurCinnamonWinClones.length} window clones from background ${background}` );
   background._blurCinnamonWinClones.forEach( (windowClone) => {
      _destroyWindowClone(windowClone, background);
   });
   // Remove all references!
   background._blurCinnamonWinClones = [];
}

function destroyClones(background, shouldDestroy) {
   for( let i=background._blurCinnamonWinClones.length-1 ; i >= 0 ; i-- ) {
      if (shouldDestroy(background._blurCinnamonWinClones[i])) {
         destroyWindowClone(background._blurCinnamonWinClones[i], background);
      }
   }
}

// Remove clones not in the new list of clones, add clones for windows not in the existing list of clones
function applyNewCloneList(background, windowsToClone, desktopOnly) {
   // Hide all clones that are no longer needed
   let clones = background._blurCinnamonWinClones;
   clones.forEach( (clone) => {
      if (!windowsToClone.includes(clone._metaWindow)) {
         clone.hide();
      }
   });
   // Reorder and/or add any missing clones.
   windowsToClone.forEach( (metaWindow) => {
      if (background.is_mapped() && background._blurCinnamonMetaWindowOwner !== metaWindow && (!desktopOnly || metaWindow.get_window_type() === Meta.WindowType.DESKTOP)) {
         let idx = clones.findIndex( (clone) => clone._metaWindow === metaWindow );
         if (idx !==-1) {
            if (metaWindow.get_window_type() === Meta.WindowType.DESKTOP && background._blurCinnamonDeskletClone) {
               background._blurCinnamonGroup.insert_child_below(clones[idx], background._blurCinnamonDeskletClone);
            } else {
               background._blurCinnamonGroup.insert_child_below(clones[idx], background._blurCinnamonDimmer);
            }
            restackEffectClone(clones[idx]);
         } else {
            createWindowClone(metaWindow, background, desktopOnly);
         }
      }
   });
   // Remove all hidden clones on idle to avoid issues (do we really need to do it at idle??)
   Mainloop.idle_add( () => {
      if (!background._blurCinnamonWinClones) {
         return;
      }
      destroyClones(background, (clone) => !clone.is_visible());
   });
}

function destroyAllNonDesktopClones(background) {
   destroyClones(background, (clone) => clone._metaWindow.get_window_type() !== Meta.WindowType.DESKTOP);
}

function windowIsOnWorkspace(metaWindow, workspace) {
  if (!metaWindow || !workspace)
    return false;

  if (HAS_LOCATED_ON_WORKSPACE) {
      try {
          return metaWindow.located_on_workspace(workspace);
      } catch (e) {
         // Fall through to compatibility checks
      }
  }

  if (HAS_IS_ON_ALL_WORKSPACES) {
    try {
      if (metaWindow.is_on_all_workspaces())
        return true;
    } catch (e) {
    }
  }

  if (HAS_GET_WORKSPACE) {
    try {
      return metaWindow.get_workspace() === workspace;
    } catch (e) {
    }
  }

  // Avoid excluding windows on unsupported Cinnamon/Muffin versions
  return true;
}

function cancelWindowCloneUpdate(background) {
    if (background._blurCinnamonCloneUpdateId) {
        Meta.later_remove(background._blurCinnamonCloneUpdateId);
        delete background._blurCinnamonCloneUpdateId;
    }
}

// This function just schedules an update to the background clones.
// We don't do this work right away for a number of reasons:
// 1. There are (what I believe to be) bugs in Clutter that causes hangs and weird behavior if done immediately
// 2. The sort_windows_by_stacking() API will sort incorrectly when called from within the "notify::focus-window" event handler
//
// Clip updates call this on every frame of a window drag or a panel animation, so keep at most one pending
// update per background: further calls before it runs only record the latest desktopOnly.
//
// beforeRedraw: update in a BEFORE_REDRAW later instead of on idle, so the change is in the next frame drawn.
// A redraw has priority over an idle, so the idle runs after that frame (i.e. a window raised above a
// blurred one is missing from the blur for a frame). A later is outside "notify::focus-window", and Muffin
// syncs the stack in an earlier later of the same frame, so sort_windows_by_stacking() is right by then.
function cloneWindowsForBackground(background, desktopOnly, beforeRedraw = false) {
  if (background._blurCinnamonName === "OsdWindow" || beforeRedraw) {
      if (!background._blurCinnamonWinClones || background._blurCinnamonCloneUpdateId)
          return;
      background._blurCinnamonCloneUpdateId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
        delete background._blurCinnamonCloneUpdateId;
        cloneWindowsForBackgroundNow(background, desktopOnly);
        return false;
      });
      return;
  }
   //Promise.resolve().then( () => cloneWindowsForBackgroundNow(background, desktopOnly) );
   background._blurCinnamonRecloneDesktopOnly = desktopOnly;
   if (background._blurCinnamonRecloneId)
      return;
   background._blurCinnamonRecloneId = Mainloop.idle_add( () => {
      background._blurCinnamonRecloneId = 0;
      cloneWindowsForBackgroundNow(background, background._blurCinnamonRecloneDesktopOnly);
      return false;
   });
}

// Find windows that need to be cloned for the background passed in.
// metaWindowOwner is the window that owns the background and therefore
// only windows with a z-order below that window should be included.
// If metaWindowOwner is null, all overlapping windows will be cloned.
// desktopOnly: bool, true when the background should only show desktop clones
function cloneWindowsForBackgroundNow(background, desktopOnly) {
   cancelWindowCloneUpdate(background);
   // addBackground() will create an empty _blurCinnamonWinClones array. If we
   // don't see that array now then the background must have been already deleted
   // so we can safely just abort this call.
   if (!background._blurCinnamonWinClones) {
      return;
   }
   let isOsd = background._blurCinnamonName === "OsdWindow";
   let [blurX, blurY, blurWidth, blurHeight] = Geometry.getBackgroundClip(background);
   if (blurWidth===0 || blurHeight===0 || !background.is_mapped()) {
      debugMsg( `Blurred background is zero size or unmapped: width ${blurWidth}  height ${blurHeight}  mapped ${background.is_mapped()}` );
      return;
   }
   let blurX2 = blurX + blurWidth;
   let blurY2 = blurY + blurHeight;
   let windowsToClone = [];
   let metaWindowOwner = background._blurCinnamonMetaWindowOwner;
   // A closing window's blur stays on until its animation ends. That window is no longer found among
   // the windows below, so the windows above it would be cloned too. Its clones are left as they are.
   if (metaWindowOwner && !metaWindowOwner.get_compositor_private())
      return;

   // Find all windows that are visible and overlap with the passed in background
   let windows = global.get_window_actors();
   windows.forEach( (window) => {
      let metaWindow = window.get_meta_window();
      if (!metaWindow)
          return;

      let compositor = metaWindow.get_compositor_private();
      if (!compositor)
          return;

      if (compositor.visible &&
         (!desktopOnly || metaWindow.get_window_type() === Meta.WindowType.DESKTOP) &&
          metaWindow.get_window_type() !== Meta.WindowType.OVERRIDE_OTHER /*&& metaWindow.get_wm_class() !== "Nemo-desktop"*/ &&
          !(Utils.hasStaticWallpaper(background) && Utils.isWallpaperWindow(metaWindow))) {

          let winRect = getWindowCloneRect(metaWindow, background);
          if (!winRect)
             return;
          let winX = winRect.x;
          let winY = winRect.y;
          let winX2 = winRect.x + winRect.width;
          let winY2 = winRect.y + winRect.height;
          // The owner always goes in the list, which is cut at the owner further down: while its
          // actor is scaled, its own rect needn't overlap the blur
          if (metaWindow === metaWindowOwner || Geometry.rectOverlap(winX, winY, winX2, winY2, blurX, blurY, blurX2, blurY2)) {
              windowsToClone.push(metaWindow);
          }
      }
   });

   // Sort the windows by the stacking order (lowest -> highest z-order). A minimizing window isn't
   // drawn where that order has it (see isMinimizing()): it goes below the first window whose actor
   // is above its own
   let minimizing = windowsToClone.filter(isMinimizing);
   windowsToClone = global.display.sort_windows_by_stacking( windowsToClone.filter( (metaWindow) => !minimizing.includes(metaWindow) ) );
   for (let metaWindow of minimizing) {
      let actorIdx = windows.indexOf(metaWindow.get_compositor_private());
      let idx = windowsToClone.findIndex( (element) => windows.indexOf(element.get_compositor_private()) > actorIdx );
      windowsToClone.splice((idx === -1) ? windowsToClone.length : idx, 0, metaWindow);
   }

   // Remove owner window and all windows above it
   if (metaWindowOwner) {
      let idx = windowsToClone.findIndex( (element) => element === metaWindowOwner );
      if (idx !== -1) {
         debugMsg( `Removing windowsToClone (${windowsToClone.length}) before index ${idx}` );
         windowsToClone.splice(idx, Infinity);
      }
   }

   // Deal with the existing clones
   let clones = background._blurCinnamonWinClones;
   if (clones.length > 0) {
      // Check if we have any changes to worry about
      if (windowsToClone.length === clones.length) {
         let i=0;
         for( i=0 ; i<clones.length ; i++ ) {
            if (windowsToClone[i] !== clones[i]._metaWindow) {
               break;
            }
         }
         if (i === clones.length) {
            // No changes to the set of clones, so do nothing.
            // An OSD clone still needs the current visual position during workspace animation.
            if (isOsd) {
               for (const clone of clones) {
                  const rect = getWindowCloneRect(clone._metaWindow, background);
                  if (rect) updateWindowCloneGeometry(clone, background, rect);
               }
            }
            return;
         }
      }

      // There are changes to the set of clones needed, so clear all existing clones
      destroyAllWindowsClones(background);
   }
   // Create all the needed clones
   debugMsg( `Creating ${windowsToClone.length} clones for Background of ${background._blurCinnamonName}` );
   if (metaWindowOwner) {
      debugMsg( `Window: ${metaWindowOwner.get_title()}/${metaWindowOwner.get_id()}` );
   }
   windowsToClone.forEach( (window) => createWindowClone(window, background, desktopOnly) );

   return;
}

// Manage the window clones that are attached to blurred backgrounds when Dynamic Blurring is enabled on one or more components.
// This will create and delete window clones as needed based on whether or not there is any overlap between a window and the
// blurred background clip regions. Also tracks windows as they appear, disappear or move and makes the appropriate changes
// to the window clones.
var CloneManager = class CloneManager {

   // artifactMitigation: bool, see updateArtifactMitigation()
   constructor(artifactMitigation) {
      artifactMitigationEnabled = artifactMitigation;
      this._signalManager = new SignalManager.SignalManager(null);
      this._backgrounds = [];
      this._activeWorkspaceIdx = global.workspace_manager.get_active_workspace_index();

      this._signalManager.connect(global.screen, "window-added", (screen, metaWindow, monitor) => this._onWindowAppeared(metaWindow) );
      this._signalManager.connect(global.window_manager, "switch-workspace", () => this._onSwitchWorkspace() );
      for (let signal of Geometry.WINDOW_EFFECT_SIGNALS) {
         this._signalManager.connect(global.window_manager, signal, (wm, actor) => {
            let metaWindow = actor.get_meta_window();
            if (metaWindow && metaWindow._blurCinnamonAllocEventID)
               this._queueAllocationChanged(metaWindow);
         });
      }
      this._signalManager.connect(global.display, "notify::focus-window", () => this._onFocusChanged() );
      this._signalManager.connect(global, 'scale-changed', () => this._uiScaleChanged());
      this._setupWindowListeners();
   }

   _uiScaleChanged() {
      debugMsg( "UI Scale Changed" );
      this._backgrounds.forEach( (background) => destroyAllWindowsClones(background) );
      // Delay creating closes to avoid issues with an instance destroy/create sequence
      this._backgrounds.forEach( (background) => cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly) );
   }

   getBackgroundCount() {
      return this._backgrounds.length;
   }

   backgroundClipChanged(background) {
      debugMsg( "Clip Changed" );
      let idx = this._backgrounds.indexOf(background);
      if (idx!==-1) {
         cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly);
      }
   }

   // Like backgroundClipChanged(), but the clones are brought up to date right away rather than on idle.
   // Only for callers that are outside the stage relayout/paint and outside "notify::focus-window"
   // (see cloneWindowsForBackground()), i.e. a BEFORE_REDRAW later.
   backgroundClipChangedNow(background) {
      let idx = this._backgrounds.indexOf(background);
      if (idx!==-1) {
         cloneWindowsForBackgroundNow(background, background._blurCinnamonDesktopOnly);
      }
   }

   // Turn the artifact mitigation for window backgrounds (see redrawCloneAbove()) on or off
   updateArtifactMitigation(enabled) {
      debugMsg( "Update Artifact Mitigation" );
      artifactMitigationEnabled = enabled;
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonMetaWindowOwner) {
            background._blurCinnamonWinClones.forEach( (windowClone) => {
               if (enabled) {
                  connectArtifactMitigation(background, windowClone, windowClone._metaWindow.get_compositor_private());
               } else {
                  disconnectArtifactMitigation(windowClone);
               }
            });
         }
      });
   }

   addBackground(background, owner, desktopOnly) {
      let idx = this._backgrounds.indexOf(background);
      if (idx !== -1) {
         debugMsg( `Not adding existing background "${background._blurCinnamonName}"` );
         return;
      }
      if (background._blurCinnamonWinClones)
         debugMsg( `Already has clones... length ${background._blurCinnamonWinClones.length}` );
      debugMsg( `Adding background "${background}", children ${background._blurCinnamonGroup.get_n_children()}` );
      background._blurCinnamonWinClones = [];
      this._backgrounds.push(background);
      if (owner !== global.desklet_container && (!owner || owner.get_window_type() !== Meta.WindowType.DESKTOP)) {
         let deskletClone = new Clutter.Clone({source : Main.deskletContainer.actor});
         background._blurCinnamonGroup.insert_child_below(deskletClone, background._blurCinnamonDimmer);
         background._blurCinnamonDeskletClone = deskletClone;
      }
      if (owner instanceof Meta.Window) {
         background._blurCinnamonMetaWindowOwner = owner;
      } else {
         background._blurCinnamonMetaWindowOwner = null;
      }
      background._blurCinnamonDesktopOnly = desktopOnly;
      cloneWindowsForBackgroundNow(background, background._blurCinnamonDesktopOnly);
      this._signalManager.connect(background, "notify::mapped", () => this._onBackgroundMapped(background));
      debugMsg( `Added a Dynamic background, currently have ${this._backgrounds.length} backgrounds, current clone count: ${cloneCount}` );
   }

   removeBackground(background) {
      let idx = this._backgrounds.indexOf(background);
      if (idx === -1) {
         return;
      }
      this._signalManager.disconnect( "notify::mapped", background );
      cancelWindowCloneUpdate(background);
      this.cancelPendingRefresh(background);
      destroyAllWindowsClones(background);
      delete background._blurCinnamonWinClones;
      if (background._blurCinnamonDeskletClone) {
         background._blurCinnamonGroup.remove_child(background._blurCinnamonDeskletClone);
         background._blurCinnamonDeskletClone.destroy();
         delete background._blurCinnamonDeskletClone;
      }
      delete background._blurCinnamonMetaWindowOwner;
      delete background._blurCinnamonDesktopOnly;
      this._backgrounds.splice(idx, 1);
      debugMsg( `Removed background for "${background}"/"${background._blurCinnamonName}", group children = ${background._blurCinnamonGroup.get_n_children()}` );
      debugMsg( `Removed a Dynamic background, currently have ${this._backgrounds.length} backgrounds, current clone count: ${cloneCount}` );
   }

   refreshBackground(background, clearFirst = false) {
       if (!background)
           return;
       let idx = this._backgrounds.indexOf(background);
       if (idx === -1)
           return;
       if (clearFirst && background._blurCinnamonWinClones) {
           destroyAllWindowsClones(background);
       }
       cloneWindowsForBackground(
           background,
           background._blurCinnamonDesktopOnly
       );
   }

   // Like refreshBackground(), but the clones are brought up to date right away rather than on idle.
   // The same restrictions on the caller apply as for backgroundClipChangedNow().
   refreshBackgroundNow(background) {
      if (this._backgrounds.indexOf(background) !== -1)
         cloneWindowsForBackgroundNow(background, background._blurCinnamonDesktopOnly);
   }

   // Drop the on idle refresh queued for a background, if there is one. For callers that are about to
   // map the background, which brings it up to date anyway (see _onBackgroundMapped()).
   cancelPendingRefresh(background) {
      if (background._blurCinnamonRecloneId) {
         Mainloop.source_remove(background._blurCinnamonRecloneId);
         background._blurCinnamonRecloneId = 0;
      }
   }

   // If an on idle refresh is queued for a background, do it right away instead. Does nothing when none
   // is queued. The same restrictions on the caller apply as for backgroundClipChangedNow().
   flushPendingRefresh(background) {
      if (!background._blurCinnamonRecloneId || this._backgrounds.indexOf(background) === -1)
         return;
      this.cancelPendingRefresh(background);
      this.refreshBackgroundNow(background);
   }

   // Drop a background's own clones of the wallpaper window. For WallpaperTracker, when it gives a
   // background that is already dynamic a wallpaper clone (see hasStaticWallpaper()).
   dropWallpaperClones(background) {
      if (this._backgrounds.indexOf(background) !== -1)
         destroyClones(background, (clone) => Utils.isWallpaperWindow(clone._metaWindow));
   }

   isDynamicEffectActive(background) {
      let idx = this._backgrounds.indexOf(background);
      return (idx!==-1);
   }

   raiseDeskletBackground(background) {
      debugMsg( "Raising desklet background" );
      // Hide the desklet container from all backgrounds to avoid an endless loop while painting
      // The desklets are not under any backgrounds anymore since it's been raised to the top
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonDeskletClone) {
            background._blurCinnamonDeskletClone.hide();
         }
      });
      background._blurCinnamonDesktopOnly = false;
      cloneWindowsForBackgroundNow(background, false);
   }

   lowerDeskletBackground(background) {
      debugMsg( "Lowering desklet background" );
      // Show the desklet containter for all backgrounds since the desklets are now lowered again
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonDeskletClone) {
            background._blurCinnamonDeskletClone.show();
         }
      });
      background._blurCinnamonDesktopOnly = true;
      // We need to immediately remove clones of window for the desklet background to avoid SOF during painting
      cloneWindowsForBackgroundNow(background, background._blurCinnamonDesktopOnly);
   }

   _onBackgroundMapped(background) {
      let owner = background._blurCinnamonMetaWindowOwner;
      if (owner) {
         let compositor = owner.get_compositor_private();
         if (compositor && !compositor.visible) {
            // The background is for an application window and that window is not visible,
            // therefore this map/unmap is for some clone (i.e a Windowlist Thubmnail, Alt-Tab etc.).
            return;
         }
      }
      debugMsg( `Background ${(background.mapped)?"mapped":"unmapped"} for ${background._blurCinnamonName}` );
      if (background.mapped === true) {
         cloneWindowsForBackgroundNow(background, background._blurCinnamonDesktopOnly);
      } else {
         // While Desktop Cube is shown, desklet backgrounds are unmapped (the window group is hidden)
         // but drawn on every cube face through clones (see BlurDesklets.createDeskletBlur()), so
         // keep their desktop window clones. They are brought up to date when they map again.
         if (background._blurCinnamonName === "Desklet" && Utils.getCubeNotifier().active)
            return;
         // An unmapped background can still be visible when a clone is shows (i.e Alt-Tab)
         destroyAllWindowsClones(background);
      }
   }

   // Globally setup window listeners, add listeners that are required, remove listeners that are no longer needed
   _setupWindowListeners() {
      let windows = global.get_window_actors();
      windows.forEach( (window) => {
         let metaWindow = window.get_meta_window();
         let compositor = metaWindow.get_compositor_private();
         if (!metaWindow._blurCinnamonVisibleEventId)
            metaWindow._blurCinnamonVisibleEventId = compositor.connect("notify::visible", () => this._visibilityChanged(metaWindow) );
         if (compositor.visible && metaWindow.get_window_type() !== Meta.WindowType.DESKTOP)
         {
            this._connectGeometryListeners(metaWindow, compositor);
         } else if(metaWindow) {
            this._disconnectGeometryListeners(metaWindow, compositor);
         }
      });
   }

   _visibilityChanged(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      if (compositor.visible) {
         debugMsg( `Window "${metaWindow.get_title()}" is visible!` );
         this._onWindowAppeared(metaWindow);
      }else {
         debugMsg( `Window "${metaWindow.get_title()}" is NOT visible!` );
         this._onWindowDisappeared(metaWindow);
         if (compositor && compositor._blurCinnamonDataWindow) {
            debugMsg( "Application window has been made invisible" );
            destroyAllWindowsClones(compositor._blurCinnamonDataWindow.background);
         }
      }
   }

   _onWindowAppeared(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      if (!compositor)
         return;
      this._connectGeometryListeners(metaWindow, compositor);
      if (!metaWindow._blurCinnamonVisibleEventId) {
         metaWindow._blurCinnamonVisibleEventId = compositor.connect("notify::visible", () => this._visibilityChanged(metaWindow) );
      }

      debugMsg( `Checking if clones are needed for appeared window: "${metaWindow.get_title()}"` );
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonName === "OsdWindow") {
            cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly);
            return;
         }
         if (!background._blurCinnamonMetaWindowOwner || metaWindow.get_window_type() === Meta.WindowType.DESKTOP || isAbove(background._blurCinnamonMetaWindowOwner, metaWindow)) {
            let [blurX, blurY, blurWidth, blurHeight] = Geometry.getBackgroundClip(background);
            let blurX2 = blurX + blurWidth;
            let blurY2 = blurY + blurHeight;
            const rect = getWindowCloneRect(metaWindow, background);
            if (rect && Geometry.rectOverlap(rect.x, rect.y, rect.x + rect.width, rect.y + rect.height, blurX, blurY, blurX2, blurY2))
            {
               createWindowClone(metaWindow, background, background._blurCinnamonDesktopOnly)
            }
         }
      });
   }

   _onWindowDisappeared(metaWindow) {
      let compositor = metaWindow.get_compositor_private();
      this._disconnectGeometryListeners(metaWindow, compositor);
      // Remove windowClones for this window from each background
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonName === "OsdWindow") {
            cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly);
            return;
         }
         if (background._blurCinnamonWinClones) {
            destroyClones(background, (clone) => clone._metaWindow === metaWindow);
         }
      });
   }

   _onFocusChanged() {
      let window = global.display.get_focus_window();
      if (!window || window.get_window_type() === Meta.WindowType.DESKTOP)
         return;
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonName === "OsdWindow") {
            cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly);
            return;
         }
         if (background._blurCinnamonMetaWindowOwner === window) {
            // This background is for the new focused window, we might need to create any number of clones for this background
            debugMsg( "Cloning windows because a blurred window has received the focus" );
            cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly, true);
         } else {
            if (background._blurCinnamonWinClones) {
               let dimmer = background._blurCinnamonDimmer;
               let group = background._blurCinnamonGroup;
               // We are going backwards through the clones since destroyWindowClone mutates the array
               for (let idx=background._blurCinnamonWinClones.length-1 ; idx >=0  ; idx-- ) {
                  let windowClone = background._blurCinnamonWinClones[idx];
                  if (windowClone._metaWindow === window) {
                     if (background._blurCinnamonMetaWindowOwner) {
                        // This background is for an application window. The focused window is usually raised above it now,
                        // but not above a keep-above owner, so recheck the stacking order instead of deleting the clone
                        debugMsg( "Rechecking window background clones because the clone's window has the focus now" );
                        cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly, true);
                     } else {
                        // This background is for a non-window element (i.e panel, notification, tooltip etc), so this clone now needs to be on top of all other clones
                        debugMsg( "Moving clone to top due to focus change" );
                        group.set_child_below_sibling(windowClone, dimmer);
                        restackEffectClone(windowClone);
                     }
                     // There can only be one clone of a window in any given background, so we can break once we find a clone of the focused window
                     break;
                  }
               }
            }
         }
      });
   }

   // Cinnamon is about to slide the windows, or has just started to (see _queueAllocationChanged())
   _onSwitchWorkspace() {
      this._updateCurrentWorkspace();
      for (let compositor of global.get_window_actors()) {
         let metaWindow = compositor.get_meta_window();
         if (metaWindow._blurCinnamonAllocEventID)
            this._queueAllocationChanged(metaWindow);
      }
   }

   _updateCurrentWorkspace() {
       let currentWs = global.workspace_manager.get_active_workspace_index();
       if (currentWs === this._activeWorkspaceIdx)
           return;
       let previousWs = this._activeWorkspaceIdx;
       this._activeWorkspaceIdx = currentWs;
       debugMsg(`Workspace changed from ${previousWs} to ${currentWs}`);

       // Recompose visible actors before painting, including both sides of
       // a workspace animation. Logical workspace membership is not visibility.
       this._backgrounds.forEach(background => {
           if (background._blurCinnamonName === "OsdWindow") {
               this.refreshBackground(background);
           }
       });
   }

   // The metaWindow has moved, so we need to move it's clones.
   // Also we check if we need to add or remove clones based on
   // the window overlap state of the new size/location of a window
   // Track a window's geometry so its clones follow it. notify::allocation is emitted inside the stage
   // relayout, and creating/moving/destroying clones there leaves them (and the blurred window or other
   // background holding them) needing an allocation when the stage updates its views right after
   // ("Can't update stage views actor ... because it needs an allocation"), so all of these just queue
   // _allocationChanged() to run before the next relayout. position-changed/size-changed are emitted
   // when the window moves (before the relayout of the frame that draws it), so a moving window's
   // clones are updated in that same frame instead of trailing by one; notify::allocation still covers
   // actor-only changes (animations etc.).
   _connectGeometryListeners(metaWindow, compositor) {
      if (metaWindow._blurCinnamonAllocEventID)
         return;
      metaWindow._blurCinnamonAllocEventID = compositor.connect("notify::allocation", () => this._queueAllocationChanged(metaWindow) );
      metaWindow._blurCinnamonPosEventID = metaWindow.connect("position-changed", (self) => this._queueAllocationChanged(self) );
      metaWindow._blurCinnamonSizeEventID = metaWindow.connect("size-changed", (self) => this._queueAllocationChanged(self) );
   }

   _disconnectGeometryListeners(metaWindow, compositor) {
      if (metaWindow._blurCinnamonAllocLaterId) {
         Meta.later_remove(metaWindow._blurCinnamonAllocLaterId);
         delete metaWindow._blurCinnamonAllocLaterId;
      }
      if (!metaWindow._blurCinnamonAllocEventID)
         return;
      if (compositor)
         compositor.disconnect(metaWindow._blurCinnamonAllocEventID);
      metaWindow.disconnect(metaWindow._blurCinnamonPosEventID);
      metaWindow.disconnect(metaWindow._blurCinnamonSizeEventID);
      delete metaWindow._blurCinnamonAllocEventID;
      delete metaWindow._blurCinnamonPosEventID;
      delete metaWindow._blurCinnamonSizeEventID;
   }

   // At most one _allocationChanged() per window per frame.
   // A transition of an allocated actor's x or y, as in a workspace switch or a "fly" effect, only
   // notifies the new position from inside the relayout, and a call queued there runs a frame late. So
   // this is queued when one may begin (see Geometry.WINDOW_EFFECT_SIGNALS), and once queued it runs on every
   // frame of such a transition.
   _queueAllocationChanged(metaWindow) {
      if (metaWindow._blurCinnamonAllocLaterId)
         return;
      metaWindow._blurCinnamonAllocLaterId = Meta.later_add(Meta.LaterType.BEFORE_REDRAW, () => {
         delete metaWindow._blurCinnamonAllocLaterId;
         let compositor = metaWindow.get_compositor_private();
         if (metaWindow._blurCinnamonAllocEventID && compositor) {
            this._allocationChanged(metaWindow);
            if (compositor.get_transition("x") || compositor.get_transition("y"))
               this._queueAllocationChanged(metaWindow);
         }
         return false;
      });
   }

   _allocationChanged(metaWindow) {
      this._backgrounds.forEach( (background) => {
         if (background._blurCinnamonName === "OsdWindow") {
            cloneWindowsForBackground(background, background._blurCinnamonDesktopOnly);
            return;
         }
         // A closing window has left the stacking order, so the other windows of its layer would count
         // as above it and lose their clones: the blur keeps the clones it has until the window is gone
         let owner = background._blurCinnamonMetaWindowOwner;
         if (owner && !owner.get_compositor_private())
            return;
         const rect = getWindowCloneRect(metaWindow, background);
         let [blurX, blurY, blurWidth, blurHeight] = Geometry.getBackgroundClip(background);
         let blurX2 = blurX + blurWidth;
         let blurY2 = blurY + blurHeight;
         let overlap = rect && Geometry.rectOverlap(rect.x, rect.y, rect.x+rect.width, rect.y+rect.height, blurX, blurY, blurX+blurWidth, blurY+blurHeight);
         // Runs on every frame of any window move: skip the stacking check (a native sort) when there's nothing to do
         if (!overlap && !background._blurCinnamonWinClones.some( (clone) => clone._metaWindow === metaWindow ))
            return;
         let underOwner = (!background._blurCinnamonMetaWindowOwner || metaWindow.get_window_type() === Meta.WindowType.DESKTOP || isAbove(background._blurCinnamonMetaWindowOwner, metaWindow));
         let found = false;
         // We are going backwards through the clones since destroyWindowClone mutates the array
         for (let idx=background._blurCinnamonWinClones.length-1 ; idx >= 0 ; idx-- ) {
            let windowClone = background._blurCinnamonWinClones[idx];
            if (windowClone._metaWindow === metaWindow) {
               found = true;
               if (!overlap || !underOwner) {
                  debugMsg( `Removing unneeded clone` );
                  destroyWindowClone(windowClone, background);
                  break;
               } else {
                  updateWindowCloneGeometry(windowClone, background, rect);
               }
            }
         }
         if (!found && overlap && underOwner) {
            debugMsg( `Adding clone on allocation event` );
            createWindowClone(metaWindow, background, background._blurCinnamonDesktopOnly);
         }
      });
   }

   destroy() {
      this._signalManager.disconnectAllSignals();
      stopArtifactMitigationGuard();
      for (const background of [...this._backgrounds])
          this.removeBackground(background);
      let windows = global.get_window_actors();
      windows.forEach( (window) => {
         let metaWindow = window.get_meta_window();
         this._disconnectGeometryListeners(metaWindow, metaWindow.get_compositor_private());
         if (metaWindow._blurCinnamonVisibleEventId) {
            metaWindow.get_compositor_private().disconnect(metaWindow._blurCinnamonVisibleEventId);
            delete metaWindow._blurCinnamonVisibleEventId;
         }
      });
   }
};

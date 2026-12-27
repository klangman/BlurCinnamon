# Dynamic blur: switchable Clone / Copy managers — work plan

Written 2026-12-26 as a hand-off for a new conversation. Line numbers refer to
`BlurCinnamon@klangman/6.0/extension.js` at commit `8c950d3` (2026-12-26, 8,720 lines). Re-check
them before editing, since the file moves fast.

## Goal

Dynamic blur currently rebuilds what's behind each blurred surface from `Clutter.Clone`s of every
window below it (CloneManager). The goal is a second approach, **copy mode**, that copies the pixels
Muffin has *already drawn* behind the surface (`Cogl.blit_framebuffer`) and blurs that. A setting
switches between the two modes so they can be A/B tested.

Expected benefits of copy mode:
- **Simplicity and correctness (the main win).** It removes clone lifecycle bugs: drag desync,
  stale-pixel ghosting and artifact mitigation, Burn-My-Windows clone special-casing, and the
  X11-only wallpaper actor in the dynamic path. It shows what's really behind the surface, including
  other blurred surfaces, Cinnamon UI and other extensions' actors.
- **CPU.** There's no JavaScript reacting to every window move, restack or focus change to
  create, sort or destroy clones.
- **GPU.** A modest gain, growing with the number of blurred surfaces × windows beneath them. The
  blur passes themselves (the expensive part) are unchanged.
- **Wayland.** The dynamic path no longer depends on `Meta.X11BackgroundActor`.

Static blur stays as it is; blurring only the wallpaper is still the cheapest option.

## Proven so far (Looking Glass, stock Cinnamon/Muffin, X11)

`blittest.js` (in the appendix) confirmed:
- `Cogl.blit_framebuffer` exists. `Cogl.Framebuffer.prototype.blit` (the newer Mutter name) doesn't.
- A plain `Clutter.Effect` subclass's `vfunc_paint(paintContext, flags)` is called, and
  `paintContext.get_framebuffer()` is the screen when the actor is in `Main.uiGroup`.
- **Binding gaps in Muffin, with workarounds:**
  - `Clutter.get_default_backend().get_cogl_context()` isn't callable. Use
    `framebuffer.get_context()`.
  - `Cogl.Texture2D.new_with_size` / `Cogl.texture_2d_new_with_size` aren't exposed. Use the old
    deprecated `Cogl.Texture.new_with_size(w, h, flags, format)` (also
    `Cogl.texture_new_with_size`) with `NO_SLICING | NO_AUTO_MIPMAP` and `RGBA_8888_PRE`
    (raw value 147 if `Cogl.PixelFormat` isn't exposed).
  - `Clutter.OffscreenEffect.get_texture()` returns `null` from JS, because it returns a
    `CoglHandle` that GJS can't convert. So an offscreen effect's own texture can't be borrowed.
- **Result:** the copy was the right way up, aligned, and updated live as windows moved underneath.
  The test redrew at about 30 fps.

## Phase 1 — move CloneManager into `CloneManager.js` (no behaviour change)

Do this first so the interface a CopyManager must match becomes a real file boundary. Every step
below should be behaviour-neutral and testable with normal dynamic-blur testing.

### Step 1: route callers that bypass the manager through it
`cloneWindowsForBackgroundNow()` is called directly from outside the clone code at **3305, 4378,
4389, 6335**. Add a manager method (e.g. `refreshBackgroundNow(background, desktopOnly)`) and
switch those callers to it. Also check that the other direct `cloneManager.*` uses all go through
methods: `backgroundClipChanged` (2959, 7344, 7382), `backgroundClipChangedNow` (4792, 5887, 7002),
`updateArtifactMitigation` (8192).

### Step 2: move shared helpers out of the clone section
These live inside the clone section (about lines 640–1980) but are used by the blur classes too, and
CopyManager will need them. They go into `utils.js` or a new `geometry.js`, **not**
`CloneManager.js`:

| Helper | Used outside the clone section at |
|---|---|
| `getExpandedRect` | 2656, 2928, 3010, 6572, 6953 |
| `getBackgroundClip` | 2923, 2957, 6938 |
| `connectDeferredClip` | 3564, 4246, 7750 |
| `_stageTransform` | 6619, 6871, 6892, 7537 |
| `_frameInActorCoordinates` | 6624, 6844, 6851, 7531 |
| `_stageRectInActorCoordinates` | 6952 |
| `panelHiddenByFullscreen`, `getPanelRect` | 3851, 3877, 3942, 4578 / 3938 |
| `getRoundedCornersNotifier`, `getCubeNotifier` | 6740, 6742 / 3629, 7593 |

`_stagePosition` and `getSamplingBounds` come along as dependencies, and `STAGE_TRANSFORM_SIGNALS`
goes with `_stageTransform`.

**Wallpaper clone code (`addStaticWallpaper` at 2000, through about 2140).** The Wayland
`csd-background` wallpaper clone is needed for static blur in both modes. It calls
`findCloneLoop` / `refuseCloneLoop` (2133/2135) and `destroyClones` (2059), and
`isWallpaperWindow` / `hasStaticWallpaper` / `hasLayerShellBackgrounds` (1983–1999) are used in
several places. Either export those three from `CloneManager.js`, or move the clone-loop check and
the wallpaper helpers into the shared module. The second is cleaner.

### Step 3: break dependencies on extension.js globals
The clone code uses `debugMsg` (36 times, defined at 377) and `settings.windowArtifactMitigation`.
A module can't import those back from `extension.js` without a circular dependency.
- Move `debugMsg` (and whatever debug setting it reads) into `utils.js`.
- Pass the settings object, or just the artifact-mitigation flag, into the CloneManager
  constructor, and keep refreshing it through `updateArtifactMitigation()`.

### Step 4: cut and paste into `CloneManager.js`
Move `class CloneManager` (1513) plus its private helpers: the artifact-mitigation state and
functions (697–806), clone geometry, create/sync/destroy/restack, `applyNewCloneList`,
`windowIsOnWorkspace`, `cancelWindowCloneUpdate`, `cloneWindowsForBackground(Now)`, the effect-clone
helpers and `WINDOW_EFFECT_SIGNALS`. Load it with the existing `importLocal()` helper (line 99).

**Cinnamon 6.8 importer gotcha:** per the comment at lines 94–96, the xlet importer only exposes
top-level `var` / `function` names. Export as `var CloneManager = class CloneManager { … }`, not a
bare `class` declaration, or it won't be visible through `Me.imports`.

### Step 5: manager factory and setting
- Rename the module-level `cloneManager` (230) to e.g. `dynamicManager`. The `BlurBase` helpers
  (`_isDynamicEffectActive` 2445, `_createDynamicEffect` 2452, `_destroyDynamicEffect` 2459,
  `_raise/_lowerDeskletDynamicBackground` 2469/2475) create it through a factory.
- Add a setting `dynamic-blur-source: clone | copy` to `settings-schema.json`, with only `clone`
  wired up at first.
- Changing the setting tears down and rebuilds every dynamic background, using the same pattern as a
  blur-type change.

**The interface both managers implement:**
`addBackground(background, owner, desktopOnly)`, `removeBackground`, `getBackgroundCount`,
`destroy`, `isDynamicEffectActive`, `backgroundClipChanged`, `backgroundClipChangedNow`,
`refreshBackground(Now)`, `raiseDeskletBackground`, `lowerDeskletBackground`,
`updateArtifactMitigation`. Clone-only methods are no-ops in CopyManager.

## Pre-tests before Phase 2 (Looking Glass, using blittest.js)

1. **Inside a translucent window.** Put the test box inside a window's compositor actor
   (`metaWindow.get_compositor_private()`, at child index 0, the way BlurApplications places
   `background`) and set that window's opacity below 100%. If Muffin redirects the window offscreen
   to apply opacity, `paintContext.get_framebuffer()` will be that offscreen buffer and the copy will
   be black or empty. Blur my Shell handles this by copying from the stage view's framebuffer,
   tracked with `before-paint` / `after-paint`. Find out whether Muffin exposes that from JS. If it
   doesn't, window blur may have to stay on clones while panels, menus, OSDs and the rest use copy
   mode.
2. **With `LIVE = false`.** Drag a window across only part of the box. Stale or torn content shows
   how much the CopyManager's redraw tracking will have to do on stock Muffin's partial redraws.
3. Box on the **second monitor**, and at a **HiDPI / UI scale** other than 1.
4. Repeat in a **Wayland** session.

## Phase 2 — `CopyManager.js` and the copy path

### Wiring the copy into the effect chain
The corner, desaturate and blur effects are offscreen effects. By the time the innermost one paints
the actor, the current framebuffer is the previous effect's offscreen buffer, not the screen.
Therefore:
- **The capture runs outermost.** Add a capture effect *first*, ahead of the corner effect. Its
  `vfunc_pre_paint` runs before any redirect, while the framebuffer is still the screen, and blits the
  **expanded** viewport rect (visible rect plus blur sampling margin, from `getExpandedRect`) into a
  texture. It draws nothing itself. Document why it must precede the corner effect, since the corner
  effect currently has to be first to stop blur spilling past its clip.
- **The copy is drawn innermost.** In copy mode the scene source becomes a small custom actor whose
  `vfunc_paint` draws the captured texture, replacing the `X11BackgroundActor` + `_blurCinnamonGroup`
  clone group. The blur chain on `viewport` then runs unchanged, and the existing viewport sizing and
  margin logic still apply.
- Implement this in `_createBackgroundAndEffects` (search for it; about 2496 at this commit) behind a
  `copyMode` flag, about the size of the earlier viewport refactor.
- Handle clone paints (Expo/Overview thumbnails, `actor.is_in_clone_paint()`) and a parent that
  renders offscreen. Blur my Shell's `capture.js` keeps separate capture targets per clone and per
  stage view for this.
- Recreate the texture when the expanded rect's size changes, but reuse it across small changes
  (Blur my Shell PR #1030 reuses effect textures instead of reallocating on every resize).

### CopyManager's job: queue redraws
A `Clutter.Clone` redraws automatically when its source changes; a copy doesn't. CopyManager has to:
- Keep the list of copy-mode backgrounds and their expanded stage rects.
- Listen to window actors' `damaged` signal (confirmed on Kevin's Muffin; check stock Muffin), plus
  window move/resize, map/unmap/minimize/destroy and workspace switches. On each event, call
  `queue_redraw()` on every background whose expanded rect overlaps the change.
- Propagate the redraw through chains of overlapping blurred surfaces (see Blur my Shell
  `damage.js`, `queueBackdropRedraw()`).

This is a far smaller job than CloneManager's: no clones to create, sort or destroy, only overlap
checks.

### Risks
- The translucent-window offscreen redirect (pre-test 1) is the biggest unknown.
- Partial redraws: if the redraw clip doesn't cover the whole expanded rect, the blur reads stale
  pixels at its edges.
- Reading the screen buffer mid-frame stays on the GPU on desktop drivers, but check both the NVIDIA
  laptop and the AMD desktop.

## Measuring the A/B

Use a heavy case: several stacked windows with blur, plus panels and menus. Drag a window across them
in each mode and compare:
- **CPU:** Cinnamon's CPU in `top`. The difference should show here first.
- **GPU:** `nvtop` or `radeontop`.

## References (Blur my Shell, aunetx/blur-my-shell master, Nov 2026)

- `src/render/backdrop/capture.js`: capture effect using `Cogl.blit_framebuffer`, capture geometry
  from the modelview/projection matrices, offscreen-ancestor handling, per-clone targets.
- `src/render/backdrop/painted_view.js`: tracks the stage view being painted (`before-paint` /
  `after-paint`) so a capture inside an offscreen can still read the screen.
- `src/render/backdrop/damage.js`: redraw propagation between overlapping backdrops.
- PR #976 (the "unified pipeline backend" that replaced `Shell.BlurEffect`), PR #1112 (capture
  needs a blur-radius margin around the surface), PR #1030 (texture reuse on resize).

## Appendix — blittest.js (working version)

Run in Looking Glass:
`eval(imports.byteArray.toString(imports.gi.GLib.file_get_contents('/tmp/blittest.js')[1]))`.
Check with `global._blitTest.status()` and remove with `global._blitTest.destroy()`.

```js
(function () {
    const { Clutter, Cogl, GLib, GObject, St } = imports.gi;
    const Main = imports.ui.main;

    const LIVE = true;   // false = only redraw when Clutter decides to (shows the damage problem)

    if (global._blitTest) {
        global._blitTest.destroy();
        global._blitTest = null;
    }
    global._blitTestError = null;

    const blit = Cogl.Framebuffer.prototype.blit
        ? (src, ...args) => src.blit(...args)
        : Cogl.blit_framebuffer;
    const newTexture = (Cogl.Texture && Cogl.Texture.new_with_size) || Cogl.texture_new_with_size;
    // COGL_PIXEL_FORMAT_RGBA_8888_PRE = 3 | A_BIT(16) | PREMULT_BIT(128) = 147
    const format = (Cogl.PixelFormat && Cogl.PixelFormat.RGBA_8888_PRE) || 147;
    const flags = Cogl.TextureFlags.NO_SLICING | Cogl.TextureFlags.NO_AUTO_MIPMAP;

    const report = [
        'blit: ' + (blit ? 'yes' : 'NO'),
        'texture constructor: ' + (newTexture ? 'yes' : 'NO'),
        'Cogl.PixelFormat exposed: ' + !!Cogl.PixelFormat + ' (format=' + format + ')',
    ];
    if (!blit || !newTexture)
        return report.join('\n') + '\n=> Missing binding, stopping.';

    // Fresh GType name each run so edits take effect without restarting Cinnamon
    global._blitTestRun = (global._blitTestRun || 0) + 1;
    const EffectClass = GObject.registerClass({
        GTypeName: `BlitTestEffect${global._blitTestRun}`,
    }, class BlitTestEffect extends Clutter.Effect {
        vfunc_paint(paintContext, paintFlags) {
            const actor = this.get_actor();
            if (!this._failed) {
                try {
                    this._copyBehind(paintContext, actor);
                } catch (e) {
                    this._failed = true;
                    global._blitTestError = `${this._stage}: ${e}`;
                    global.logError('blittest: ' + global._blitTestError);
                }
            }
            actor.continue_paint(paintContext);
        }

        _copyBehind(paintContext, actor) {
            this._stage = 'framebuffer';
            const fb = paintContext.get_framebuffer();
            const [x, y] = actor.get_transformed_position();
            const w = Math.round(actor.width);
            const h = Math.round(actor.height);

            if (!this._tex) {
                this._stage = 'texture';
                this._tex = newTexture(w, h, flags, format);
                if (!this._tex)
                    throw new Error('texture constructor returned null');
                this._stage = 'offscreen';
                this._offscreen = Cogl.Offscreen.new_with_texture(this._tex);
                this._offscreen.allocate();
                this._stage = 'pipeline';
                this._pipeline = Cogl.Pipeline.new(fb.get_context());
                this._pipeline.set_layer_texture(0, this._tex);
                this._pipeline.set_color4ub(255, 150, 150, 255);   // pink tint = "this is the copy"
            }

            this._stage = 'blit';
            blit(fb, this._offscreen, Math.round(x), Math.round(y), 0, 0, w, h);
            this._stage = 'draw';
            fb.draw_textured_rectangle(this._pipeline, 0, 0, w, h, 0, 0, 1, 1);
            this._frames = (this._frames || 0) + 1;
        }
    });

    const box = new St.Widget({
        x: 200, y: 200, width: 400, height: 250,
        reactive: false,
        style: 'border: 2px solid lime;',
    });
    const effect = new EffectClass();
    Main.uiGroup.add_child(box);
    box.add_effect(effect);

    let timer = 0;
    if (LIVE) {
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 33, () => {
            box.queue_redraw();
            return GLib.SOURCE_CONTINUE;
        });
    }

    global._blitTest = {
        box, effect,
        status: () => `frames=${effect._frames || 0} error=${global._blitTestError || 'none'}`,
        destroy() {
            if (timer)
                GLib.source_remove(timer);
            box.destroy();
        },
    };

    return report.join('\n') + '\n=> Test box added. Run global._blitTest.status() for frames / errors.';
})()
```

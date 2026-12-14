/**
 * West Marches Atlas — Custom Foundry v14 CanvasLayer (group: "interface")
 *
 * Handles:
 * - GM X-ray under-fog overlay (so the GM sees unexplored biomes, rivers, roads & POIs while players see fog)
 * - Live 60 FPS brush preview during pointer drag before batched flag commit + background bake
 * - Optional (q, r) coordinates & GM 🔒 lock indicators
 * - Interactive canvas hover highlight & click/drag pointer callbacks for GM Brush HUD & Player Note picker
 */

import {
  ASSET_ROOT,
  HEX_DIRS,
  MODULE_ID,
  POIS,
  TWO_OVER_SQRT3,
  cellKey,
  hexCenterPixel,
  hexEdgeMidpoint,
  hexJunctionPoint,
  hexVertices,
  offsetToWorldAxial,
  pixelToOffsetOddR,
  worldAxialToOffset
} from "../constants.mjs";
import { iterateWorldGrid } from "../generator/world-gen.mjs";

export class WestMarchesOverlayLayer extends foundry.canvas.layers.CanvasLayer {
  static get layerOptions() {
    return foundry.utils.mergeObject(super.layerOptions, {
      name: "westMarchesAtlas",
      zIndex: 550
    });
  }

  constructor() {
    super();
    this.xrayContainer = null;
    this.previewGraphics = null;
    this.labelsContainer = null;
    this.highlightGraphics = null;

    this._activeTool = null; // { mode, onHexDown, onHexClick, onHexDrag, onHexUp, onHover }
    this._onQuickInspect = null;
    this._isDragging = false;
    this._lastHoverKey = null;
    this._selectedKey = null;
    this._boundPointerHandlers = null;
    this._domViewHandlers = null;
    this._clickStart = null;
  }

  async _draw(options) {
    await super._draw(options);
    this.xrayContainer = this.addChild(new PIXI.Container());
    this.previewGraphics = this.addChild(new PIXI.Graphics());
    this.labelsContainer = this.addChild(new PIXI.Container());
    this.highlightGraphics = this.addChild(new PIXI.Graphics());

    this.refreshOverlay();
    this._bindStageEvents();

    // Reconnect any open Brush Inspector / Player Note HUD after canvas redraws
    foundry.applications.instances.get("west-marches-brush-hud")?._installCanvasTool?.();
    foundry.applications.instances.get("west-marches-player-note")?._installCanvasTool?.();
  }

  setQuickInspectHandler(fn) {
    this._onQuickInspect = typeof fn === "function" ? fn : null;
  }

  async _tearDown(options) {
    this._unbindStageEvents();
    this.removeChildren().forEach((c) => c.destroy({ children: true }));
    this.xrayContainer = null;
    this.previewGraphics = null;
    this.labelsContainer = null;
    this.highlightGraphics = null;
    await super._tearDown(options);
  }

  isOverworldActive() {
    return Boolean(canvas?.scene?.getFlag(MODULE_ID, "isOverworld"));
  }

  setToolHandler(handler) {
    this._activeTool = handler;
    this._isDragging = false;
    if (handler?.capturePointer) {
      this.eventMode = "static";
      this.hitArea = { contains: () => true };
    } else {
      this.eventMode = "passive";
      this.hitArea = null;
    }
  }

  setSelectedHex(key) {
    this._selectedKey = key;
    this._drawHighlight();
  }

  clearPreview() {
    this.previewGraphics?.clear();
  }

  /**
   * Draw instant 60 FPS visual preview for a hex modified during a brush drag.
   */
  drawHexPreview(wq, wr, colorHex = 0xfacc15, alpha = 0.42) {
    const world = canvas?.scene?.getFlag(MODULE_ID, "world");
    if (!world || !this.previewGraphics) return;
    const off = worldAxialToOffset(wq, wr, world.hubOffset);
    const center = hexCenterPixel(off.i, off.j, world.hexSize);
    const verts = hexVertices(center.x, center.y, world.hexSize);
    this.previewGraphics.lineStyle(3, colorHex, 0.9);
    this.previewGraphics.beginFill(colorHex, alpha);
    this.previewGraphics.drawPolygon(verts.flatMap((v) => [v.x, v.y]));
    this.previewGraphics.endFill();
  }

  refreshOverlay() {
    if (!this.xrayContainer || !this.labelsContainer) return;
    this.xrayContainer.removeChildren().forEach((c) => c.destroy({ children: true }));
    this.labelsContainer.removeChildren().forEach((c) => c.destroy({ children: true }));

    if (!this.isOverworldActive()) return;
    const world = canvas.scene.getFlag(MODULE_ID, "world");
    const cells = canvas.scene.getFlag(MODULE_ID, "cells");
    if (!world || !cells) return;

    const state = { world, cells };
    const entries = iterateWorldGrid(state);
    const hexSize = world.hexSize || 180;
    const hexW = hexSize;
    const hexH = hexSize * TWO_OVER_SQRT3;

    const xrayEnabled = game.user?.isGM && Boolean(game.settings.get(MODULE_ID, "gmXrayFog"));
    const showCoords = Boolean(game.settings.get(MODULE_ID, "showHexCoords"));

    // 1. GM X-Ray Under-Fog Overlay
    if (xrayEnabled) {
      const roadNet = new PIXI.Graphics();
      const riverNet = new PIXI.Graphics();

      for (const { cell, center } of entries) {
        if (cell.explored) continue;

        const texPath = `${ASSET_ROOT}/hexes/${cell.biome}_0${cell.variant || 1}.webp`;
        const sprite = PIXI.Sprite.from(texPath);
        sprite.anchor.set(0.5, 0.5);
        sprite.position.set(center.x, center.y);
        sprite.width = hexW * 0.98;
        sprite.height = hexH * 0.98;
        sprite.alpha = 0.58;
        this.xrayContainer.addChild(sprite);

        // Draw hidden rivers & roads with matching organic curves & dark cartographic outline
        const drawNet = (g, dirs, c, outlineColor, fillColor, outlineW, fillW, isRiver) => {
          const uniqueDirs = Array.from(new Set(dirs || [])).filter((d) => d >= 0 && d < 6).sort((a, b) => a - b);
          if (!uniqueDirs.length) return;
          const pts = uniqueDirs.map((d) => hexEdgeMidpoint(center.x, center.y, hexSize, d));
          const j = hexJunctionPoint(center.x, center.y, c.wq, c.wr, hexSize, Boolean(c.poi), isRiver ? 31 : 7);

          const tracePass = (width, color) => {
            g.lineStyle({ width, color, alpha: 0.78, cap: PIXI.LINE_CAP.ROUND, join: PIXI.LINE_JOIN.ROUND });
            if (pts.length === 1) {
              const mx = (pts[0].x + j.x) * 0.5 + (j.y - pts[0].y) * 0.14;
              const my = (pts[0].y + j.y) * 0.5 + (pts[0].x - j.x) * 0.14;
              g.moveTo(pts[0].x, pts[0].y);
              g.quadraticCurveTo(mx, my, j.x, j.y);
            } else if (pts.length === 2) {
              g.moveTo(pts[0].x, pts[0].y);
              g.quadraticCurveTo(j.x, j.y, pts[1].x, pts[1].y);
            } else {
              for (const p of pts) {
                g.moveTo(p.x, p.y);
                g.quadraticCurveTo((p.x + j.x) * 0.5, (p.y + j.y) * 0.5, j.x, j.y);
              }
            }
            if (isRiver && pts.length === 1 && !c.poi) {
              g.lineStyle(0);
              g.beginFill(color, 0.78);
              g.drawCircle(j.x, j.y, width * 0.62);
              g.endFill();
            }
          };
          tracePass(outlineW, outlineColor);
          tracePass(fillW, fillColor);
        };
        drawNet(riverNet, cell.rivers, cell, 0x0f172a, 0x38bdf8, 11, 7, true);
        drawNet(roadNet, cell.roads, cell, 0x1c1917, 0xd6b07a, 8, 5, false);

        if (cell.poi) {
          const icon = POIS[cell.poi.type]?.icon;
          if (icon) {
            const pSprite = PIXI.Sprite.from(icon);
            pSprite.anchor.set(0.5, 0.5);
            pSprite.position.set(center.x, center.y - hexSize * 0.04);
            pSprite.width = hexSize * 0.40;
            pSprite.height = hexSize * 0.40;
            pSprite.alpha = 0.78;
            this.xrayContainer.addChild(pSprite);
          }
        }
      }
      this.xrayContainer.addChild(riverNet);
      this.xrayContainer.addChild(roadNet);
    }

    // 2. Hex Coordinates & GM Lock Badges
    if (showCoords || game.user?.isGM) {
      const coordStyle = new PIXI.TextStyle({
        fontSize: 12,
        fontWeight: "600",
        fill: "#f8fafc",
        stroke: "#09090b",
        strokeThickness: 3
      });

      for (const { wq, wr, cell, center } of entries) {
        if (showCoords && (cell.explored || xrayEnabled)) {
          const txt = new PIXI.Text(`${wq},${wr}`, coordStyle);
          txt.anchor.set(0.5, 0.5);
          txt.position.set(center.x, center.y - hexH * 0.36);
          txt.alpha = 0.85;
          this.labelsContainer.addChild(txt);
        }
        if (game.user?.isGM && cell.locked) {
          const lockTxt = new PIXI.Text("🔒", { fontSize: 13 });
          lockTxt.anchor.set(0.5, 0.5);
          lockTxt.position.set(center.x + hexW * 0.28, center.y - hexH * 0.24);
          this.labelsContainer.addChild(lockTxt);
        }
      }
    }

    this._drawHighlight();
  }

  _drawHighlight() {
    if (!this.highlightGraphics) return;
    this.highlightGraphics.clear();
    if (!this.isOverworldActive()) return;
    const world = canvas?.scene?.getFlag(MODULE_ID, "world");
    if (!world) return;

    const drawHexRing = (key, color, width, alpha) => {
      if (!key) return;
      const [wq, wr] = key.split(",").map(Number);
      const off = worldAxialToOffset(wq, wr, world.hubOffset);
      if (off.i < 1 || off.i > world.rows || off.j < 1 || off.j > world.cols) return;
      const center = hexCenterPixel(off.i, off.j, world.hexSize);
      const verts = hexVertices(center.x, center.y, world.hexSize);
      this.highlightGraphics.lineStyle(width, color, alpha);
      this.highlightGraphics.drawPolygon(verts.flatMap((v) => [v.x, v.y]));
    };

    if (this._lastHoverKey) drawHexRing(this._lastHoverKey, 0xfef08a, 3, 0.7);
    if (this._selectedKey) drawHexRing(this._selectedKey, 0xf59e0b, 5, 0.95);
  }

  _clientToHex(clientX, clientY) {
    if (!this.isOverworldActive() || !canvas?.app?.renderer || !canvas?.stage) return null;
    const world = canvas?.scene?.getFlag(MODULE_ID, "world");
    const cells = canvas?.scene?.getFlag(MODULE_ID, "cells");
    if (!world || !cells) return null;

    const globalPt = new PIXI.Point();
    if (canvas.app.renderer.events?.mapPositionToPoint) {
      canvas.app.renderer.events.mapPositionToPoint(globalPt, clientX, clientY);
    } else if (canvas.app.view) {
      const rect = canvas.app.view.getBoundingClientRect();
      globalPt.set(clientX - rect.left, clientY - rect.top);
    }
    const pt = canvas.stage.toLocal(globalPt);
    const off = pixelToOffsetOddR(pt.x, pt.y, world.hexSize);
    if (off.i < 1 || off.i > world.rows || off.j < 1 || off.j > world.cols) return null;

    const { wq, wr } = offsetToWorldAxial(off.i, off.j, world.hubOffset);
    const key = cellKey(wq, wr);
    const cell = cells[key];
    if (!cell) return null;
    return { wq, wr, i: off.i, j: off.j, key, cell };
  }

  _pointerEventToHex(event) {
    if (!this.isOverworldActive()) return null;
    const world = canvas?.scene?.getFlag(MODULE_ID, "world");
    const cells = canvas?.scene?.getFlag(MODULE_ID, "cells");
    if (!world || !cells) return null;

    const pt = event.getLocalPosition(canvas.stage);
    const off = pixelToOffsetOddR(pt.x, pt.y, world.hexSize);
    if (off.i < 1 || off.i > world.rows || off.j < 1 || off.j > world.cols) return null;

    const { wq, wr } = offsetToWorldAxial(off.i, off.j, world.hubOffset);
    const key = cellKey(wq, wr);
    const cell = cells[key];
    if (!cell) return null;
    return { wq, wr, i: off.i, j: off.j, key, cell };
  }

  _bindStageEvents() {
    this._unbindStageEvents();
    if (!canvas?.stage) return;

    const onDown = (ev) => {
      if (!this._activeTool?.capturePointer || ev.button !== 0) return;
      ev.stopPropagation();
      const info = this._pointerEventToHex(ev);
      if (!info) return;
      this._isDragging = true;
      this._activeTool.onHexDown?.(info, ev);
    };

    const onMove = (ev) => {
      if (!this._activeTool?.capturePointer) return;
      if (this._isDragging) ev.stopPropagation();
      const info = this._pointerEventToHex(ev);
      const nextKey = info?.key ?? null;
      if (nextKey !== this._lastHoverKey) {
        this._lastHoverKey = nextKey;
        this._drawHighlight();
        this._activeTool.onHover?.(info, ev);
      }
      if (this._isDragging && info) {
        this._activeTool.onHexDrag?.(info, ev);
      }
    };

    const onUp = (ev) => {
      if (!this._isDragging || !this._activeTool?.capturePointer) return;
      ev.stopPropagation();
      this._isDragging = false;
      this._activeTool?.onHexUp?.(ev);
    };

    this.on("pointerdown", onDown);
    canvas.stage.on("pointerdown", onDown);
    canvas.stage.on("pointermove", onMove);
    canvas.stage.on("pointerup", onUp);
    canvas.stage.on("pointerupoutside", onUp);
    this._boundPointerHandlers = { onDown, onMove, onUp };

    // Native DOM click/hover listeners on the canvas element for non-capturing Inspecter & Alt+Click shortcut
    // (immune to TokenLayer / NoteLayer MouseInteractionManager swallowing PIXI clicks)
    const view = canvas.app?.view;
    if (view) {
      const onDomDown = (ev) => {
        if (ev.button !== 0 || ev.target !== view) return;
        if (!this.isOverworldActive()) return;
        this._clickStart = { x: ev.clientX, y: ev.clientY, altKey: ev.altKey };
      };
      const onDomMove = (ev) => {
        if (this._activeTool?.capturePointer || !this._activeTool) return;
        if (ev.target !== view) return;
        const info = this._clientToHex(ev.clientX, ev.clientY);
        const nextKey = info?.key ?? null;
        if (nextKey !== this._lastHoverKey) {
          this._lastHoverKey = nextKey;
          this._drawHighlight();
          this._activeTool.onHover?.(info, ev);
        }
      };
      const onDomUp = (ev) => {
        if (ev.button !== 0 || !this._clickStart) return;
        const start = this._clickStart;
        this._clickStart = null;
        if (ev.target !== view) return;
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) >= 7) return;
        const info = this._clientToHex(ev.clientX, ev.clientY);
        if (!info) return;

        if ((ev.altKey || start.altKey) && game.user?.isGM && this._onQuickInspect) {
          this._onQuickInspect(info, ev);
          return;
        }
        if (this._activeTool && !this._activeTool.capturePointer) {
          this._activeTool.onHexClick?.(info, ev);
        }
      };

      view.addEventListener("pointerdown", onDomDown);
      view.addEventListener("pointermove", onDomMove);
      view.addEventListener("pointerup", onDomUp);
      this._domViewHandlers = { view, onDomDown, onDomMove, onDomUp };
    }
  }

  _unbindStageEvents() {
    if (this._boundPointerHandlers) {
      const { onDown, onMove, onUp } = this._boundPointerHandlers;
      this.off("pointerdown", onDown);
      if (canvas?.stage) {
        canvas.stage.off("pointerdown", onDown);
        canvas.stage.off("pointermove", onMove);
        canvas.stage.off("pointerup", onUp);
        canvas.stage.off("pointerupoutside", onUp);
      }
      this._boundPointerHandlers = null;
    }
    if (this._domViewHandlers) {
      const { view, onDomDown, onDomMove, onDomUp } = this._domViewHandlers;
      view.removeEventListener("pointerdown", onDomDown);
      view.removeEventListener("pointermove", onDomMove);
      view.removeEventListener("pointerup", onDomUp);
      this._domViewHandlers = null;
    }
    this._clickStart = null;
  }
}

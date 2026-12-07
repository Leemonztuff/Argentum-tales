import * as THREE from 'three';
import { GameMap, PlayerCharacter, ActiveMob, FloatingText, SelectedTarget, NPC } from '../types/game';
import { MOBS } from '../data/mobs';
import { SPRITESHEETS, CLASS_SPRITES, NPC_SPRITES, DEFAULT_MOB_SPRITE, DEFAULT_NPC_SPRITE, BODY_SPRITES, HEAD_SPRITES, NEW_BODY_SPRITES, ARMOR_BODY_SPRITES, NEW_NPC_SPRITES } from '../data/spritesheets';
import { PLAYER_ACTION_SPRITES, PlayerAction } from '../data/spritesheets';
import { AssetLoader } from './AssetLoader';
import { EnvironmentGenerator } from './EnvironmentGenerator';
import { TextureAtlas, AtlasTextureType } from './TextureAtlas';
import { PixelShaderConfig, ShaderPresetMode } from './PixelShaderPass';
import { SpritePBRGenerator, SpriteMaterialTextures } from './SpritePBRGenerator';
import { CameraManager, getCameraReferenceDistance } from './CameraManager';
import { SpriteInstancingManager } from './SpriteInstancingManager';
import {
  getHandSocket,
  getNeckAnchor,
  getSocketBobPx,
  socketToCanvas,
  getWeaponScale,
  WEAPON_HEIGHT_RATIO,
  type ContentRect,
  type HandSocket,
} from './SpriteSockets';
import { getWeaponSpriteUrl, WEAPON_SPRITES } from '../data/weaponSprites';
import { VfxPool } from '../services/vfxPool';

import {
  HP_BAR,
  QUAD_CENTER_TO_FEET_UNIT,
  SHADOW_RADIUS,
  SPRITE_CANVAS,
  SPRITE_LAYOUT,
  canvasYToWorldY,
  getEntityWorldScale,
  getFeetOffsetWorld,
} from './worldScale';
import { PostProcessingManager } from './PostProcessingManager';

export { type SpriteMaterialTextures };

// Head Calibration System for body+head sprite composition
export interface HeadCalibrationConfig {
  offsetY: number;
  offsetX: number;
  scaleRatio: number;
  overlap: number;
}

export const DEFAULT_HEAD_CALIBRATION: HeadCalibrationConfig = {
  // offsetY: whole-head vertical nudge (px). 0 = neutral; the head moves freely
  // and the AUTO-FIT (not a hard clamp) keeps the crown inside the canvas.
  offsetY: 0,
  offsetX: 0,
  // scaleRatio: multiplier on the chibi head ratio (0.4375 base → 1.2 ≈ 0.52 body).
  scaleRatio: 1.2,
  // overlap: how deep the chin sinks below the neck line (px). Larger = head sits
  // lower over the chest; drives the effective vertical position of the crown.
  overlap: 44,
};

// --- Calibracion de cabeza v3: base global + override por vista (facing) ---
export type HeadFacing = 'up' | 'down' | 'left' | 'right';

interface HeadCalibrationStore {
  base: HeadCalibrationConfig;
  perFacing: Partial<Record<HeadFacing, Partial<HeadCalibrationConfig>>>;
}

let headCalibrationStore: HeadCalibrationStore = {
  base: { ...DEFAULT_HEAD_CALIBRATION },
  perFacing: {},
};
const activeRenderers: Set<Game3DRenderer> = new Set();

const HEAD_CALIBRATION_KEY = 'ao_head_calibration_v3';
try {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem(HEAD_CALIBRATION_KEY);
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<HeadCalibrationStore>;
      if (parsed.base) headCalibrationStore.base = { ...DEFAULT_HEAD_CALIBRATION, ...parsed.base };
      if (parsed.perFacing) headCalibrationStore.perFacing = parsed.perFacing;
    } else {
      // Migracion v2/v1: conserva solo scaleRatio/offsetX como base global.
      const legacy = localStorage.getItem('ao_head_calibration_v2') || localStorage.getItem('ao_head_calibration');
      if (legacy) {
        const parsed = JSON.parse(legacy);
        if (typeof parsed.scaleRatio === 'number') headCalibrationStore.base.scaleRatio = parsed.scaleRatio;
        if (typeof parsed.offsetX === 'number') headCalibrationStore.base.offsetX = parsed.offsetX;
      }
    }
  }
} catch (e) {
  console.warn('[Game3DRenderer] Error loading saved head calibration:', e);
}

export function persistHeadCalibration(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(HEAD_CALIBRATION_KEY, JSON.stringify(headCalibrationStore));
    }
  } catch (e) {}
}

/** Calibracion efectiva: base global + override de la vista dada. */
export function getHeadCalibration(facing?: HeadFacing): HeadCalibrationConfig {
  return {
    ...headCalibrationStore.base,
    ...(facing ? (headCalibrationStore.perFacing[facing] ?? {}) : {}),
  };
}

/** Lee la base global y los overrides por vista (para la UI). */
export function getHeadCalibrationStore(): HeadCalibrationStore {
  return JSON.parse(JSON.stringify(headCalibrationStore));
}

/**
 * Ajusta la calibracion. Con `facing` guarda override solo para esa vista;
 * sin facing, ajusta la base global. Persiste en localStorage (v3).
 */
export function setHeadCalibration(config: Partial<HeadCalibrationConfig>, facing?: HeadFacing): void {
  if (facing) {
    headCalibrationStore.perFacing = {
      ...headCalibrationStore.perFacing,
      [facing]: { ...(headCalibrationStore.perFacing[facing] ?? {}), ...config },
    };
  } else {
    headCalibrationStore.base = { ...headCalibrationStore.base, ...config };
  }
  persistHeadCalibration();
  activeRenderers.forEach((renderer) => {
    renderer.invalidateAllCharacterSprites();
  });
}

/** Resetea una vista (o todo si no se indica facing). */
export function resetHeadCalibration(facing?: HeadFacing): void {
  if (facing) {
    const pf = { ...headCalibrationStore.perFacing };
    delete pf[facing];
    headCalibrationStore.perFacing = pf;
  } else {
    headCalibrationStore = { base: { ...DEFAULT_HEAD_CALIBRATION }, perFacing: {} };
  }
  persistHeadCalibration();
  activeRenderers.forEach((r) => r.invalidateAllCharacterSprites());
}

export function getActiveRenderer(): Game3DRenderer | null {
  for (const renderer of activeRenderers) return renderer;
  return null;
}

// Magenta/fuchsia chroma-key: pixels close to (255, 0, 255) become transparent.
// Used for spritesheets exported with a magenta background instead of an alpha
// channel (e.g. JPEG player spritesheets). Pure-alpha PNGs are left untouched.
const MAGENTA_TOLERANCE = 60;

// Sprite sheet frame grid. The 1295x1295 WebP body sheets (Armor/, Clothes/,
// Npc-0x.webp) are 4 cols x 4 rows (facing front/left/right/back) of ~320x320
// frames laid out on a ~325px stride (5px gutters). Older normalized PNG sheets
// use a clean width/4 stride. The stride is measured from separator lines so
// padding variation between frames never shifts the sampled cells.
export interface SpriteSheetGrid {
  cols: number;
  rows: number;
  strideX: number;
  strideY: number;
  frameW: number;
  frameH: number;
}

const gridCache = new Map<string, SpriteSheetGrid>();

export function bandStarts(counts: number[], size: number, threshold: number): number[] {
  const gaps: Array<[number, number]> = [];
  for (let i = 0; i < size; i++) {
    if (counts[i] <= threshold) {
      const last = gaps[gaps.length - 1];
      if (last && last[1] === i - 1) last[1] = i;
      else gaps.push([i, i]);
    }
  }
  const starts: number[] = [];
  let cursor = 0;
  for (const [a, b] of gaps) {
    if (cursor < a) starts.push(cursor);
    cursor = Math.max(cursor, b + 1);
  }
  if (cursor < size) starts.push(cursor);
  return starts.sort((a, b) => a - b);
}

export function medianBandStride(starts: number[], size: number): number {
  if (starts.length < 2) return 0;
  const diffs = starts.slice(1).map((v, i) => v - starts[i]);
  diffs.push(size - starts[starts.length - 1]);
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)];
}

// Drop spurious content bands (e.g. a single stray pixel inside a gutter) so
// only real frame cells count towards the grid stride.
export function cleanTinyBands(starts: number[], size: number, minWidth: number): number[] {
  if (minWidth <= 1) return starts;
  return starts.filter((start, i, all) => {
    const end = i + 1 < all.length ? all[i + 1] : size;
    return end - start >= minWidth;
  });
}

function measureSpriteSheetGrid(img: HTMLImageElement): SpriteSheetGrid {
  const classic: SpriteSheetGrid = {
    cols: 4,
    rows: 4,
    strideX: Math.floor(img.width / 4),
    strideY: Math.floor(img.height / 4),
    frameW: Math.floor(img.width / 4),
    frameH: Math.floor(img.height / 4),
  };
  if (!img.width || !img.height) return classic;
  const cached = gridCache.get(img.src);
  if (cached) return cached;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, img.width, img.height).data;
      const colCounts = new Array<number>(img.width).fill(0);
      const rowCounts = new Array<number>(img.height).fill(0);
      for (let y = 0; y < img.height; y++) {
        for (let x = 0; x < img.width; x++) {
          if (d[(y * img.width + x) * 4 + 3] > 30) {
            colCounts[x]++;
            rowCounts[y]++;
          }
        }
      }
      const colStarts = cleanTinyBands(bandStarts(colCounts, img.width, 0), img.width, Math.floor(SPRITE_CANVAS / 4));
      const rowStarts = cleanTinyBands(bandStarts(rowCounts, img.height, 0), img.height, Math.floor(SPRITE_CANVAS / 4));
      if (colStarts.length === 4 && rowStarts.length === 4) {
        const strideX = medianBandStride(colStarts, img.width);
        const strideY = medianBandStride(rowStarts, img.height);
        if (strideX > 0 && strideY > 0) {
          const grid: SpriteSheetGrid = {
            cols: 4,
            rows: 4,
            strideX,
            strideY,
            frameW: Math.max(1, strideX),
            frameH: Math.max(1, strideY),
          };
          gridCache.set(img.src, grid);
          return grid;
        }
      }
    }
  } catch {
    // fall through to the classic width/4 split
  }
  gridCache.set(img.src, classic);
  return classic;
}

function applyMagentaKeyToCanvas(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = imgData.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i];
    const g = d[i + 1];
    const b = d[i + 2];
    // Near-pure magenta: high red & blue, very low green
    if (r > 200 && g < 80 && b > 200 && Math.abs(r - b) < MAGENTA_TOLERANCE) {
      d[i + 3] = 0;
    }
  }
  ctx.putImageData(imgData, 0, 0);
}

/**
 * Returns the bounding box of non-empty (non-magenta / non-transparent) pixels inside the
 * source region (ox, oy, ow, oh) of an image. Sprite-sheet cells are rarely perfectly centered,
 * so re-centering each frame's actual content removes lateral "wobble" while walking.
 */
function getNonEmptyBounds(
  img: HTMLImageElement | HTMLCanvasElement,
  ox: number,
  oy: number,
  ow: number,
  oh: number
): { x: number; y: number; w: number; h: number } | null {
  const w = img.width;
  const h = img.height;
  const canvas = document.createElement('canvas');
  canvas.width = ow;
  canvas.height = oh;
  const lctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!lctx) return null;
  lctx.drawImage(img, ox, oy, ow, oh, 0, 0, ow, oh);
  const data = lctx.getImageData(0, 0, ow, oh).data;

  let minX = ow, maxX = -1, minY = oh, maxY = -1;
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      const i = (y * ow + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      const isMagenta = r > 200 && g < 80 && b > 200 && Math.abs(r - b) < MAGENTA_TOLERANCE;
      if (a <= 10 || isMagenta) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * Draws a single sprite layer (body or overlay) into its own canvas, applying the
 * magenta chroma-key FIRST so the layer only carries its real pixels. This lets
 * overlays (e.g. a head sheet whose lower region is pure magenta) be composited on
 * top of the body without their magenta background erasing what is underneath.
 */
function drawLayerWithMagentaKey(
  img: HTMLImageElement | HTMLCanvasElement,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  alpha: number
): HTMLCanvasElement {
  const layer = document.createElement('canvas');
  layer.width = Math.max(1, Math.ceil(dw));
  layer.height = Math.max(1, Math.ceil(dh));
  const lctx = layer.getContext('2d')!;
  lctx.imageSmoothingEnabled = false;
  lctx.globalAlpha = alpha;
  lctx.drawImage(img, sx, sy, sw, sh, 0, 0, layer.width, layer.height);
  lctx.globalAlpha = 1;
  applyMagentaKeyToCanvas(layer);
  return layer;
}

export class Game3DRenderer {
  private container: HTMLElement;
  private scene: THREE.Scene;
  private renderer: THREE.WebGLRenderer;
  private animationFrameId: number | null = null;

  // Device tier (mobile-first): drives pixelRatio caps, shadow resolution and
  // post-processing resolution. 'low' = phones, 'mid' = tablets, 'high' = desktop.
  private readonly deviceHighQuality: boolean;
  private readonly devicePixelRatioCap: number;

  // Submodules
  public cameraManager: CameraManager;
  public instancingManager: SpriteInstancingManager;
  public postProcessingManager: PostProcessingManager;

  public get camera(): THREE.PerspectiveCamera {
    return this.cameraManager.getCamera();
  }

  public get sharedBillboardGeometry(): THREE.PlaneGeometry {
    return this.instancingManager.getSharedBillboardGeometry();
  }

  public get cameraMode(): 'DEADZONE' | 'HARD_FOLLOW' {
    return this.cameraManager.cameraMode;
  }
  public set cameraMode(val: 'DEADZONE' | 'HARD_FOLLOW') {
    this.cameraManager.cameraMode = val;
  }

  public get cameraPixelSnap(): boolean {
    return this.cameraManager.cameraPixelSnap;
  }
  public set cameraPixelSnap(val: boolean) {
    this.cameraManager.cameraPixelSnap = val;
  }

  public get cameraSmoothing(): boolean {
    return this.cameraManager.cameraSmoothing;
  }
  public set cameraSmoothing(val: boolean) {
    this.cameraManager.cameraSmoothing = val;
  }

  public get logicalCameraPos(): THREE.Vector3 {
    return this.cameraManager.getLogicalPosition();
  }

  public get logicalCameraTarget(): THREE.Vector3 {
    return this.cameraManager.getLogicalTarget();
  }

  // Active map reference
  private currentMap: GameMap | null = null;

  // Object pools & references
  private tileGroup: THREE.Group;
  private entityGroup: THREE.Group;
  private vfxGroup: THREE.Group;
  public vfxPool: VfxPool | null = null;
  private lightGroup: THREE.Group;
  /** Hit freeze: cuando > 0, pausa lógica de movimiento/IA pero sigue renderizando. */
  private hitFreezeUntil = 0;
  private telegraphGroup: THREE.Group;
  private telegraphPool: THREE.Mesh[] = [];
  private telegraphArriviste: THREE.Mesh[] = [];
  private telegraphPoolMax = 16;

  // Player 2.5D sprite: Object3D with body + head Sprites using texture.repeat + offset
  private playerGroup: THREE.Group | null = null;
  private playerLight: THREE.PointLight | null = null;
  private dirLight: THREE.DirectionalLight | null = null;
  private hemiLight: THREE.HemisphereLight | null = null;
  private ambientLight: THREE.AmbientLight | null = null;
  private playerFacingIndicator: THREE.Group | null = null;
  private alignmentLine: THREE.Line | null = null;
  private groundReticleGroup: THREE.Group | null = null;
  private reticleOuterRing: THREE.Mesh | null = null;
  private reticleInnerRing: THREE.Mesh | null = null;
  private reticleInnerPulse: THREE.Mesh | null = null;
  private reticleBrackets: THREE.Group | null = null;
  private reticleStatusSprite: THREE.Sprite | null = null;
  private currentReticleColor: number = 0x22c55e;
  private currentAlignmentStatus: 'in_range' | 'aligned_far' | 'misaligned' = 'in_range';

  private npcSprites: Map<string, THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>> = new Map();
  private chestMeshes: Map<string, THREE.Group> = new Map();
  private gatherMeshes: Map<string, THREE.Group> = new Map();

  // Atmospheric particles (dust motes / embers)
  private atmosphericParticles: THREE.Points | null = null;
  private atmosphericMaterial: THREE.PointsMaterial | null = null;
  private atmosphericPositions: Float32Array | null = null;
  private atmosphericVelocities: Float32Array | null = null;
  private atmosphericParticlesEnabled: boolean = true;
  private playerBaseLightIntensity: number = 0.8;

  // Raycasting for target selection
  private raycaster: THREE.Raycaster = new THREE.Raycaster();
  private mouseVector: THREE.Vector2 = new THREE.Vector2();
  private onTargetSelectedCallback: ((target: SelectedTarget) => void) | null = null;
  private currentActiveMobs: ActiveMob[] = [];

  // Textures cache & specialized 2.5D Sprite PBR Generator
  // Bounded LRU cache: sprite/reticle textures are keyed by a fine-grained combo
  // (hp %, orientation, anim frame) that can grow combinatorially during combat (T3).
  private readonly SPRITE_TEXTURE_CACHE_MAX = 512;
  private spriteTextureCache: Map<string, THREE.Texture> = new Map();
  /** Cache for 4-frame atlas textures keyed by "spriteUrl_facing". */
  private atlasTextureCache: Map<string, THREE.Texture> = new Map();
  /** Cache for atlas PBR textures (normal, roughness, metalness) keyed by "spriteUrl_facing". */
  private atlasPBRCache: Map<string, { normalTexture: THREE.Texture; roughnessTexture: THREE.Texture; metalnessTexture: THREE.Texture }> = new Map();
  public pbrGenerator: SpritePBRGenerator = new SpritePBRGenerator();
  private imageCache: Map<string, HTMLImageElement> = new Map();
  /** Cache del rectangulo de contenido recortado por imagen de arma. */
  private weaponCropCache: WeakMap<HTMLImageElement, { x: number; y: number; w: number; h: number } | null> = new WeakMap();
  private preloadedPlayerAssets = false;

  // 2.5D Sprite Normal & Specular Lighting Getters & Setters
  public get spriteNormalEnabled(): boolean { return this.pbrGenerator.spriteNormalEnabled; }
  public set spriteNormalEnabled(val: boolean) { this.pbrGenerator.spriteNormalEnabled = val; }

  public get spriteNormalStrength(): number { return this.pbrGenerator.spriteNormalStrength; }
  public set spriteNormalStrength(val: number) { this.pbrGenerator.spriteNormalStrength = val; }

  public get spriteSpecularIntensity(): number { return this.pbrGenerator.spriteSpecularIntensity; }
  public set spriteSpecularIntensity(val: number) { this.pbrGenerator.spriteSpecularIntensity = val; }

  public get spriteSpecularShininess(): number { return this.pbrGenerator.spriteSpecularShininess; }
  public set spriteSpecularShininess(val: number) { this.pbrGenerator.spriteSpecularShininess = val; }

  public get spriteSpecularRimPower(): number { return this.pbrGenerator.spriteSpecularRimPower; }
  public set spriteSpecularRimPower(val: number) { this.pbrGenerator.spriteSpecularRimPower = val; }

  public setSpriteNormalEnabled(enabled: boolean): void {
    this.pbrGenerator.spriteNormalEnabled = enabled;
    this.playerNeedsTextureRefresh = true;
    this.mobsNeedTextureRefresh = true;
     this.instancingManager.setNormalMapEnabled(enabled);
     this.npcSprites.forEach((mesh) => {
       mesh.material.normalMap = enabled ? ((mesh.material.userData.normalMap as THREE.Texture) || null) : null;
       mesh.material.needsUpdate = true;
     });
   }

   public setSpriteNormalStrength(strength: number): void {
     this.pbrGenerator.spriteNormalStrength = Math.max(0, Math.min(4.0, strength));
     this.pbrGenerator.clearCaches();
     this.playerNeedsTextureRefresh = true;
     this.mobsNeedTextureRefresh = true;
    this.instancingManager.setNormalScale(this.pbrGenerator.spriteNormalStrength);
    this.npcSprites.forEach((mesh) => {
      mesh.material.normalScale.set(this.pbrGenerator.spriteNormalStrength, this.pbrGenerator.spriteNormalStrength);
    });
  }

  public setSpriteSpecularIntensity(intensity: number): void {
    this.pbrGenerator.spriteSpecularIntensity = Math.max(0, Math.min(5.0, intensity));
    this.updateSpriteShaderUniforms();
  }

  public setSpriteSpecularShininess(shininess: number): void {
    this.pbrGenerator.spriteSpecularShininess = Math.max(1.0, Math.min(128.0, shininess));
    this.updateSpriteShaderUniforms();
  }

  public setSpriteSpecularRimPower(rim: number): void {
    this.pbrGenerator.spriteSpecularRimPower = Math.max(0, Math.min(3.0, rim));
    this.updateSpriteShaderUniforms();
  }

  public isSpriteNormalEnabled(): boolean {
    return this.spriteNormalEnabled;
  }

  public getSpriteNormalStrength(): number {
    return this.spriteNormalStrength;
  }

  public getSpriteSpecularIntensity(): number {
    return this.spriteSpecularIntensity;
  }

  public getSpriteSpecularShininess(): number {
    return this.spriteSpecularShininess;
  }

  public getSpriteSpecularRimPower(): number {
    return this.spriteSpecularRimPower;
  }

  private updateSpriteShaderUniforms(): void {
    this.instancingManager.updateSpecularUniforms(
      this.spriteSpecularIntensity,
      this.spriteSpecularShininess,
      this.spriteSpecularRimPower
    );
    this.npcSprites.forEach((m) => {
      const mat = m.material as any;
      if (mat.userData && mat.userData.shader && mat.userData.shader.uniforms) {
        if (mat.userData.shader.uniforms.uSpecularIntensity) {
          mat.userData.shader.uniforms.uSpecularIntensity.value = this.spriteSpecularIntensity;
        }
        if (mat.userData.shader.uniforms.uSpecularShininess) {
          mat.userData.shader.uniforms.uSpecularShininess.value = this.spriteSpecularShininess;
        }
        if (mat.userData.shader.uniforms.uSpecularRimPower) {
          mat.userData.shader.uniforms.uSpecularRimPower.value = this.spriteSpecularRimPower;
        }
      }
    });
  }

  /** Precarga todos los assets de equipo (bodies/armas/cabezas) para que
   *  equipar algo nuevo nunca muestre el personaje incompleto. */
  public preloadPlayerAssets(): void {
    if (this.preloadedPlayerAssets) return;
    this.preloadedPlayerAssets = true;
    const urls = new Set<string>();
    Object.values(ARMOR_BODY_SPRITES).forEach((u) => urls.add(u));
    Object.values(NEW_BODY_SPRITES).forEach((u) => urls.add(u));
    Object.values(HEAD_SPRITES).forEach((u) => urls.add(u));
    Object.values(WEAPON_SPRITES).forEach((u) => urls.add(u));
    urls.forEach((u) => this.getOrLoadImage(u));
  }

  private getOrLoadImage(url: string): HTMLImageElement | null {
    // Check AssetLoader cache first
    const preloaded = AssetLoader.getInstance().getImage(url);
    if (preloaded) {
      this.imageCache.set(url, preloaded);
      return preloaded;
    }

    let img = this.imageCache.get(url);
    if (!img) {
      img = new Image();
      img.crossOrigin = 'anonymous';
      img.src = url;
      img.onload = () => {
        // Only invalidate atlas cache for this specific sprite, not all textures
        for (const [key, tex] of this.atlasTextureCache) {
          if (key.startsWith(url)) {
            tex.dispose();
            this.atlasTextureCache.delete(key);
          }
        }
        this.playerNeedsTextureRefresh = true;
        this.mobsNeedTextureRefresh = true;
      };
      img.onerror = () => {
        console.warn('Failed to load sprite image from:', url);
      };
      this.imageCache.set(url, img);
    }
    return img.complete && img.naturalWidth > 0 ? img : null;
  }

  /**
   * Texture filtering per render mode.
   * Pixel-perfect: NO mipmaps + nearest — hard 0/1 alpha edges, so alphaTest
   * 0.5 can never erode thin pixels (feet, hair tips). Smooth mode: mipmapped
   * linear for graceful minification at distance.
   */
  private applySpriteTextureFiltering(tex: THREE.Texture): void {
    tex.generateMipmaps = !this.pixelPerfectEnabled;
    tex.magFilter = this.pixelPerfectEnabled ? THREE.NearestFilter : THREE.LinearFilter;
    tex.minFilter = this.pixelPerfectEnabled ? THREE.NearestFilter : THREE.LinearMipmapLinearFilter;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
  }

  // Screen shake & Miss VFX state
  private shakeIntensity: number = 0;
  private shakeEndTime: number = 0;
  private shakeDuration: number = 250;
  /** Timestamp throttle for instancing-capacity warnings (dev diagnostics). */
  private lastBatchOverflowWarn: number = 0;
  private currentPlayerPos: { x: number; y: number } | null = null;
  private smoothPlayerPos: { x: number; y: number } | null = null;
  private smoothMobPos: Map<string, { x: number; y: number }> = new Map();
  private smoothCameraTarget: THREE.Vector3 = new THREE.Vector3(12, 0.8, 12);

  // Player render state & distance-based footstep animation
  private playerRenderParams: {
    classType: string;
    icon: string;
    glowColor: string;
    name: string;
    isStealthed: boolean;
    facing: 'up' | 'down' | 'left' | 'right';
    spriteUrl: string;
    headUrl: string;
    weaponUrl?: string;
  } | null = null;
  private playerNeedsTextureRefresh: boolean = false;

  /** Public view of the player's current sheet/facing (for live previews, debug). */
  public getPlayerRenderParams():
    | { spriteUrl: string; headUrl: string; facing: 'up' | 'down' | 'left' | 'right'; weaponUrl?: string }
    | null {
    return this.playerRenderParams
      ? {
          spriteUrl: this.playerRenderParams.spriteUrl,
          headUrl: this.playerRenderParams.headUrl,
          facing: this.playerRenderParams.facing,
          weaponUrl: this.playerRenderParams.weaponUrl,
        }
      : null;
  }
  private playerCompositeKey: string = '';
  private playerWalkDistance: number = 0;
  private playerLastAnimFrame: number = -1;
  private playerAction: { type: PlayerAction; endsAt: number } | null = null;
  private playerActionKey: string = 'walk';
  private playerAttackToggle: boolean = false;

  // Mobs render state & distance-based footstep animation
  private mobRenderParams: Map<string, {
    sprite: string;
    glowColor: string;
    name: string;
    spriteUrl: string;
    facing: 'up' | 'down' | 'left' | 'right';
    isBoss: boolean;
    batchBaseKey: string;
  }> = new Map();
  private mobsNeedTextureRefresh: boolean = false;
  private mobWalkDistances: Map<string, number> = new Map();
  private mobLastAnimFrames: Map<string, number> = new Map();
  private mobHpBarSprites: Map<string, THREE.Sprite> = new Map();
  private mobHpBarTextures: Map<string, { texture: THREE.CanvasTexture; lastHpBucket: number }> = new Map();

  // --- Performance profiling counters (lightweight, only incremented) ---
  private perfStats = {
    spriteTextureMisses: 0,
    pbrTextureMisses: 0,
    hpBarUpdates: 0,
    fpsAccum: 0,
    fpsFrames: 0,
    fps: 0,
    lastFpsSample: 0,
  };

  // State & Pixel Perfect Debug Engine
  private currentMapId: string = '';
  private targetCameraPos: THREE.Vector3 = new THREE.Vector3();
  private isDestroyed: boolean = false;
  private onMapRenderedCallback: (() => void) | null = null;
  private hasRenderedCurrentMap: boolean = false;

  // Precision movement configuration and state
  public moveSpeed: number = 4.5;
  public joystickDeadzone: number = 0.12;
  /** Deadzone fraction of the visible play area — delegated to CameraManager. */
  public get cameraDeadzonePercent(): number {
    return this.cameraManager.cameraDeadzonePercent;
  }
  public set cameraDeadzonePercent(v: number) {
    this.cameraManager.cameraDeadzonePercent = v;
  }

  private logicalPlayerPos: THREE.Vector2 = new THREE.Vector2(12, 12);
  public activeInput: { x: number; y: number } = { x: 0, y: 0 };
  private joystickInput: THREE.Vector2 = new THREE.Vector2(0, 0);
  private activeKeys: Set<string> = new Set();
  private lastFrameTime: number = 0;
  private lastSyncedX: number = -1;
  private lastSyncedY: number = -1;
  private lastSyncedFacing: string = '';

  private onPlayerMoveContinuousCallback: ((x: number, y: number, facing: 'up' | 'down' | 'left' | 'right') => void) | null = null;
  private boundKeyDown: ((e: KeyboardEvent) => void) | null = null;
  private boundKeyUp: ((e: KeyboardEvent) => void) | null = null;

  public setOnPlayerMoveContinuous(cb: (x: number, y: number, facing: 'up' | 'down' | 'left' | 'right') => void) {
    this.onPlayerMoveContinuousCallback = cb;
  }

  public setJoystickInput(x: number, y: number) {
    if (Math.abs(x) > Math.abs(y)) {
      this.joystickInput.set(Math.sign(x), 0);
    } else if (Math.abs(y) >= Math.abs(x) && (x !== 0 || y !== 0)) {
      this.joystickInput.set(0, Math.sign(y));
    } else {
      this.joystickInput.set(0, 0);
    }
  }

  private initInputListeners() {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (['input', 'textarea'].includes((e.target as HTMLElement)?.tagName?.toLowerCase())) return;
      if (['ArrowUp', 'KeyW', 'ArrowDown', 'KeyS', 'ArrowLeft', 'KeyA', 'ArrowRight', 'KeyD'].includes(e.code)) {
        this.activeKeys.add(e.code);
        this.updateActiveInput();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (['ArrowUp', 'KeyW', 'ArrowDown', 'KeyS', 'ArrowLeft', 'KeyA', 'ArrowRight', 'KeyD'].includes(e.code)) {
        this.activeKeys.delete(e.code);
        this.updateActiveInput();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);

    this.boundKeyDown = handleKeyDown;
    this.boundKeyUp = handleKeyUp;
  }

  private updateActiveInput() {
    let dx = 0;
    let dy = 0;
    if (this.activeKeys.has('KeyW') || this.activeKeys.has('ArrowUp')) dy -= 1;
    if (this.activeKeys.has('KeyS') || this.activeKeys.has('ArrowDown')) dy += 1;
    if (this.activeKeys.has('KeyA') || this.activeKeys.has('ArrowLeft')) dx -= 1;
    if (this.activeKeys.has('KeyD') || this.activeKeys.has('ArrowRight')) dx += 1;

    // Enforce 4 directions (no diagonals)
    if (dx !== 0 && dy !== 0) {
      dy = 0;
    }

    this.activeInput.x = dx;
    this.activeInput.y = dy;
  }

  public setOnMapRenderedCallback(callback: (() => void) | null) {
    this.onMapRenderedCallback = callback;
    if (callback && this.hasRenderedCurrentMap) {
      callback();
    }
  }

  // Debug Toggle for Pixel-Perfect Rendering Mode & Bounds Visualizer
  public pixelPerfectEnabled: boolean = true;
  public showDebugBounds: boolean = false;
  private debugGroup: THREE.Group = new THREE.Group();
  private debugWireframes: THREE.Object3D[] = [];

  public setPixelPerfect(enabled: boolean): void {
    this.pixelPerfectEnabled = enabled;
    this.spriteTextureCache.clear();
    this.playerNeedsTextureRefresh = true;
    this.mobsNeedTextureRefresh = true;
  }

  public invalidateAllCharacterSprites(): void {
    this.spriteTextureCache.forEach((tex) => tex.dispose());
    this.spriteTextureCache.clear();
    this.pbrGenerator.clearCaches();
    this.playerNeedsTextureRefresh = true;
    this.playerCompositeKey = '';
    this.mobsNeedTextureRefresh = true;
    // Destroy playerGroup so it's recreated with fresh calibration values
    if (this.playerGroup) {
      this.entityGroup.remove(this.playerGroup);
      this.playerGroup.traverse((child) => {
        if ((child as THREE.Mesh).geometry) (child as THREE.Mesh).geometry.dispose();
        if ((child as THREE.Sprite).material) {
          const mat = (child as THREE.Sprite).material as THREE.SpriteMaterial;
          if (mat.map) mat.map.dispose();
          mat.dispose();
        }
      });
      this.playerGroup = null;
    }
  }

  public togglePixelPerfect(): boolean {
    const nextState = !this.pixelPerfectEnabled;
    this.setPixelPerfect(nextState);
    return nextState;
  }

  public isPixelPerfect(): boolean {
    return this.pixelPerfectEnabled;
  }

  public setDebugBounds(enabled: boolean): void {
    this.showDebugBounds = enabled;
    this.spriteTextureCache.clear();
    this.playerNeedsTextureRefresh = true;
    this.mobsNeedTextureRefresh = true;
    if (!enabled) {
      this.clearDebugWireframes();
    }
  }

  public toggleDebugBounds(): boolean {
    const nextState = !this.showDebugBounds;
    this.setDebugBounds(nextState);
    return nextState;
  }

  public isDebugBoundsEnabled(): boolean {
    return this.showDebugBounds;
  }

  private clearDebugWireframes(): void {
    this.debugWireframes.forEach((obj) => {
      this.debugGroup.remove(obj);
      if ((obj as any).geometry) (obj as any).geometry.dispose();
      if ((obj as any).material) (obj as any).material.dispose();
    });
    this.debugWireframes = [];
  }

  /** Screen-relative deadzone radius — single implementation lives in CameraManager. */
  public getCameraDeadzoneUnits(): number {
    if (!this.container || this.isDestroyed) return 2.2;
    const height = this.container.clientHeight || 1;
    const width = this.container.clientWidth || 1;
    return this.cameraManager.getCameraDeadzoneUnits(width / height);
  }

  /** Screen pixels (device) per world unit at reference distance — derived from framing constants. */
  private getDynamicPixelsPerUnit(): number {
    if (!this.container || this.isDestroyed) return 48;
    const height = this.container.clientHeight || 1;
    const aspect = this.container.clientWidth / height;
    const d = getCameraReferenceDistance(aspect);
    const visibleHeight = 2 * d * Math.tan((this.camera.fov * Math.PI) / 360);
    const pixelRatio = this.renderer ? this.renderer.getPixelRatio() : window.devicePixelRatio;
    return (height * pixelRatio) / visibleHeight;
  }

  private snapVal(val: number): number {
    if (!this.pixelPerfectEnabled) return val;
    const pixelsPerUnit = this.getDynamicPixelsPerUnit();
    return Math.round(val * pixelsPerUnit) / pixelsPerUnit;
  }

  private envGen: EnvironmentGenerator;

  constructor(container: HTMLElement) {
    this.container = container;

    // Detect device tier to scale rendering quality (mobile-first, L2).
    // 'low'  = phones (cap DPR at 1.5), 'mid' = tablets (2.0), 'high' = desktop (2.0).
    this.deviceHighQuality = !(
      (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) ||
      (typeof navigator !== 'undefined' && navigator.hardwareConcurrency != null && navigator.hardwareConcurrency <= 4)
    );
    this.devicePixelRatioCap = this.deviceHighQuality ? 2.0 : 1.5;

    // Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0f1d);
    
    this.envGen = new EnvironmentGenerator();

    const aspect = container.clientWidth / (container.clientHeight || 1);

    // Initialize submodules
    this.cameraManager = new CameraManager(aspect);

    // Groups
    this.tileGroup = new THREE.Group();
    this.entityGroup = new THREE.Group();
    this.vfxGroup = new THREE.Group();
    this.lightGroup = new THREE.Group();
    this.telegraphGroup = new THREE.Group();

    this.instancingManager = new SpriteInstancingManager(this.entityGroup);
    const initRatio = Math.min(window.devicePixelRatio, this.devicePixelRatioCap);
    this.postProcessingManager = new PostProcessingManager(
      container.clientWidth,
      container.clientHeight,
      initRatio
    );

    // Renderer — Pixel-Perfect setup with crisp image rendering on canvas
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: 'high-performance' });
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    // DPR cap by device tier — post-processing runs at this resolution too.
    this.renderer.setPixelRatio(initRatio);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // AAA Shading: Filmic Tonemapping prevents "burned" whites and provides natural color roll-off
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;

    // HD-2D Industry Standard: Canvas uses smooth native hardware scaling, while individual sprite textures use point filtering
    this.renderer.domElement.style.imageRendering = 'auto';
    container.appendChild(this.renderer.domElement);

    this.scene.add(this.tileGroup);
    this.scene.add(this.entityGroup);
    this.scene.add(this.vfxGroup);
    this.scene.add(this.lightGroup);
    this.scene.add(this.telegraphGroup);
    this.scene.add(this.debugGroup);

    // Pool de partículas VFX (reutiliza meshes, clave para 60fps en móvil)
    this.vfxPool = new VfxPool(this.scene);
    this.vfxPool.setGroup(this.vfxGroup);

    // Alignment Line (§5.1 & §5.2)
    const lineGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.05, 0),
      new THREE.Vector3(0, 0.05, 0),
    ]);
    const lineMat = new THREE.LineDashedMaterial({
      color: 0x22c55e,
      dashSize: 0.25,
      gapSize: 0.1,
      linewidth: 3,
      transparent: true,
      opacity: 0.9,
    });
    this.alignmentLine = new THREE.Line(lineGeo, lineMat);
    this.alignmentLine.computeLineDistances();
    this.alignmentLine.visible = false;
    this.vfxGroup.add(this.alignmentLine);

    // Ground Target Reticle System
    this.initGroundReticle();

    // Player Facing Direction Ground Indicator
    this.initPlayerFacingIndicator();

    // Raycast click/tap to target
    this.initRaycastingEvents();

    this.initGlobalLights();
    this.initAtmosphericParticles();
    this.initInputListeners();
    activeRenderers.add(this);
    this.startLoop();
  }

  /**
   * Universal texture scaling function to ensure consistent mapping across all assets.
   * Maps a mesh's geometry to the global TextureAtlas while eliminating stretching.
   */
  public scaleAtlasTextureOnMesh(mesh: THREE.Mesh, type: AtlasTextureType, unitsPerTile: number = 1.0) {
    if (!mesh.geometry) return;
    const atlas = TextureAtlas.getInstance();
    atlas.applyConsistentUVs(mesh.geometry, type, unitsPerTile);
    mesh.material = atlas.getMaterial(type);
  }

  private initGroundReticle() {
    this.groundReticleGroup = new THREE.Group();
    this.groundReticleGroup.visible = false;

    // Minimalist reticle: thin concentric rings + cardinal cross + center dot
    const ringMat = (opacity: number) => new THREE.MeshBasicMaterial({
      color: 0x22c55e,
      side: THREE.DoubleSide,
      transparent: true,
      opacity,
      depthWrite: false,
    });

    // 1. Outer Ring — razor-thin annulus
    const outerGeo = new THREE.RingGeometry(0.58, 0.60, 48);
    this.reticleOuterRing = new THREE.Mesh(outerGeo, ringMat(0.55));
    this.reticleOuterRing.rotation.x = -Math.PI / 2;
    this.reticleOuterRing.position.y = 0.03;
    this.groundReticleGroup.add(this.reticleOuterRing);

    // 2. Inner Ring — razor-thin annulus
    const innerGeo = new THREE.RingGeometry(0.38, 0.40, 48);
    this.reticleInnerRing = new THREE.Mesh(innerGeo, ringMat(0.40));
    this.reticleInnerRing.rotation.x = -Math.PI / 2;
    this.reticleInnerRing.position.y = 0.035;
    this.groundReticleGroup.add(this.reticleInnerRing);

    // 3. Pulse ring — expands on combat events (starts hidden scale)
    const pulseGeo = new THREE.RingGeometry(0.44, 0.46, 48);
    this.reticleInnerPulse = new THREE.Mesh(pulseGeo, ringMat(0.0));
    this.reticleInnerPulse.rotation.x = -Math.PI / 2;
    this.reticleInnerPulse.position.y = 0.025;
    this.groundReticleGroup.add(this.reticleInnerPulse);

    // 4. Cardinal Cross — 4 thin lines extending from center
    this.reticleBrackets = new THREE.Group();
    const crossMat = ringMat(0.65);
    const lineGeo = new THREE.PlaneGeometry(0.025, 0.32);
    const lineOffset = 0.52;

    for (let i = 0; i < 4; i++) {
      const line = new THREE.Mesh(lineGeo, crossMat);
      line.rotation.x = -Math.PI / 2;
      line.rotation.z = (i * Math.PI) / 2;
      line.position.set(
        Math.sin((i * Math.PI) / 2) * lineOffset,
        0.04,
        -Math.cos((i * Math.PI) / 2) * lineOffset,
      );
      this.reticleBrackets.add(line);
    }
    this.groundReticleGroup.add(this.reticleBrackets);

    // 5. Center Dot — tiny precise center (part of brackets group for color sync)
    const dotGeo = new THREE.CircleGeometry(0.035, 16);
    const dotMat = ringMat(0.75);
    const centerDot = new THREE.Mesh(dotGeo, dotMat);
    centerDot.rotation.x = -Math.PI / 2;
    centerDot.position.y = 0.045;
    this.reticleBrackets.add(centerDot);

    // 6. Status Badge Sprite on Floor
    const statusMat = new THREE.SpriteMaterial({ transparent: true, opacity: 0.95 });
    this.reticleStatusSprite = new THREE.Sprite(statusMat);
    this.reticleStatusSprite.scale.set(1.6, 0.4, 1);
    this.reticleStatusSprite.position.set(0, 0.15, 0.75);
    this.groundReticleGroup.add(this.reticleStatusSprite);

    this.vfxGroup.add(this.groundReticleGroup);
  }

  private initPlayerFacingIndicator() {
    this.playerFacingIndicator = new THREE.Group();

    // Directional ground chevron
    const chevronGeo = new THREE.ConeGeometry(0.2, 0.4, 3);
    const chevronMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.8,
    });
    const chevronMesh = new THREE.Mesh(chevronGeo, chevronMat);
    chevronMesh.rotation.x = Math.PI / 2;
    chevronMesh.position.set(0, 0.02, -0.6);
    this.playerFacingIndicator.add(chevronMesh);

    // Subtle foot circle
    const footRingGeo = new THREE.RingGeometry(0.3, 0.36, 16);
    const footRingMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.4,
    });
    const footRing = new THREE.Mesh(footRingGeo, footRingMat);
    footRing.rotation.x = -Math.PI / 2;
    footRing.position.y = 0.015;
    this.playerFacingIndicator.add(footRing);

    this.vfxGroup.add(this.playerFacingIndicator);
  }

  private initRaycastingEvents() {
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      if (!this.container || this.isDestroyed) return;
      const rect = this.container.getBoundingClientRect();
      const clientX = 'touches' in event ? event.touches[0]?.clientX ?? 0 : event.clientX;
      const clientY = 'touches' in event ? event.touches[0]?.clientY ?? 0 : event.clientY;

      this.mouseVector.x = ((clientX - rect.left) / rect.width) * 2 - 1;
      this.mouseVector.y = -((clientY - rect.top) / rect.height) * 2 + 1;

      this.raycaster.setFromCamera(this.mouseVector, this.cameraManager.getCamera());

      // Check intersection with instanced mob billboards and NPC meshes
      const meshesToTest: THREE.Object3D[] = [
        ...this.instancingManager.getMeshesForRaycast()
      ];
      const meshToNpcMap = new Map<THREE.Object3D, NPC>();

      if (this.currentMap) {
        this.currentMap.npcs.forEach((npc) => {
          const mesh = this.npcSprites.get(npc.id);
          if (mesh) {
            meshesToTest.push(mesh);
            meshToNpcMap.set(mesh, npc);
          }
        });
      }

      const intersects = this.raycaster.intersectObjects(meshesToTest, false);
      if (intersects.length > 0) {
        const hitMesh = intersects[0].object;
        const instanceId = intersects[0].instanceId;

        const selectedMob = this.instancingManager.getMobFromIntersection(hitMesh, instanceId);
        const selectedNpc = meshToNpcMap.get(hitMesh);

        if (selectedMob && this.onTargetSelectedCallback) {
          this.onTargetSelectedCallback({ type: 'mob', mob: selectedMob });
        } else if (selectedNpc && this.onTargetSelectedCallback) {
          this.onTargetSelectedCallback({ type: 'npc', npc: selectedNpc });
        }
      } else {
        if (this.onTargetSelectedCallback) {
          this.onTargetSelectedCallback(null);
        }
      }
    };

    this.container.addEventListener('click', handlePointerDown);
    this.container.addEventListener('touchend', handlePointerDown, { passive: true });
  }

  public setOnTargetSelectedCallback(cb: (target: SelectedTarget) => void) {
    this.onTargetSelectedCallback = cb;
  }

  private initGlobalLights() {
    this.lightGroup.clear();

    // Warm daylight sky + cool ambient ground bounce
    this.hemiLight = new THREE.HemisphereLight(0xfffbeb, 0x475569, 0.85);
    this.lightGroup.add(this.hemiLight);

    // Global fill light to prevent black crush in shadowed crevices on mobile displays
    this.ambientLight = new THREE.AmbientLight(0xffffff, 0.45);
    this.lightGroup.add(this.ambientLight);

    this.dirLight = new THREE.DirectionalLight(0xfff7ed, 1.25); // Warm golden sunlight
    this.dirLight.position.set(15, 30, 20);
    this.dirLight.castShadow = true;
    // Scale shadow resolution by device quality (1024 low-power / 2048 desktop) (L2)
    const shadowRes = this.deviceHighQuality ? 2048 : 1024;
    this.dirLight.shadow.mapSize.width = shadowRes;
    this.dirLight.shadow.mapSize.height = shadowRes;
    this.dirLight.shadow.camera.near = 0.5;
    this.dirLight.shadow.camera.far = 100;
    const d = 30;
    this.dirLight.shadow.camera.left = -d;
    this.dirLight.shadow.camera.right = d;
    this.dirLight.shadow.camera.top = d;
    this.dirLight.shadow.camera.bottom = -d;
    this.dirLight.shadow.bias = -0.0005;
    this.lightGroup.add(this.dirLight);

    // Torch / player aura light
    this.playerLight = new THREE.PointLight(0xfef08a, 0.8, 8, 1.5);
    this.playerLight.position.set(0, 1.5, 0);
    this.lightGroup.add(this.playerLight);
  }

  private initAtmosphericParticles(): void {
    const particleCount = 160;
    const positions = new Float32Array(particleCount * 3);
    const velocities = new Float32Array(particleCount * 3);

    for (let i = 0; i < particleCount; i++) {
      positions[i * 3 + 0] = (Math.random() - 0.5) * 28;
      positions[i * 3 + 1] = 0.3 + Math.random() * 5.0;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 28;

      velocities[i * 3 + 0] = (Math.random() - 0.5) * 0.4;
      velocities[i * 3 + 1] = 0.15 + Math.random() * 0.3;
      velocities[i * 3 + 2] = (Math.random() - 0.5) * 0.4;
    }

    this.atmosphericPositions = positions;
    this.atmosphericVelocities = velocities;

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    // Generate soft radial glow particle texture for luminous dust motes & embers
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(16, 16, 0, 16, 16, 16);
    grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
    grad.addColorStop(0.35, 'rgba(255, 255, 255, 0.75)');
    grad.addColorStop(0.7, 'rgba(255, 255, 255, 0.2)');
    grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 32, 32);

    const texture = new THREE.CanvasTexture(canvas);

    this.atmosphericMaterial = new THREE.PointsMaterial({
      size: 0.32,
      map: texture,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      opacity: 0.55,
      color: 0xfef08a,
    });

    this.atmosphericParticles = new THREE.Points(geometry, this.atmosphericMaterial);
    this.atmosphericParticles.frustumCulled = false;
    this.vfxGroup.add(this.atmosphericParticles);
  }

  private updateAtmosphericParticles(playerPx: number, playerPy: number): void {
    if (!this.atmosphericParticles || !this.atmosphericPositions || !this.atmosphericVelocities || !this.atmosphericParticlesEnabled) {
      return;
    }

    const pos = this.atmosphericPositions;
    const vel = this.atmosphericVelocities;
    const count = pos.length / 3;
    const time = Date.now() * 0.0012;

    for (let i = 0; i < count; i++) {
      const idx = i * 3;
      pos[idx + 0] += Math.sin(time + i) * 0.005 + vel[idx + 0] * 0.008;
      pos[idx + 1] += Math.cos(time * 0.8 + i) * 0.004 + vel[idx + 1] * 0.006;
      pos[idx + 2] += Math.sin(time * 0.6 + i * 1.5) * 0.005 + vel[idx + 2] * 0.008;

      if (pos[idx + 0] < playerPx - 14) pos[idx + 0] = playerPx + 14;
      if (pos[idx + 0] > playerPx + 14) pos[idx + 0] = playerPx - 14;
      if (pos[idx + 2] < playerPy - 14) pos[idx + 2] = playerPy + 14;
      if (pos[idx + 2] > playerPy + 14) pos[idx + 2] = playerPy - 14;
      if (pos[idx + 1] < 0.2) pos[idx + 1] = 5.2;
      if (pos[idx + 1] > 5.5) pos[idx + 1] = 0.3;
    }

    (this.atmosphericParticles.geometry.attributes.position as THREE.BufferAttribute).needsUpdate = true;
  }

  public updateLightingByTime(timeProgress: number, isNight: boolean) {
    if (!this.hemiLight || !this.ambientLight || !this.dirLight) return;

    const fog = this.scene.fog as THREE.FogExp2;

    // Helper: Synchronize fog color with scene background color to avoid empty black voids/clipping
    const setAtmosphericColor = (hexColor: number) => {
      if (fog) fog.color.setHex(hexColor);
      if (this.scene.background instanceof THREE.Color) {
        this.scene.background.setHex(hexColor);
      } else {
        this.scene.background = new THREE.Color(hexColor);
      }
    };

    // 1. Dungeon / Cave atmosphere override
    if (this.currentMap?.isDungeon) {
      this.hemiLight.color.setHex(0x0f172a);
      this.hemiLight.groundColor.setHex(0x020617);
      this.hemiLight.intensity = 0.25;

      this.ambientLight.color.setHex(0x1e293b);
      this.ambientLight.intensity = 0.15;

      this.dirLight.color.setHex(0x38bdf8);
      this.dirLight.intensity = 0.1;

      setAtmosphericColor(0x020617);

      if (this.playerLight) {
        // Flickering warm torch aura inside dungeons
        this.playerBaseLightIntensity = 1.45;
        this.playerLight.color.setHex(0xfbbf24);
        this.playerLight.intensity = this.playerBaseLightIntensity;
        this.playerLight.distance = 7.5; // Optimized to prevent flashlight effect
      }
      if (this.atmosphericMaterial) {
        this.atmosphericMaterial.color.setHex(0xfb923c);
        this.atmosphericMaterial.opacity = 0.50;
      }
      return;
    }

    // 2. Overworld Day/Night Cycle
    if (isNight) {
      // NIGHT: Layered moonlight atmosphere (no black crush)
      this.hemiLight.color.setHex(0x1e293b);
      this.hemiLight.groundColor.setHex(0x0f172a);
      this.hemiLight.intensity = 0.45;

      this.ambientLight.color.setHex(0x334155);
      this.ambientLight.intensity = 0.28;

      this.dirLight.color.setHex(0xbae6fd);
      this.dirLight.intensity = 0.55;

      setAtmosphericColor(0x0b1329);

      if (this.playerLight) {
        this.playerBaseLightIntensity = 0.55;
        this.playerLight.color.setHex(0xfef08a);
        this.playerLight.intensity = this.playerBaseLightIntensity;
        this.playerLight.distance = 5.0;
      }
      if (this.atmosphericMaterial) {
        this.atmosphericMaterial.color.setHex(0x38bdf8);
        this.atmosphericMaterial.opacity = 0.60;
      }
    } else if (timeProgress >= 0.22 && timeProgress < 0.28) {
      // Sunrise: warm golden morning
      this.hemiLight.color.setHex(0xfde047);
      this.hemiLight.groundColor.setHex(0x334155);
      this.hemiLight.intensity = 0.65;

      this.ambientLight.color.setHex(0xfef08a);
      this.ambientLight.intensity = 0.35;

      this.dirLight.color.setHex(0xfb923c);
      this.dirLight.intensity = 0.95;

      setAtmosphericColor(0x94a3b8);

      if (this.playerLight) {
        this.playerBaseLightIntensity = 0.7;
        this.playerLight.color.setHex(0xfef08a);
        this.playerLight.intensity = this.playerBaseLightIntensity;
        this.playerLight.distance = 6.0;
      }
      if (this.atmosphericMaterial) {
        this.atmosphericMaterial.color.setHex(0xfef08a);
        this.atmosphericMaterial.opacity = 0.40;
      }
    } else if (timeProgress >= 0.72 && timeProgress < 0.78) {
      // Sunset: deep warm orange
      this.hemiLight.color.setHex(0xf97316);
      this.hemiLight.groundColor.setHex(0x1e293b);
      this.hemiLight.intensity = 0.6;

      this.ambientLight.color.setHex(0xfdb241);
      this.ambientLight.intensity = 0.3;

      this.dirLight.color.setHex(0xea580c);
      this.dirLight.intensity = 0.8;

      setAtmosphericColor(0x44403c);

      if (this.playerLight) {
        this.playerBaseLightIntensity = 0.75;
        this.playerLight.color.setHex(0xfbbf24);
        this.playerLight.intensity = this.playerBaseLightIntensity;
        this.playerLight.distance = 6.5;
      }
      if (this.atmosphericMaterial) {
        this.atmosphericMaterial.color.setHex(0xfb923c);
        this.atmosphericMaterial.opacity = 0.45;
      }
    } else {
      // Day
      this.hemiLight.color.setHex(0xfffbeb);
      this.hemiLight.groundColor.setHex(0x475569);
      this.hemiLight.intensity = 0.85;

      this.ambientLight.color.setHex(0xffffff);
      this.ambientLight.intensity = 0.45;

      this.dirLight.color.setHex(0xfff7ed);
      this.dirLight.intensity = 1.25;

      setAtmosphericColor(0xc8d6e5);

      if (this.playerLight) {
        this.playerBaseLightIntensity = 0.8;
        this.playerLight.color.setHex(0xfef08a);
        this.playerLight.intensity = this.playerBaseLightIntensity;
        this.playerLight.distance = 8;
      }
      if (this.atmosphericMaterial) {
        this.atmosphericMaterial.color.setHex(0xfef08a);
        this.atmosphericMaterial.opacity = 0.35;
      }
    }
  }

  public handleResize() {
    if (!this.container || this.isDestroyed) return;
    const width = this.container.clientWidth;
    const height = this.container.clientHeight || 1;
    this.cameraManager.handleResize(width, height);
    const ratio = Math.min(window.devicePixelRatio, this.devicePixelRatioCap);
    this.renderer.setSize(width, height);
    this.renderer.setPixelRatio(ratio);
    this.postProcessingManager.setSize(width, height, ratio);
  }

  // --- MAP BUILDING ---
  public loadMap(map: GameMap) {
    this.currentMap = map;
    this.currentMapId = map.id;
    this.hasRenderedCurrentMap = false;
    this.smoothPlayerPos = null;
    this.playerWalkDistance = 0;
    this.playerLastAnimFrame = -1;
    this.smoothMobPos.clear();
    this.mobWalkDistances.clear();
    this.mobLastAnimFrames.clear();
    this.mobRenderParams.clear();
    this.mobHpBarSprites.forEach((sprite, id) => {
      this.entityGroup.remove(sprite);
      (sprite.material as THREE.SpriteMaterial).map?.dispose();
      sprite.material.dispose();
    });
    this.mobHpBarSprites.clear();
    this.mobHpBarTextures.clear();
    this.tileGroup.clear();
    this.chestMeshes.clear();
    this.gatherMeshes.clear();
    // Dispose atlas textures to avoid GPU memory leaks across map loads
    this.atlasTextureCache.forEach((tex) => tex.dispose());
    this.atlasTextureCache.clear();

    // Clear transient VFX/telegraph/debug between maps to avoid resource leaks (R8).
    // Persistent reticle/facing indicator/alignment line are preserved.
    this.clearTransientVfx();
    this.disposeGroupChildren(this.telegraphGroup);
    this.disposeGroupChildren(this.debugGroup);

    // Map theme background & fog
    this.scene.background = new THREE.Color(map.fogColor || '#0a0f1d');
    this.scene.fog = new THREE.FogExp2(map.fogColor || '#0a0f1d', map.isDungeon ? 0.035 : 0.02);

    this.envGen.buildMap(map, this.tileGroup);

    // Sync fog uniforms with vegetation billboard shader
    const fog = this.scene.fog;
    const vegMat = this.envGen.getVegMaterial();
    if (fog && vegMat && fog instanceof THREE.FogExp2) {
      vegMat.uniforms.fogColor.value.copy(fog.color);
      vegMat.uniforms.fogDensity.value = fog.density;
    }

    // Build NPCs with pixel-perfect scaling, crisp alpha-test, normal maps, and billboard rendering
    this.npcSprites.clear();
    map.npcs.forEach((npc) => {
      const npcUrl = NEW_NPC_SPRITES[npc.id] || NPC_SPRITES[npc.id] || DEFAULT_NPC_SPRITE;
      const spriteTextures = this.getOrCreateSpriteTextures(
        npc.sprite,
        npc.color,
        npc.name,
        false,
        npcUrl,
        'down',
        0
      );
      const spriteMat = this.create2DSpriteMaterial(spriteTextures);

      const mesh = new THREE.Mesh(this.sharedBillboardGeometry, spriteMat);
      mesh.frustumCulled = true;

      // Global relative sizing: NPCs share the humanoid world scale.
      const scale = getEntityWorldScale('npc');
      mesh.scale.set(scale, scale, 1);

      const snappedX = this.snapVal(npc.x);
      const snappedY = this.snapVal(npc.y);
      mesh.position.set(snappedX, 0, snappedY);
      this.entityGroup.add(mesh);
      this.npcSprites.set(npc.id, mesh);
    });
  }

  /**
   * Pre-generates 4-frame atlas textures + PBR maps for all mob sprites on the current map.
   * Call this after AssetLoader completes to eliminate runtime atlas generation hitches.
   * All mobs share the same spritesheet, so this generates at most 4 atlases (one per direction).
   */
  public preloadMobAtlases(): void {
    const directions: Array<'up' | 'down' | 'left' | 'right'> = ['down', 'left', 'right', 'up'];
    const spriteUrl = DEFAULT_MOB_SPRITE;
    const img = this.getOrLoadImage(spriteUrl);
    if (!img) return;
    for (const facing of directions) {
      const cacheKey = `${spriteUrl}_${facing}`;
      if (this.atlasTextureCache.has(cacheKey)) continue;
      const atlasCanvas = this.render4FrameAtlas(spriteUrl, '#ffffff', 'mob', facing, false);
      const tex = new THREE.CanvasTexture(atlasCanvas);
      this.applySpriteTextureFiltering(tex);
      this.atlasTextureCache.set(cacheKey, tex);

      // Generate PBR textures for atlas
      const pbrKey = `atlas_pbr_${cacheKey}`;
      if (!this.atlasPBRCache.has(pbrKey)) {
        const pbr = this.pbrGenerator.generateAtlasPBRTextures(atlasCanvas, pbrKey);
        this.atlasPBRCache.set(pbrKey, pbr);
      }
    }
  }

  // --- 4-FRAME ATLAS GENERATOR ---
  /** Creates a horizontal 4-frame atlas canvas from a spritesheet for batch instancing. */
  private render4FrameAtlas(
    spriteUrl: string,
    glowColor: string,
    label: string | undefined,
    facing: 'up' | 'down' | 'left' | 'right',
    isGhost: boolean
  ): HTMLCanvasElement {
    const atlasWidth = SPRITE_CANVAS * 4; // 4 frames side by side
    const atlasHeight = SPRITE_CANVAS;
    const canvas = document.createElement('canvas');
    canvas.width = atlasWidth;
    canvas.height = atlasHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, atlasWidth, atlasHeight);

    for (let frame = 0; frame < 4; frame++) {
      const frameCanvas = this.renderSpriteCanvas(
        '', glowColor, label, isGhost, spriteUrl, facing, frame
      );
      ctx.drawImage(frameCanvas, frame * SPRITE_CANVAS, 0, SPRITE_CANVAS, SPRITE_CANVAS);
    }

    return canvas;
  }

  // --- SPRITE CANVAS 2D RENDERER ---

  private renderSpriteCanvas(
    emojiOrIcon: string,
    glowColor: string,
    label?: string,
    isGhost = false,
    spriteUrl?: string,
    facing: 'up' | 'down' | 'left' | 'right' = 'down',
    animFrame: number = 0,
    overlaySpriteUrls: string[] = []
  ): HTMLCanvasElement {
    const isPixelMode = this.pixelPerfectEnabled;
    const canvas = document.createElement('canvas');
    canvas.width = SPRITE_CANVAS;
    canvas.height = SPRITE_CANVAS;
    const ctx = canvas.getContext('2d')!;

    // Transparent background
    ctx.clearRect(0, 0, SPRITE_CANVAS, SPRITE_CANVAS);

    if (isGhost) {
      ctx.globalAlpha = 0.45;
    }

    let debugDestX = 32;
    let debugDestY = 50;
    let debugDestW = 192;
    let debugDestH = 192;

    const img = spriteUrl ? this.getOrLoadImage(spriteUrl) : null;

    if (img) {
      // 4x4 frame rendering with the measured grid (stride may include gutters).
      // Rows are facing directions: 0=down, 1=left, 2=right, 3=up; cols are the
      // 4 walk/animation poses.
      const grid = measureSpriteSheetGrid(img);
      const frameW = grid.frameW;
      const frameH = grid.frameH;
      const col = animFrame % 4;
      let row = 0; // down
      if (facing === 'left') row = 1;
      else if (facing === 'right') row = 2;
      else if (facing === 'up') row = 3;

      const sx = Math.floor(col * grid.strideX);
      const sy = Math.floor(row * grid.strideY);

      // Disable canvas image smoothing explicitly
      ctx.imageSmoothingEnabled = false;
      (ctx as any).webkitImageSmoothingEnabled = false;
      (ctx as any).mozImageSmoothingEnabled = false;
      (ctx as any).msImageSmoothingEnabled = false;

      // Detect the actual content bounds of this frame. Spritesheet cells are rarely
      // centered, so re-centering each frame's content removes lateral "wobble" and stops
      // neighbouring frames from bleeding into view while walking.
      const frameCrop = getNonEmptyBounds(img, sx, sy, frameW, frameH);
      const srcX = frameCrop ? sx + frameCrop.x : sx;
      const srcY = frameCrop ? sy + frameCrop.y : sy;
      const srcW = frameCrop ? frameCrop.w : frameW;
      const srcH = frameCrop ? frameCrop.h : frameH;

      // Target max dimension: visible body cap so label + margin stay clear (SPRITE_LAYOUT contract)
      const targetMaxDim = SPRITE_LAYOUT.bodyMax;
      // Use a UNIFORM scale based on the full frame size so that all directions/frames of the
      // sheet keep the same pixel density. If we scaled by each frame's crop instead, every
      // direction would get a different destH/destY, making the head jump up/down while turning.
      const maxDim = Math.max(frameW, frameH);
      const scale = isPixelMode
        ? Math.max(1, Math.floor(targetMaxDim / maxDim))
        : (targetMaxDim / maxDim);

      // FIX: Compute destination dimensions from FULL frame cell (constant), not from
      // per-frame crop (variable). Different animation frames have different silhouettes
      // → different crop heights → variable destH → vertical wobble. By computing destW/destH
      // from the full frame cell, all frames produce identical dimensions, eliminating wobble.
      // The crop content is then centered within the fixed destination rect.
      let destW = Math.floor(frameW * scale);
      let destH = Math.floor(frameH * scale);

      if (destH > SPRITE_LAYOUT.bodyMax) {
        const ratio = SPRITE_LAYOUT.bodyMax / destH;
        destH = SPRITE_LAYOUT.bodyMax;
        destW = Math.floor(destW * ratio);
      }
      if (destW > SPRITE_LAYOUT.maxBodyWidth) {
        const ratio = SPRITE_LAYOUT.maxBodyWidth / destW;
        destW = SPRITE_LAYOUT.maxBodyWidth;
        destH = Math.floor(destH * ratio);
      }

      const destX = Math.floor((SPRITE_CANVAS - destW) / 2);
      // Feet anchored at the feet line; top never cropped above the top margin (label clearance)
      const destY = Math.max(SPRITE_LAYOUT.topMargin, Math.floor(SPRITE_LAYOUT.feet - destH));

      debugDestX = destX;
      debugDestY = destY;
      debugDestW = destW;
      debugDestH = destH;

      // Draw original sprite artwork WITHOUT shadow blur so pixels remain 100% crisp and unpolluted.
      // The body layer is chroma-keyed into its own canvas here so that the layering below
      // can safely composite overlays (head/armor sheets that are also magenta-JPEGs) on top of
      // it without their magenta background covering the body.
      //
      // The crop content is centered within the fixed dest rect so that different crop sizes
      // across frames don't shift the sprite position.
      const bodyGhostAlpha = ctx.globalAlpha;
      ctx.globalAlpha = 1;
      // Same effective-scale fix as the player composite: pixel mode clamps the
      // integer scale to 1 for large cells but the dest rect is capped smaller,
      // so drawing at `scale` (1) would clip the sprite to a center window.
      const drawScale = Math.min(destW / frameW, destH / frameH);
      const drawW = Math.floor(srcW * drawScale);
      const drawH = Math.floor(srcH * drawScale);
      const drawX = Math.floor((destW - drawW) / 2);
      const drawY = Math.floor((destH - drawH) / 2);
      const bodyLayer = document.createElement('canvas');
      bodyLayer.width = Math.max(1, Math.ceil(destW));
      bodyLayer.height = Math.max(1, Math.ceil(destH));
      const blCtx = bodyLayer.getContext('2d')!;
      blCtx.imageSmoothingEnabled = false;
      blCtx.globalAlpha = bodyGhostAlpha;
      blCtx.drawImage(img, srcX, srcY, srcW, srcH, drawX, drawY, drawW, drawH);
      blCtx.globalAlpha = 1;
      applyMagentaKeyToCanvas(bodyLayer);
      ctx.drawImage(bodyLayer, destX, destY);

      // Apply overlays (e.g. head on top of body). Overlay sheets share the same grid/frame
      // size, so the matching cell is drawn at the same dest rect. Each overlay computes its
      // own content bounds independently (may differ from the body's crop) and is centered
      // within the same fixed dest rect. Each overlay is its own chroma-keyed layer so only
      // its real pixels are drawn over the body.
      for (const overlayUrl of overlaySpriteUrls) {
        const overlayImg = overlayUrl ? this.getOrLoadImage(overlayUrl) : null;
        if (!overlayImg) continue;
        const oGrid = measureSpriteSheetGrid(overlayImg);
        const oFrameW = oGrid.frameW;
        const oFrameH = oGrid.frameH;
        const oSx = Math.floor((animFrame % 4) * oGrid.strideX);
        let oSy = Math.floor(0 * oGrid.strideY);
        if (facing === 'left') oSy = Math.floor(1 * oGrid.strideY);
        else if (facing === 'right') oSy = Math.floor(2 * oGrid.strideY);
        else if (facing === 'up') oSy = Math.floor(3 * oGrid.strideY);

        // Each overlay detects its own content bounds (not reusing body's crop)
        const oCrop = getNonEmptyBounds(overlayImg, oSx, oSy, oFrameW, oFrameH);
        const oSrcX = oCrop ? oSx + oCrop.x : oSx;
        const oSrcY = oCrop ? oSy + oCrop.y : oSy;
        const oSrcW = oCrop ? oCrop.w : oFrameW;
        const oSrcH = oCrop ? oCrop.h : oFrameH;

        // Center overlay crop within the same fixed dest rect as the body
        const oDrawW = Math.floor(oSrcW * drawScale);
        const oDrawH = Math.floor(oSrcH * drawScale);
        const oDrawX = Math.floor((destW - oDrawW) / 2);
        const oDrawY = Math.floor((destH - oDrawH) / 2);
        const overlayLayer = document.createElement('canvas');
        overlayLayer.width = Math.max(1, Math.ceil(destW));
        overlayLayer.height = Math.max(1, Math.ceil(destH));
        const olCtx = overlayLayer.getContext('2d')!;
        olCtx.imageSmoothingEnabled = false;
        olCtx.globalAlpha = bodyGhostAlpha;
        olCtx.drawImage(overlayImg, oSrcX, oSrcY, oSrcW, oSrcH, oDrawX, oDrawY, oDrawW, oDrawH);
        olCtx.globalAlpha = 1;
        applyMagentaKeyToCanvas(overlayLayer);
        ctx.drawImage(overlayLayer, destX, destY);
      }
      ctx.globalAlpha = bodyGhostAlpha;

      // Convert any remaining magenta chroma-key background to transparent (JPEG spritesheets).
      // Applied after layering as a safety net for any stray magenta edges.
      applyMagentaKeyToCanvas(canvas);
    } else {
      // Fallback emoji icon while loading
      ctx.font = '96px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(emojiOrIcon, SPRITE_CANVAS / 2, 120);
    }

    // Label on top (positioned cleanly above head at y = 22 with 28px clearance to head)
    if (label) {
      ctx.shadowBlur = 4;
      ctx.shadowColor = '#000000';
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 20px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, SPRITE_CANVAS / 2, SPRITE_LAYOUT.labelY);
    }

    // DEBUG VISUALIZER OVERLAY (Draw bounds & collision box debugging)
    if (this.showDebugBounds) {
      ctx.save();
      ctx.strokeStyle = '#ef4444';
      ctx.lineWidth = 3;
      ctx.strokeRect(0, 0, SPRITE_CANVAS, SPRITE_CANVAS);

      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 2;
      ctx.strokeRect(debugDestX, debugDestY, debugDestW, debugDestH);

      ctx.strokeStyle = '#eab308';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, debugDestY);
      ctx.lineTo(SPRITE_CANVAS, debugDestY);
      ctx.stroke();

      ctx.strokeStyle = '#06b6d4';
      ctx.beginPath();
      ctx.moveTo(0, SPRITE_LAYOUT.feet);
      ctx.lineTo(SPRITE_CANVAS, SPRITE_LAYOUT.feet);
      ctx.stroke();

      ctx.strokeStyle = '#f97316';
      ctx.beginPath();
      ctx.moveTo(0, SPRITE_LAYOUT.labelY);
      ctx.lineTo(SPRITE_CANVAS, SPRITE_LAYOUT.labelY);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.fillStyle = '#ef4444';
      ctx.font = 'bold 12px monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`CANVAS ${SPRITE_CANVAS}x${SPRITE_CANVAS}`, 6, 16);
      ctx.fillStyle = '#22c55e';
      ctx.fillText(`DRAW: [${debugDestX},${debugDestY},${debugDestW},${debugDestH}]`, 6, 32);
      ctx.restore();
    }

    return canvas;
  }

  // Head overlay sizing: chibi ratio of the DRAWN body height, identical in all
  // 4 views. Effective ratio = BASE × calib.scaleRatio (default 1.2 → ~0.52).
  private static readonly HEAD_BODY_RATIO_BASE = 0.4375;

  /**
   * Composites weapon (via hand sockets) + body + head spritesheets onto a
   * single 256×256 canvas.
   *
   * Layering contract:
   *  - weapon BEHIND the body when facing 'up' (socket.behindBody), else after head
   *  - the head's chin anchors to the neck point derived from the REAL body
   *    content rect of the current frame — the head follows the body with no
   *    hand-tuned per-direction ratios and no wobble between frames.
   */
  public renderPlayerComposite(
    bodyUrl: string,
    headUrl: string,
    facing: 'up' | 'down' | 'left' | 'right',
    animFrame: number,
    action?: PlayerAction,
    weaponUrl?: string
  ): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = SPRITE_CANVAS;
    canvas.height = SPRITE_CANVAS;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, SPRITE_CANVAS, SPRITE_CANVAS);

    const calib = getHeadCalibration(facing);
    const isPixelMode = this.pixelPerfectEnabled;

    ctx.imageSmoothingEnabled = !isPixelMode;

    const actionSlice = action && this.playerRenderParams
      ? PLAYER_ACTION_SPRITES[this.playerRenderParams.classType]?.[action]
      : undefined;
    const bodyImg = this.getOrLoadImage(actionSlice?.url || bodyUrl);
    const headImg = this.getOrLoadImage(headUrl);
    // FIX carga asincrona: si alguna capa aun no decodifico, devolvemos el
    // canvas vacio PERO re-levantamos el refresh para reintentar el proximo
    // frame hasta que todas las capas esten listas (no depende del movimiento).
    if (!bodyImg || !headImg) {
      this.playerNeedsTextureRefresh = true;
      return canvas;
    }

    // --- BODY LAYER ---
    const bodyGrid = measureSpriteSheetGrid(bodyImg);
    const bodyFrameW = bodyGrid.frameW;
    const bodyFrameH = bodyGrid.frameH;
    const bodyCol = animFrame % 4;
    let bodyRow = 0;
    if (facing === 'left') bodyRow = 1;
    else if (facing === 'right') bodyRow = 2;
    else if (facing === 'up') bodyRow = 3;

    const bodySx = actionSlice ? actionSlice.col * bodyFrameW : Math.floor(bodyCol * bodyGrid.strideX);
    const bodySy = actionSlice ? actionSlice.row * bodyFrameH : Math.floor(bodyRow * bodyGrid.strideY);

    // Detect actual content bounds to prevent wobble from uneven cell padding
    const bodyCrop = getNonEmptyBounds(bodyImg, bodySx, bodySy, bodyFrameW, bodyFrameH);
    const bodySrcX = bodyCrop ? bodySx + bodyCrop.x : bodySx;
    const bodySrcY = bodyCrop ? bodySy + bodyCrop.y : bodySy;
    const bodySrcW = bodyCrop ? bodyCrop.w : bodyFrameW;
    const bodySrcH = bodyCrop ? bodyCrop.h : bodyFrameH;

    // Uniform scale based on FULL frame size (not crop) so all directions keep same pixel density
    const bodyMaxDim = Math.max(bodyFrameW, bodyFrameH);
    const bodyTargetMax = SPRITE_LAYOUT.bodyMax;
    const bodyScale = isPixelMode
      ? Math.max(1, Math.floor(bodyTargetMax / bodyMaxDim))
      : (bodyTargetMax / bodyMaxDim);

    // FIX: Compute destination dimensions from FULL frame cell (constant), not from
    // per-frame crop (variable). Different animation frames have different silhouettes
    // → different crop heights → variable bodyDestH → variable head position → head wobble.
    let bodyDestW = Math.floor(bodyFrameW * bodyScale);
    let bodyDestH = Math.floor(bodyFrameH * bodyScale);
    if (bodyDestH > SPRITE_LAYOUT.bodyMax) { const r = SPRITE_LAYOUT.bodyMax / bodyDestH; bodyDestH = SPRITE_LAYOUT.bodyMax; bodyDestW = Math.floor(bodyDestW * r); }
    if (bodyDestW > SPRITE_LAYOUT.maxBodyWidth) { const r = SPRITE_LAYOUT.maxBodyWidth / bodyDestW; bodyDestW = SPRITE_LAYOUT.maxBodyWidth; bodyDestH = Math.floor(bodyDestH * r); }

    const bodyDestX = Math.floor((SPRITE_CANVAS - bodyDestW) / 2);
    const bodyDestY = Math.max(SPRITE_LAYOUT.topMargin, Math.floor(SPRITE_LAYOUT.feet - bodyDestH));

    // Draw body crop centered within the fixed-size destination rect.
    // FIX: pixel mode can clamp the integer scale to 1 for large cells (325px WebP),
    // while the capped dest rect is much smaller (180px). Drawing the crop at scale 1
    // then overflows the layer and only the middle "window" of the sprite is visible.
    // Use the effective scale from the (capped) dest rect so the whole body always fits.
    const bodyDrawScale = Math.min(bodyDestW / bodyFrameW, bodyDestH / bodyFrameH);
    const bodyDrawW = Math.floor(bodySrcW * bodyDrawScale);
    const bodyDrawH = Math.floor(bodySrcH * bodyDrawScale);
    const bodyDrawX = Math.floor((bodyDestW - bodyDrawW) / 2);
    const bodyDrawY = Math.floor((bodyDestH - bodyDrawH) / 2);
    const bodyLayer = document.createElement('canvas');
    bodyLayer.width = Math.max(1, Math.ceil(bodyDestW));
    bodyLayer.height = Math.max(1, Math.ceil(bodyDestH));
    const blCtx = bodyLayer.getContext('2d')!;
    blCtx.imageSmoothingEnabled = false;
    blCtx.drawImage(bodyImg, bodySrcX, bodySrcY, bodySrcW, bodySrcH, bodyDrawX, bodyDrawY, bodyDrawW, bodyDrawH);
    applyMagentaKeyToCanvas(bodyLayer);

    // Rectángulo del contenido real del cuerpo en coordenadas de canvas —
    // ES el ancla de todas las demás capas (cabeza y arma lo siguen).
    const bodyContent: ContentRect = {
      x: bodyDestX + bodyDrawX,
      y: bodyDestY + bodyDrawY,
      w: bodyDrawW,
      h: bodyDrawH,
    };

    // --- WEAPON LAYER (behind body when facing away) ---
    const weaponImg = weaponUrl ? this.getOrLoadImage(weaponUrl) : null;
    const weaponReady = !!weaponImg && weaponImg.complete && weaponImg.naturalWidth > 0;
    // Arma pedida pero sin cargar: reintentar hasta que este lista.
    if (weaponUrl && !weaponReady) this.playerNeedsTextureRefresh = true;
    const handSocket = weaponUrl ? getHandSocket(facing, animFrame) : null;
    if (weaponReady && handSocket?.behindBody) {
      this.drawWeaponLayer(ctx, weaponImg!, handSocket, bodyContent, getSocketBobPx(animFrame));
    }

    ctx.drawImage(bodyLayer, bodyDestX, bodyDestY);

    // --- HEAD LAYER ---
    const headFrameW = Math.floor(headImg.width / 4);
    const headFrameH = Math.floor(headImg.height / 4);
    const headCol = animFrame % 4;
    let headRow = 0;
    if (facing === 'left') headRow = 1;
    else if (facing === 'right') headRow = 2;
    else if (facing === 'up') headRow = 3;

    const headSx = Math.floor(headCol * headFrameW);
    const headSy = Math.floor(headRow * headFrameH);

    // Detect head content bounds
    const headCrop = getNonEmptyBounds(headImg, headSx, headSy, headFrameW, headFrameH);
    const headSrcX = headCrop ? headSx + headCrop.x : headSx;
    const headSrcY = headCrop ? headSy + headCrop.y : headSy;
    const headSrcW = headCrop ? headCrop.w : headFrameW;
    const headSrcH = headCrop ? headCrop.h : headFrameH;

    // HEAD: single content-anchored model (no per-direction ratio tables).
    // The headless body crop begins at the neck; the chin sinks `overlap` px below
    // it and the size is a fixed chibi ratio of the drawn body height.
    const headFullAspect = headFrameW / headFrameH;
    const headH = Math.max(8, Math.round(bodyDrawH * Game3DRenderer.HEAD_BODY_RATIO_BASE * calib.scaleRatio));
    const headW = Math.max(8, Math.round(headH * headFullAspect));

    // The chin (bottom of the head crop) anchors to the neck point of the
    // real body content; size = fixed chibi ratio of the drawn body height.
    const headDrawW = Math.max(1, Math.round(headSrcW * (headW / headFrameW)));
    const headDrawH = Math.max(1, Math.round(headSrcH * (headH / headFrameH)));
    const headLayer = document.createElement('canvas');
    headLayer.width = headDrawW;
    headLayer.height = headDrawH;
    const hlCtx = headLayer.getContext('2d')!;
    hlCtx.imageSmoothingEnabled = false;
    hlCtx.drawImage(headImg, headSrcX, headSrcY, headSrcW, headSrcH, 0, 0, headDrawW, headDrawH);
    applyMagentaKeyToCanvas(headLayer);

    // ANCHORING: the head's chin sits exactly on the neck point of the actual
    // body content drawn above. The head follows the body frame-by-frame.
    const neck = getNeckAnchor(bodyContent, facing);
    const chinY = neck.y + calib.overlap + calib.offsetY;
    const headX = Math.round(neck.x + calib.offsetX - headDrawW / 2);
    const headY = Math.max(0, Math.round(chinY - headDrawH));
    ctx.drawImage(headLayer, headX, headY);

    // --- WEAPON LAYER (in front of body/head for down/left/right) ---
    if (weaponReady && handSocket && !handSocket.behindBody) {
      this.drawWeaponLayer(ctx, weaponImg!, handSocket, bodyContent, getSocketBobPx(animFrame));
    }

    // AUTO-FIT (safe-frame): aggressive calibration or large heads can push the
    // composite above the label-clearance line (or off-canvas), cutting the
    // crown. Rescale the finished composite about the FEET anchor — feet stay
    // exactly on SPRITE_LAYOUT.feet, horizontal center is preserved, and the
    // character always fits its authored 256px frame.
    const bounds = getNonEmptyBounds(canvas, 0, 0, SPRITE_CANVAS, SPRITE_CANVAS);
    if (bounds && bounds.y < SPRITE_LAYOUT.topMargin) {
      const k = Math.max(
        0.5,
        (SPRITE_LAYOUT.feet - SPRITE_LAYOUT.topMargin) / (SPRITE_LAYOUT.feet - bounds.y)
      );
      const fitted = document.createElement('canvas');
      fitted.width = SPRITE_CANVAS;
      fitted.height = SPRITE_CANVAS;
      const fctx = fitted.getContext('2d')!;
      // Smooth rescale: only runs on overflow; softer art beats nearest dropout.
      fctx.imageSmoothingEnabled = true;
      fctx.imageSmoothingQuality = 'high';
      fctx.translate(SPRITE_CANVAS / 2, SPRITE_LAYOUT.feet);
      fctx.scale(k, k);
      fctx.translate(-SPRITE_CANVAS / 2, -SPRITE_LAYOUT.feet);
      fctx.drawImage(canvas, 0, 0);
      ctx.clearRect(0, 0, SPRITE_CANVAS, SPRITE_CANVAS);
      ctx.drawImage(fitted, 0, 0);
    }

    applyMagentaKeyToCanvas(canvas);

    return canvas;
  }

  /**
   * Dibuja el arma (single-frame) anclada al socket de la mano.
   * El origen de rotación es la empuñadura (base-centro del gráfico):
   * el socket representa la mano que agarra el arma.
   */
  private drawWeaponLayer(
    ctx: CanvasRenderingContext2D,
    weaponImg: HTMLImageElement,
    socket: HandSocket,
    bodyContent: ContentRect,
    bobPx: number
  ): void {
    const grip = socketToCanvas(socket, bodyContent);
    grip.y += bobPx;

    // Paso 3: recortar el padding transparente del PNG del arma (una vez,
    // cacheado por imagen). El socket ancla sobre el DIBUJO real, no sobre
    // el borde del archivo - tolera placeholders y arte final con margenes.
    let crop = this.weaponCropCache.get(weaponImg);
    if (crop === undefined) {
      crop = getNonEmptyBounds(weaponImg, 0, 0, weaponImg.naturalWidth, weaponImg.naturalHeight);
      this.weaponCropCache.set(weaponImg, crop ?? null);
    }
    const srcX = crop ? crop.x : 0;
    const srcY = crop ? crop.y : 0;
    const srcW = crop ? crop.w : weaponImg.naturalWidth;
    const srcH = crop ? crop.h : weaponImg.naturalHeight;

    const targetH = Math.max(8, Math.round(bodyContent.h * getWeaponScale()));
    const scale = targetH / srcH;
    const dw = Math.max(1, Math.round(srcW * scale));
    const dh = targetH;

    // Pre-magenta-key en una capa: rotar el PNG directo dejaría halo magenta.
    const layer = document.createElement('canvas');
    layer.width = dw;
    layer.height = dh;
    const lctx = layer.getContext('2d')!;
    lctx.imageSmoothingEnabled = false;
    lctx.drawImage(weaponImg, srcX, srcY, srcW, srcH, 0, 0, dw, dh);
    applyMagentaKeyToCanvas(layer);

    ctx.save();
    ctx.translate(grip.x, grip.y);
    if (socket.flipX) ctx.scale(-1, 1);
    ctx.rotate((socket.angleDeg * Math.PI) / 180);
    // La empuñadura (base-centro) queda en el punto de la mano.
    ctx.drawImage(layer, -Math.round(dw / 2), -dh);
    ctx.restore();
  }

  public triggerPlayerAction(action: PlayerAction): void {
    const slice = this.playerRenderParams && PLAYER_ACTION_SPRITES[this.playerRenderParams.classType]?.[action];
    if (!slice) return;
    this.playerAction = { type: action, endsAt: Date.now() + slice.durationMs };
    this.playerNeedsTextureRefresh = true;
  }

  public triggerPlayerAttack(): void {
    this.playerAttackToggle = !this.playerAttackToggle;
    this.triggerPlayerAction(this.playerAttackToggle ? 'attack1' : 'attack2');
  }

  /** Activa hit freeze: pausa lógica de juego durante ms (render sigue corriendo). */
  public setHitFreeze(ms: number): void {
    this.hitFreezeUntil = Date.now() + ms;
  }

  private getActivePlayerAction(): PlayerAction | undefined {
    if (!this.playerAction) return undefined;
    if (Date.now() >= this.playerAction.endsAt) {
      this.playerAction = null;
      this.playerNeedsTextureRefresh = true;
      return undefined;
    }
    return this.playerAction.type;
  }

  // --- DYNAMIC 2.5D NORMAL & SPECULAR MAP GENERATOR (AAA HD-2D ARCHITECTURE) ---
  private generateSpriteMaterialTextures(
    sourceCanvas: HTMLCanvasElement,
    key: string
  ): { normalTexture: THREE.Texture; roughnessTexture: THREE.Texture; metalnessTexture: THREE.Texture } {
    return this.pbrGenerator.generateSpriteMaterialTextures(sourceCanvas, key);
  }

  // --- TEXTURE & NORMAL/SPECULAR MAP PROVIDER ---
  /**
   * LRU get: refreshes recency so the bounded sprite-texture cache evicts the
   * least-recently-used entries, bounding GPU memory during combat (T3).
   */
  private getCachedSpriteTexture(key: string): THREE.Texture | undefined {
    const tex = this.spriteTextureCache.get(key);
    if (tex) {
      // Refresh recency by re-inserting (Map preserves insertion order).
      this.spriteTextureCache.delete(key);
      this.spriteTextureCache.set(key, tex);
    }
    return tex;
  }

  /**
   * LRU set: inserts a texture and evicts the oldest entry (LRU) once the cache
   * exceeds SPRITE_TEXTURE_CACHE_MAX, disposing released textures.
   */
  private setCachedSpriteTexture(key: string, texture: THREE.Texture): void {
    if (this.spriteTextureCache.has(key)) {
      this.spriteTextureCache.delete(key);
    }
    this.spriteTextureCache.set(key, texture);
    if (this.spriteTextureCache.size > this.SPRITE_TEXTURE_CACHE_MAX) {
      const oldestKey = this.spriteTextureCache.keys().next().value as string | undefined;
      if (oldestKey !== undefined) {
        const evicted = this.spriteTextureCache.get(oldestKey);
        this.spriteTextureCache.delete(oldestKey);
        if (evicted) evicted.dispose();
      }
    }
  }

  public getOrCreateSpriteTextures(
    emojiOrIcon: string,
    glowColor: string,
    label?: string,
    isGhost = false,
    spriteUrl?: string,
    facing: 'up' | 'down' | 'left' | 'right' = 'down',
    animFrame: number = 0,
    overlaySpriteUrls: string[] = []
  ): SpriteMaterialTextures {
    const isPixelMode = this.pixelPerfectEnabled;
    const isDebug = this.showDebugBounds;
    const overlaysKey = overlaySpriteUrls.join('|');
    const key = `${spriteUrl || emojiOrIcon}_${overlaysKey}_${glowColor}_${label || ''}_${isGhost}_${facing}_${animFrame}_pp${isPixelMode}_dbg${isDebug}`;

    let texture = this.getCachedSpriteTexture(key);
    let normalTexture: THREE.Texture | undefined;
    let roughnessTexture: THREE.Texture | undefined;
    let metalnessTexture: THREE.Texture | undefined;

    if (!texture) {
      this.perfStats.spriteTextureMisses++;
      const canvas = this.renderSpriteCanvas(
        emojiOrIcon,
        glowColor,
        label,
        isGhost,
        spriteUrl,
        facing,
        animFrame,
        overlaySpriteUrls
      );

      texture = new THREE.CanvasTexture(canvas);
      this.applySpriteTextureFiltering(texture);
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.needsUpdate = true;
      this.setCachedSpriteTexture(key, texture);

      const generated = this.generateSpriteMaterialTextures(canvas, key);
      normalTexture = generated.normalTexture;
      roughnessTexture = generated.roughnessTexture;
      metalnessTexture = generated.metalnessTexture;
    } else {
      const generated = this.generateSpriteMaterialTextures(texture.image as HTMLCanvasElement, key);
      normalTexture = generated.normalTexture;
      roughnessTexture = generated.roughnessTexture;
      metalnessTexture = generated.metalnessTexture;
    }

    return { texture, normalTexture, roughnessTexture, metalnessTexture };
  }

  // --- SPRITE 2.5D PBR & CUSTOM SPECULAR SHADER FACTORY ---
  public create2DSpriteMaterial(textures: SpriteMaterialTextures): THREE.MeshStandardMaterial {
    return this.pbrGenerator.create2DSpriteMaterial(textures);
  }

  /** Creates a THREE.SpriteMaterial with map and normalMap (no MeshStandardMaterial PBR maps). */
  public createSpriteMaterial(textures: SpriteMaterialTextures): THREE.SpriteMaterial {
    const isPixelMode = this.pixelPerfectEnabled;
    const mat = new THREE.SpriteMaterial({
      map: textures.texture,
      alphaTest: isPixelMode ? 0.5 : 0.05,
      transparent: true,
      depthWrite: true,
      side: THREE.FrontSide,
    });
    const m = mat as any;
    m.normalMap = this.spriteNormalEnabled ? textures.normalTexture : null;
    m.normalScale = new THREE.Vector2(this.spriteNormalStrength, this.spriteNormalStrength);
    return mat;
  }

  /** Updates a SpriteMaterial's maps and normal settings. */
  public updateSpriteMaterial(mat: THREE.SpriteMaterial, textures: SpriteMaterialTextures): void {
    const m = mat as any;
    mat.map = textures.texture;
    m.normalMap = this.spriteNormalEnabled ? textures.normalTexture : null;
    m.normalScale.set(this.spriteNormalStrength, this.spriteNormalStrength);
    mat.alphaTest = this.pixelPerfectEnabled ? 0.5 : 0.05;
    mat.needsUpdate = true;
  }

  public update2DSpriteMaterial(mat: THREE.MeshStandardMaterial, textures: SpriteMaterialTextures): void {
    mat.map = textures.texture;
    mat.normalMap = this.spriteNormalEnabled ? textures.normalTexture : null;
    mat.normalScale.set(this.spriteNormalStrength, this.spriteNormalStrength);
    mat.roughnessMap = textures.roughnessTexture;
    mat.metalnessMap = textures.metalnessTexture;
    mat.userData.normalMap = textures.normalTexture;
    mat.userData.roughnessMap = textures.roughnessTexture;
    mat.userData.metalnessMap = textures.metalnessTexture;
    mat.alphaTest = this.pixelPerfectEnabled ? 0.5 : 0.05;
    
    if (mat.userData.shader && mat.userData.shader.uniforms) {
      if (mat.userData.shader.uniforms.uSpecularIntensity) {
        mat.userData.shader.uniforms.uSpecularIntensity.value = this.spriteSpecularIntensity;
      }
      if (mat.userData.shader.uniforms.uSpecularShininess) {
        mat.userData.shader.uniforms.uSpecularShininess.value = this.spriteSpecularShininess;
      }
      if (mat.userData.shader.uniforms.uSpecularRimPower) {
        mat.userData.shader.uniforms.uSpecularRimPower.value = this.spriteSpecularRimPower;
      }
    }
    mat.needsUpdate = true;
  }

  // Backward compatibility sprite texture generator
  public generateSpriteTexture(
    emojiOrIcon: string,
    glowColor: string,
    label?: string,
    isGhost = false,
    spriteUrl?: string,
    facing: 'up' | 'down' | 'left' | 'right' = 'down',
    animFrame: number = 0
  ): THREE.Texture {
    return this.getOrCreateSpriteTextures(
      emojiOrIcon,
      glowColor,
      label,
      isGhost,
      spriteUrl,
      facing,
      animFrame
    ).texture;
  }

  // --- MOB HP BAR SPRITE SYSTEM ---
  private createHpBarTexture(hpPercent: number): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 16;
    const ctx = canvas.getContext('2d')!;

    const barW = 160;
    const barH = 10;
    const barX = Math.floor((256 - barW) / 2);
    const barY = 3;

    ctx.clearRect(0, 0, 256, 16);
    ctx.fillStyle = 'rgba(0,0,0,0.85)';
    ctx.fillRect(barX - 2, barY - 2, barW + 4, barH + 4);

    const fillW = Math.floor(Math.max(0, Math.min(barW, barW * hpPercent)));
    ctx.fillStyle = hpPercent > 0.5 ? '#22c55e' : hpPercent > 0.25 ? '#eab308' : '#ef4444';
    ctx.fillRect(barX, barY, fillW, barH);

    return canvas;
  }

  /**
   * World-unit HP bar anchored ABOVE THE HEAD of the entity (see worldScale.HP_BAR).
   * Decoupled from sprite scale so bars keep a constant, readable size on every
   * screen and entity type. Only the fill texture is regenerated per HP bucket.
   */
  private updateMobHpBar(mob: ActiveMob, renderX: number, renderY: number): void {
    const hpPct = mob.currentHp / mob.maxHp;
    const hpBucket = Math.round(hpPct * 20);

    const existing = this.mobHpBarTextures.get(mob.instanceId);
    if (existing && existing.lastHpBucket === hpBucket) {
      const sprite = this.mobHpBarSprites.get(mob.instanceId);
      if (sprite) {
        sprite.position.set(renderX, HP_BAR.anchorFor(mob.isBoss ? 'boss' : 'mob') + HP_BAR.lift, renderY);
      }
      return;
    }
    this.perfStats.hpBarUpdates++;

    const canvas = this.createHpBarTexture(hpPct);
    let sprite = this.mobHpBarSprites.get(mob.instanceId);

    if (!sprite) {
      const texture = new THREE.CanvasTexture(canvas);
      this.configureHpBarTexture(texture);

      const mat = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false });
      sprite = new THREE.Sprite(mat);
      sprite.frustumCulled = false;
      sprite.scale.set(HP_BAR.width, HP_BAR.height, 1);
      this.entityGroup.add(sprite);
      this.mobHpBarSprites.set(mob.instanceId, sprite);
      this.mobHpBarTextures.set(mob.instanceId, { texture, lastHpBucket: hpBucket });
    } else {
      const texData = this.mobHpBarTextures.get(mob.instanceId)!;
      const newTex = new THREE.CanvasTexture(canvas);
      this.configureHpBarTexture(newTex);
      const mat = sprite.material as THREE.SpriteMaterial;
      const oldTex = mat.map as THREE.CanvasTexture | null;
      mat.map = newTex;
      texData.texture = newTex;
      if (oldTex) oldTex.dispose();
      texData.lastHpBucket = hpBucket;
    }

    sprite.scale.set(HP_BAR.width, HP_BAR.height, 1);
    sprite.position.set(renderX, HP_BAR.anchorFor(mob.isBoss ? 'boss' : 'mob') + HP_BAR.lift, renderY);
  }

  private configureHpBarTexture(texture: THREE.CanvasTexture): void {
    texture.generateMipmaps = false;
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.NearestFilter;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
  }

  /** Throttled dev notice when an instanced batch hits its hard capacity. */
  private warnBatchOverflow(batchKey: string): void {
    const now = Date.now();
    if (now - this.lastBatchOverflowWarn > 5000) {
      this.lastBatchOverflowWarn = now;
      console.warn(`[Game3DRenderer] Batch overflow for "${batchKey}": instance skipped this frame.`);
    }
  }

  private cleanupMobHpBar(instanceId: string): void {
    const sprite = this.mobHpBarSprites.get(instanceId);
    if (sprite) {
      this.entityGroup.remove(sprite);
      (sprite.material as THREE.SpriteMaterial).map?.dispose();
      sprite.material.dispose();
      this.mobHpBarSprites.delete(instanceId);
      this.mobHpBarTextures.delete(instanceId);
    }
  }

  // --- ENTITY UPDATE LOOP ---
  public updateEntities(
    player: PlayerCharacter,
    activeMobs: ActiveMob[],
    selectedTarget: SelectedTarget,
    weaponRange: number
  ) {
    if (this.isDestroyed) return;

    // Store target player position for 60 FPS lerp smoothing
    this.currentPlayerPos = { x: player.x, y: player.y };
    if (!this.smoothPlayerPos) {
      this.smoothPlayerPos = { x: player.x, y: player.y };
    }

    // Initialize or check teleportation for precision movement (Dash, Auto-align, Portals)
    const dx = Math.abs(player.x - this.logicalPlayerPos.x);
    const dy = Math.abs(player.y - this.logicalPlayerPos.y);
    if (dx > 1.5 || dy > 1.5) {
      this.logicalPlayerPos.set(player.x, player.y);
      this.smoothPlayerPos = { x: player.x, y: player.y };
    }

    this.preloadPlayerAssets();

    // 1. Cache Player Render Parameters
    const playerIcon = player.classType === 'guerrero' ? '🛡️🗡️' : player.classType === 'cazador' ? '🏹🧝' : player.classType === 'mago' ? '🧙‍♂️✨' : '🗡️🥷';
    const playerGlow = player.classType === 'mago' ? '#38bdf8' : player.classType === 'picaro' ? '#a855f7' : player.classType === 'guerrero' ? '#eab308' : '#22c55e';
    const equippedArmor = player.equipment.armor;
    const playerUrl = equippedArmor?.spriteSheet
      || (equippedArmor && ARMOR_BODY_SPRITES[equippedArmor.id])
      || NEW_BODY_SPRITES[player.classType]
      || BODY_SPRITES[player.classType]
      || BODY_SPRITES.humano02
      || CLASS_SPRITES[player.classType]
      || SPRITESHEETS.luci;
    const playerHeadUrl = HEAD_SPRITES.head_humano02;

    const newPlayerParams = {
      classType: player.classType,
      icon: playerIcon,
      glowColor: playerGlow,
      name: player.name,
      isStealthed: player.isStealthed,
      facing: player.facing,
      spriteUrl: playerUrl,
      headUrl: playerHeadUrl,
      weaponUrl: getWeaponSpriteUrl(player.equipment.weapon?.id),
    };

    if (
      !this.playerRenderParams ||
      this.playerRenderParams.facing !== newPlayerParams.facing ||
      this.playerRenderParams.isStealthed !== newPlayerParams.isStealthed ||
      this.playerRenderParams.name !== newPlayerParams.name ||
      this.playerRenderParams.spriteUrl !== newPlayerParams.spriteUrl ||
      this.playerRenderParams.headUrl !== newPlayerParams.headUrl ||
      this.playerRenderParams.weaponUrl !== newPlayerParams.weaponUrl
    ) {
      this.playerNeedsTextureRefresh = true;
    }
    this.playerRenderParams = newPlayerParams;

    // Update Player Facing Indicator Rotation
    if (this.playerFacingIndicator) {
      if (player.facing === 'up') this.playerFacingIndicator.rotation.y = 0;
      else if (player.facing === 'down') this.playerFacingIndicator.rotation.y = Math.PI;
      else if (player.facing === 'left') this.playerFacingIndicator.rotation.y = Math.PI / 2;
      else if (player.facing === 'right') this.playerFacingIndicator.rotation.y = -Math.PI / 2;
    }

    // 2. Cache Mobs Render Parameters
    this.currentActiveMobs = activeMobs;
    const currentMobIds = new Set<string>();

    activeMobs.forEach((mob) => {
      currentMobIds.add(mob.instanceId);
      const isBoss = mob.isBoss;
      const mobUrl = DEFAULT_MOB_SPRITE;
      const mobFacing = mob.facing || 'down';
      const glowColor = mob.isRevengeTarget ? '#dc2626' : mob.color;

      const newMobParams = {
        sprite: mob.sprite,
        glowColor,
        name: mob.name,
        spriteUrl: mobUrl,
        facing: mobFacing,
        isBoss,
        batchBaseKey: `${mobUrl || mob.sprite}_${glowColor}_${mob.name}_${mobFacing}`,
      };

      const existingMobParams = this.mobRenderParams.get(mob.instanceId);
      if (
        !existingMobParams ||
        existingMobParams.facing !== newMobParams.facing ||
        existingMobParams.glowColor !== newMobParams.glowColor
      ) {
        this.mobsNeedTextureRefresh = true;
      }
      this.mobRenderParams.set(mob.instanceId, newMobParams);
    });

    // Remove dead/unspawned mob params
    this.smoothMobPos.forEach((_, instanceId) => {
      if (!currentMobIds.has(instanceId)) {
        this.smoothMobPos.delete(instanceId);
        this.mobRenderParams.delete(instanceId);
        this.mobWalkDistances.delete(instanceId);
        this.mobLastAnimFrames.delete(instanceId);
        this.cleanupMobHpBar(instanceId);
      }
    });

    // 3. Ground Target Reticle & Alignment Line (§5.1 & §5.2)
    if (selectedTarget) {
      if (selectedTarget.type === 'mob') {
        const targetMob = selectedTarget.mob;
        const dx = targetMob.x - player.x;
        const dy = targetMob.y - player.y;
        const isStraightX = dx === 0 && dy !== 0;
        const isStraightY = dy === 0 && dx !== 0;
        const isAxisAligned = isStraightX || isStraightY;
        const distance = isAxisAligned ? (isStraightX ? Math.abs(dy) : Math.abs(dx)) : Math.hypot(dx, dy);
        const isInRange = isAxisAligned && distance <= weaponRange;

        let status: 'in_range' | 'aligned_far' | 'misaligned' = 'misaligned';
        let colorHex = 0xef4444; // Red for enemies
        let colorCss = '#ef4444';

        if (isInRange) {
          status = 'in_range';
          colorHex = 0x22c55e; // Green
          colorCss = '#22c55e';
        } else if (isAxisAligned) {
          status = 'aligned_far';
          colorHex = 0xf59e0b; // Amber
          colorCss = '#f59e0b';
        }

        this.currentAlignmentStatus = status;
        this.currentReticleColor = colorHex;

        // Update Ground Reticle Group
        if (this.groundReticleGroup) {
          this.groundReticleGroup.visible = true;
          this.groundReticleGroup.position.set(targetMob.x, 0.02, targetMob.y);

          // Update colors of reticle parts
          if (this.reticleOuterRing) {
            (this.reticleOuterRing.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
          }
          if (this.reticleInnerRing) {
            (this.reticleInnerRing.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
          }
          if (this.reticleInnerPulse) {
            (this.reticleInnerPulse.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
          }
          if (this.reticleBrackets) {
            this.reticleBrackets.children.forEach((child) => {
              if ((child as THREE.Mesh).material) {
                ((child as THREE.Mesh).material as THREE.MeshBasicMaterial).color.setHex(colorHex);
              }
            });
          }

          // Update floor status badge
          if (this.reticleStatusSprite) {
            const statusTex = this.generateReticleStatusTexture(status, distance, weaponRange, colorCss);
            this.reticleStatusSprite.material.map = statusTex;
            this.reticleStatusSprite.material.needsUpdate = true;
          }
        }

        // Update Alignment Line
        if (this.alignmentLine) {
          this.alignmentLine.visible = true;
          const positions = new Float32Array([
            player.x, 0.06, player.y,
            targetMob.x, 0.06, targetMob.y,
          ]);
          this.alignmentLine.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
          const lineMat = this.alignmentLine.material as THREE.LineDashedMaterial;
          lineMat.color.setHex(colorHex);
          lineMat.dashSize = status === 'in_range' ? 0.2 : status === 'aligned_far' ? 0.35 : 0.15;
          lineMat.gapSize = status === 'in_range' ? 0.08 : status === 'aligned_far' ? 0.15 : 0.25;
          lineMat.opacity = status === 'misaligned' ? 0.55 : 0.95;
          this.alignmentLine.computeLineDistances();
        }

        // Highlight Player Facing Indicator if aligned
        if (this.playerFacingIndicator) {
          const chevron = this.playerFacingIndicator.children[0] as THREE.Mesh;
          if (chevron && chevron.material) {
            (chevron.material as THREE.MeshBasicMaterial).color.setHex(isInRange ? 0x22c55e : 0x38bdf8);
          }
        }
      } else if (selectedTarget.type === 'npc') {
        const npc = selectedTarget.npc;
        const colorHex = 0x22c55e; // Green for NPC / allies
        const colorCss = '#22c55e';

        this.currentAlignmentStatus = 'in_range';
        this.currentReticleColor = colorHex;

        if (this.groundReticleGroup) {
          this.groundReticleGroup.visible = true;
          this.groundReticleGroup.position.set(npc.x, 0.02, npc.y);

          if (this.reticleOuterRing) {
            (this.reticleOuterRing.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
          }
          if (this.reticleInnerRing) {
            (this.reticleInnerRing.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
          }
          if (this.reticleInnerPulse) {
            (this.reticleInnerPulse.material as THREE.MeshBasicMaterial).color.setHex(colorHex);
          }
          if (this.reticleBrackets) {
            this.reticleBrackets.children.forEach((child) => {
              if ((child as THREE.Mesh).material) {
                ((child as THREE.Mesh).material as THREE.MeshBasicMaterial).color.setHex(colorHex);
              }
            });
          }

          if (this.reticleStatusSprite) {
            const statusTex = this.generateReticleStatusTexture('npc', 0, 0, colorCss);
            this.reticleStatusSprite.material.map = statusTex;
            this.reticleStatusSprite.material.needsUpdate = true;
          }
        }

        if (this.alignmentLine) {
          this.alignmentLine.visible = false;
        }

        if (this.playerFacingIndicator) {
          const chevron = this.playerFacingIndicator.children[0] as THREE.Mesh;
          if (chevron && chevron.material) {
            (chevron.material as THREE.MeshBasicMaterial).color.setHex(0x38bdf8);
          }
        }
      }
    } else {
      if (this.groundReticleGroup) {
        this.groundReticleGroup.visible = false;
      }
      if (this.alignmentLine) {
        this.alignmentLine.visible = false;
      }
      if (this.playerFacingIndicator) {
        const chevron = this.playerFacingIndicator.children[0] as THREE.Mesh;
        if (chevron && chevron.material) {
          (chevron.material as THREE.MeshBasicMaterial).color.setHex(0x38bdf8);
        }
      }
    }

    // 4. Boss Telegraph AoE Zones (§5.9) — pooled geometry reuse
    const arrivalTelegraphs: THREE.Mesh[] = [];
    let telegraphIdx = 0;
    activeMobs.forEach((mob) => {
      if (mob.state === 'telegraphing' && mob.telegraphRadius) {
        let mesh: THREE.Mesh;
        if (telegraphIdx < this.telegraphPool.length) {
          mesh = this.telegraphPool[telegraphIdx];
        } else {
          const circleGeo = new THREE.RingGeometry(0.2, 1, 32);
          const circleMat = new THREE.MeshBasicMaterial({
            color: 0xef4444,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.6,
          });
          mesh = new THREE.Mesh(circleGeo, circleMat);
          mesh.rotation.x = -Math.PI / 2;
          this.telegraphGroup.add(mesh);
          if (this.telegraphPool.length < this.telegraphPoolMax) {
            this.telegraphPool.push(mesh);
          } else {
            arrivalTelegraphs.push(mesh);
          }
        }
        const ringGeo = mesh.geometry as THREE.RingGeometry;
        if (ringGeo.parameters.innerRadius !== 0.2 || ringGeo.parameters.outerRadius !== mob.telegraphRadius) {
          mesh.geometry.dispose();
          mesh.geometry = new THREE.RingGeometry(0.2, mob.telegraphRadius, 32);
        }
        mesh.visible = true;
        mesh.position.set(mob.x, 0.08, mob.y);
        telegraphIdx++;
      }
    });
    for (let i = telegraphIdx; i < this.telegraphPool.length; i++) {
      this.telegraphPool[i].visible = false;
    }
    this.telegraphArriviste.forEach(m => {
      this.telegraphGroup.remove(m);
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    });
    this.telegraphArriviste = arrivalTelegraphs;
  }

  /**
   * Releases geometry/material/texture resources of every child in a group
   * and empties it. Prevents GPU/CPU memory leaks from per-frame `new` + clear.
   */
  private disposeGroupChildren(group: THREE.Group) {
    const toRemove: THREE.Object3D[] = [];
    group.traverse((child) => {
      const mesh = child as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) {
        mat.forEach((m) => m.dispose());
      } else if (mat) {
        mat.dispose();
      }
      if ((child as THREE.Sprite).material) {
        ((child as THREE.Sprite).material as THREE.SpriteMaterial).dispose();
      }
    });
    group.children.forEach((child) => toRemove.push(child));
    toRemove.forEach((child) => group.remove(child));
  }

  /**
   * Clears transient VFX from the vfx group (projectiles, telegraphs, loot hops,
   * dust/impact/miss particles) while preserving the persistent target reticle,
   * player-facing indicator and alignment line. Resources are released.
   */
  private clearTransientVfx() {
    const persistent: THREE.Object3D[] = [];
    if (this.groundReticleGroup) persistent.push(this.groundReticleGroup);
    if (this.playerFacingIndicator) persistent.push(this.playerFacingIndicator);
    if (this.alignmentLine) persistent.push(this.alignmentLine);

    const transient: THREE.Object3D[] = [];
    this.vfxGroup.children.forEach((child) => {
      if (!persistent.includes(child)) transient.push(child);
    });
    transient.forEach((child) => {
      this.vfxGroup.remove(child);
      const mesh = child as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      if ((child as THREE.Sprite).material) {
        ((child as THREE.Sprite).material as THREE.SpriteMaterial).dispose();
      } else {
        const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat) mat.dispose();
      }
      child.traverse((sub) => {
        if (sub !== child) {
          const subMesh = sub as THREE.Mesh;
          if (subMesh.geometry) subMesh.geometry.dispose();
          const subMat = subMesh.material as THREE.Material | THREE.Material[] | undefined;
          if (Array.isArray(subMat)) subMat.forEach((m) => m.dispose());
          else if (subMat) subMat.dispose();
        }
      });
    });
  }

  // --- SPELL PROJECTILE ANIMATION ---
  public spawnSpellEffect(
    startX: number,
    startY: number,
    targetX: number,
    targetY: number,
    color: string
  ) {
    const spellMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.3, 8, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color) })
    );
    spellMesh.position.set(startX, 0.8, startY);
    this.vfxGroup.add(spellMesh);

    const startTime = Date.now();
    const duration = 250;

    const animateProjectile = () => {
      const elapsed = Date.now() - startTime;
      const t = Math.min(1, elapsed / duration);

      spellMesh.position.x = startX + (targetX - startX) * t;
      spellMesh.position.z = startY + (targetY - startY) * t;

      if (t < 1) {
        requestAnimationFrame(animateProjectile);
      } else {
        this.vfxGroup.remove(spellMesh);
        spellMesh.geometry.dispose();
        (spellMesh.material as THREE.Material).dispose();
      }
    };

    animateProjectile();
  }

  // --- AUTO-ALIGN DESTINATION INDICATOR ---
  public spawnAutoAlignIndicator(x: number, y: number) {
    const group = new THREE.Group();
    group.position.set(x, 0.04, y);
    this.vfxGroup.add(group);

    // 1. A targeting ring
    const ringGeo = new THREE.RingGeometry(0.32, 0.45, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xf59e0b, // Amber
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.85,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = -Math.PI / 2;
    group.add(ringMesh);

    // 2. An inner spinning cross/plus to mark the precise destination
    const crossGeo = new THREE.PlaneGeometry(0.6, 0.6);
    // Draw crosshair/target texture in a canvas
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 128);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 14;
    ctx.beginPath();
    ctx.moveTo(14, 64); ctx.lineTo(114, 64);
    ctx.moveTo(64, 14); ctx.lineTo(64, 114);
    ctx.stroke();

    const crossTex = new THREE.CanvasTexture(canvas);
    const crossMat = new THREE.MeshBasicMaterial({
      map: crossTex,
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
    });
    const crossMesh = new THREE.Mesh(crossGeo, crossMat);
    crossMesh.rotation.x = -Math.PI / 2;
    group.add(crossMesh);

    // 3. Floating text banner "ATACAR AQUÍ"
    const textCanvas = document.createElement('canvas');
    textCanvas.width = 128;
    textCanvas.height = 32;
    const textCtx = textCanvas.getContext('2d')!;
    textCtx.clearRect(0, 0, 128, 32);
    textCtx.fillStyle = 'rgba(8, 8, 12, 0.85)';
    textCtx.strokeStyle = '#f59e0b';
    textCtx.lineWidth = 2;
    textCtx.beginPath();
    textCtx.roundRect(4, 2, 120, 28, 6);
    textCtx.fill();
    textCtx.stroke();
    textCtx.fillStyle = '#f59e0b';
    textCtx.font = 'bold 11px "Plus Jakarta Sans", sans-serif';
    textCtx.textAlign = 'center';
    textCtx.textBaseline = 'middle';
    textCtx.fillText('ATACAR AQUÍ', 64, 16);

    const textTex = new THREE.CanvasTexture(textCanvas);
    const textMat = new THREE.SpriteMaterial({ map: textTex, transparent: true, opacity: 0.9 });
    const textSprite = new THREE.Sprite(textMat);
    textSprite.position.set(0, 0.75, 0);
    textSprite.scale.set(1.4, 0.35, 1);
    group.add(textSprite);

    const startTime = Date.now();
    const duration = 1800; // Lives for 1.8s (or until finished/fade)

    const animateIndicator = () => {
      if (this.isDestroyed) {
        cleanUp();
        return;
      }

      const elapsed = Date.now() - startTime;
      const progress = Math.min(1, elapsed / duration);

      // Pulse ring size slightly
      const pulse = 1.0 + Math.sin(Date.now() * 0.01) * 0.1;
      ringMesh.scale.set(pulse, pulse, 1);

      // Rotate inner crosshair
      crossMesh.rotation.z += 0.02;

      // Bob floating text sprite
      textSprite.position.y = 0.75 + Math.sin(Date.now() * 0.006) * 0.06;

      // Fade out
      if (progress > 0.6) {
        const fadeRatio = (1 - progress) / 0.4;
        ringMat.opacity = 0.85 * fadeRatio;
        crossMat.opacity = 0.9 * fadeRatio;
        textMat.opacity = 0.9 * fadeRatio;
      }

      if (progress < 1) {
        requestAnimationFrame(animateIndicator);
      } else {
        cleanUp();
      }
    };

    const cleanUp = () => {
      this.vfxGroup.remove(group);
      ringGeo.dispose();
      ringMat.dispose();
      crossGeo.dispose();
      crossMat.dispose();
      crossTex.dispose();
      textTex.dispose();
      textMat.dispose();
    };

    animateIndicator();
  }

  // --- RETICLE STATUS TEXTURE GENERATOR ---
  private generateReticleStatusTexture(
    status: 'in_range' | 'aligned_far' | 'misaligned' | 'npc',
    distance: number,
    weaponRange: number,
    color: string
  ): THREE.Texture {
    const distRound = Math.round(distance * 10) / 10;
    const key = `reticle_status_${status}_${distRound}_${weaponRange}_${color}`;
    const cached = this.getCachedSpriteTexture(key);
    if (cached) {
      return cached;
    }

    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 64;
    const ctx = canvas.getContext('2d')!;

    ctx.clearRect(0, 0, 256, 64);

    // Background pill badge
    ctx.fillStyle = 'rgba(8, 8, 12, 0.9)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.roundRect(8, 8, 240, 48, 24);
    ctx.fill();
    ctx.stroke();

    // Text & icon
    ctx.fillStyle = color;
    ctx.font = 'bold 15px "Plus Jakarta Sans", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    let text = '';
    if (status === 'npc') {
      text = `🛡️ NPC / ALIADO`;
    } else if (status === 'in_range') {
      text = `🎯 EN RANGO (${distRound} ${distRound === 1 ? 'casilla' : 'casillas'})`;
    } else if (status === 'aligned_far') {
      text = `📏 ALINEADO (${distRound} / Max ${weaponRange})`;
    } else {
      text = `⚠️ DESALINEADO (${distRound} en diagonal)`;
    }

    ctx.fillText(text, 128, 32);

    const texture = new THREE.CanvasTexture(canvas);
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;
    this.setCachedSpriteTexture(key, texture);
    return texture;
  }

  // --- SCREEN SHAKE & MISS DUST EFFECTS ---
  public triggerScreenShake(intensity = 0.35, durationMs = 250) {
    this.cameraManager.triggerShake(intensity, durationMs);
  }

  /**
   * Applies persistent ground damage (mejora 9): scorch decals + marks the
   * affected walkable tiles as scorched stone until the map reloads.
   */
  public applyGroundDamage(x: number, y: number, radius: number = 1): void {
    this.envGen.scorchTile(x, y, radius);
  }

  /**
   * Triggers a dynamic pulse ring on the ground reticle.
   * intensity: 0.0 = invisible, 1.0 = full bright expansion
   */
  public triggerReticlePulse(intensity: number = 0.8): void {
    if (!this.reticleInnerPulse) return;
    const mat = this.reticleInnerPulse.material as THREE.MeshBasicMaterial;
    const color = this.currentReticleColor;
    mat.color.setHex(color);
    mat.opacity = Math.min(0.75, intensity);
    this.reticleInnerPulse.scale.set(1, 1, 1);
  }

  public triggerCriticalHitShake(
    isPlayerDealing = true,
    intensity = 0.68,
    durationMs = 400,
    x?: number,
    y?: number
  ) {
    // 1. Camera Rotational Time Tilt & FOV Punch Shake
    const tiltRad = isPlayerDealing ? 0.065 : 0.085;
    const fovPunch = isPlayerDealing ? 3.8 : 4.5;
    this.cameraManager.triggerCriticalImpact(intensity, durationMs, tiltRad, fovPunch);

    // 2. Spawn 3D Critical Impact VFX if position provided
    if (x !== undefined && y !== undefined) {
      this.spawnCriticalImpactVfx(x, y, isPlayerDealing);
    }
  }

  public spawnCriticalImpactVfx(x: number, y: number, isPlayerDealing = true) {
    const shockColor = isPlayerDealing ? 0xa855f7 : 0xef4444; // Purple/Gold vs Crimson
    const particleColor = isPlayerDealing ? 0xfacc15 : 0xd97706;

    // Expanding shockwave ring
    const ringGeo = new THREE.RingGeometry(0.15, 0.45, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: shockColor,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.9,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = -Math.PI / 2;
    ringMesh.position.set(x, 0.05, y);
    this.vfxGroup.add(ringMesh);

    // Radial Sparks
    const particleCount = 18;
    const particles: Array<{
      mesh: THREE.Mesh;
      vx: number;
      vy: number;
      vz: number;
    }> = [];

    const sparkMat = new THREE.MeshBasicMaterial({
      color: particleColor,
      transparent: true,
      opacity: 1,
    });

    for (let i = 0; i < particleCount; i++) {
      const pGeo = new THREE.PlaneGeometry(0.12, 0.12);
      const pMesh = new THREE.Mesh(pGeo, sparkMat.clone());
      pMesh.rotation.x = -Math.PI / 2;
      pMesh.position.set(x, 0.2 + Math.random() * 0.3, y);

      const angle = (i / particleCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
      const speed = 0.08 + Math.random() * 0.08;
      particles.push({
        mesh: pMesh,
        vx: Math.cos(angle) * speed,
        vy: 0.04 + Math.random() * 0.06,
        vz: Math.sin(angle) * speed,
      });
      this.vfxGroup.add(pMesh);
    }

    const startTime = Date.now();
    const duration = 450;

    const animateImpact = () => {
      const elapsed = Date.now() - startTime;
      const progress = elapsed / duration;

      if (progress >= 1) {
        this.vfxGroup.remove(ringMesh);
        ringGeo.dispose();
        ringMat.dispose();

        particles.forEach((p) => {
          this.vfxGroup.remove(p.mesh);
          p.mesh.geometry.dispose();
          (p.mesh.material as THREE.Material).dispose();
        });
        return;
      }

      // Expand ring
      const scale = 1 + progress * 3.5;
      ringMesh.scale.set(scale, scale, 1);
      ringMat.opacity = 0.9 * (1 - progress);

      // Animate particles
      particles.forEach((p) => {
        p.mesh.position.x += p.vx;
        p.mesh.position.y += p.vy;
        p.mesh.position.z += p.vz;
        p.vy -= 0.002; // gravity
        (p.mesh.material as THREE.MeshBasicMaterial).opacity = 1 - progress;
      });

      requestAnimationFrame(animateImpact);
    };

    requestAnimationFrame(animateImpact);
  }

  public triggerMissEffects(x: number, y: number) {
    // 1. Camera screen shake
    this.triggerScreenShake(0.38, 260);

    // 2. Expanding dust ring on ground
    const ringGeo = new THREE.RingGeometry(0.1, 0.25, 24);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xcbd5e1,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.85,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.rotation.x = -Math.PI / 2;
    ringMesh.position.set(x, 0.03, y);
    this.vfxGroup.add(ringMesh);

    // 3. Smoke / Dust particle puff animation
    const particleCount = 12;
    const particles: Array<{
      mesh: THREE.Mesh;
      vx: number;
      vy: number;
      vz: number;
      initialOpacity: number;
    }> = [];

    const dustGeo = new THREE.SphereGeometry(0.14, 8, 8);

    for (let i = 0; i < particleCount; i++) {
      const angle = (i / particleCount) * Math.PI * 2 + Math.random() * 0.5;
      const speed = 0.018 + Math.random() * 0.025;
      const opacity = 0.65 + Math.random() * 0.3;

      const dustMat = new THREE.MeshBasicMaterial({
        color: Math.random() > 0.4 ? 0x94a3b8 : 0xe2e8f0,
        transparent: true,
        opacity,
      });

      const particleMesh = new THREE.Mesh(dustGeo, dustMat);
      particleMesh.position.set(
        x + (Math.random() - 0.5) * 0.25,
        0.1 + Math.random() * 0.2,
        y + (Math.random() - 0.5) * 0.25
      );

      const scale = 0.8 + Math.random() * 0.8;
      particleMesh.scale.set(scale, scale, scale);

      this.vfxGroup.add(particleMesh);

      particles.push({
        mesh: particleMesh,
        vx: Math.cos(angle) * speed,
        vy: 0.015 + Math.random() * 0.02,
        vz: Math.sin(angle) * speed,
        initialOpacity: opacity,
      });
    }

    const startTime = Date.now();
    const duration = 380;

    const animateMissVfx = () => {
      const elapsed = Date.now() - startTime;
      const progress = Math.min(1, elapsed / duration);
      const remainingRatio = 1 - progress;

      // Expand ground ring
      if (ringMesh) {
        const ringScale = 1 + progress * 3.2;
        ringMesh.scale.set(ringScale, ringScale, 1);
        ringMat.opacity = 0.85 * remainingRatio;
      }

      // Animate smoke particles
      particles.forEach((p) => {
        p.mesh.position.x += p.vx;
        p.mesh.position.y += p.vy;
        p.mesh.position.z += p.vz;

        p.vx *= 0.93;
        p.vz *= 0.93;

        const scaleProgress = 1 + progress * 1.1;
        p.mesh.scale.set(scaleProgress, scaleProgress, scaleProgress);

        (p.mesh.material as THREE.MeshBasicMaterial).opacity = p.initialOpacity * remainingRatio;
      });

      if (progress < 1) {
        requestAnimationFrame(animateMissVfx);
      } else {
        // Cleanup
        this.vfxGroup.remove(ringMesh);
        ringGeo.dispose();
        ringMat.dispose();

        particles.forEach((p) => {
          this.vfxGroup.remove(p.mesh);
          (p.mesh.material as THREE.Material).dispose();
        });
        dustGeo.dispose();
      }
    };

    animateMissVfx();
  }

  // --- RENDER LOOP ---
  private startLoop() {
    const animate = () => {
      if (this.isDestroyed) return;
      this.animationFrameId = requestAnimationFrame(animate);

      const now = performance.now();
      if (!this.lastFrameTime) {
        this.lastFrameTime = now;
      }
      const deltaTime = Math.min(0.05, (now - this.lastFrameTime) / 1000); // Clamp deltaTime to avoid giant jumps
      this.lastFrameTime = now;

      // FPS sampling (every ~500ms)
      this.perfStats.fpsAccum += deltaTime;
      this.perfStats.fpsFrames++;
      if (now - this.perfStats.lastFpsSample > 500) {
        // Frames counted over ~500ms → instantaneous FPS.
        this.perfStats.fps = this.perfStats.fpsFrames / this.perfStats.fpsAccum;
        this.perfStats.fpsFrames = 0;
        this.perfStats.fpsAccum = 0;
        this.perfStats.lastFpsSample = now;
      }

      // Animated world fluids (stylized water waves / lava pulse)
      this.envGen.update(deltaTime);

      // Actualizar pool de partículas VFX (60fps amigable: reutiliza meshes)
      if (this.vfxPool) {
        this.vfxPool.update(deltaTime);
      }

      // Distance culling + shadow LOD for instanced props/decor (mejora 4)
      if (this.currentPlayerPos) {
        this.envGen.updateCulling(this.currentPlayerPos.x, this.currentPlayerPos.y);
      }

      // Flickering torch lights
      if (this.playerLight) {
        this.playerLight.intensity = 1.1 + Math.sin(Date.now() * 0.01) * 0.15;
      }

      // Cámara (necesaria tanto dentro como fuera del hit freeze)
      const camQuat = this.cameraManager.getCamera().quaternion;

      // Hit freeze: pausa lógica de movimiento/IA pero sigue renderizando.
      // Cuando está activo, saltamos toda la lógica de juego y solo renderizamos.
      const isHitFrozen = Date.now() < this.hitFreezeUntil;

      if (!isHitFrozen) {
        // 1. Move Player Deterministically and Immediate Stride Animation
        if (this.currentPlayerPos) {
        if (!this.smoothPlayerPos) {
          this.smoothPlayerPos = { x: this.currentPlayerPos.x, y: this.currentPlayerPos.y };
          this.logicalPlayerPos.set(this.currentPlayerPos.x, this.currentPlayerPos.y);
          this.logicalCameraTarget.set(this.currentPlayerPos.x, 0.8, this.currentPlayerPos.y);
          this.logicalCameraPos.set(this.currentPlayerPos.x, 13.5, this.currentPlayerPos.y + 10.5);

          this.smoothCameraTarget.copy(this.logicalCameraTarget);
          this.camera.position.copy(this.logicalCameraPos);
          this.camera.lookAt(this.smoothCameraTarget);
        }

        // Compute input direction from keys or joystick
        let moveX = 0;
        let moveY = 0;
        if (this.joystickInput.lengthSq() > 0.0001) {
          moveX = this.joystickInput.x;
          moveY = this.joystickInput.y;
        } else {
          moveX = this.activeInput.x;
          moveY = this.activeInput.y;
        }

        const inputLength = Math.hypot(moveX, moveY);
        if (inputLength > 0.001) {
          let normX = moveX;
          let normY = moveY;
          if (inputLength > 1.0) {
            normX /= inputLength;
            normY /= inputLength;
          }

          // Compute continuous physical step with custom speed config
          const velocityX = normX * this.moveSpeed;
          const velocityY = normY * this.moveSpeed;

          const nextX = this.logicalPlayerPos.x + velocityX * deltaTime;
          const nextY = this.logicalPlayerPos.y + velocityY * deltaTime;

          // Slide-collision resolution (AABB walls + borders + NPCs + mobs)
          const resolved = this.resolvePlayerCollision(nextX, nextY);
          this.logicalPlayerPos.set(resolved.x, resolved.y);

          // Update facing immediately
          let facing: 'up' | 'down' | 'left' | 'right' = this.playerRenderParams?.facing || 'down';
          if (Math.abs(normX) > Math.abs(normY)) {
            facing = normX > 0 ? 'right' : 'left';
          } else if (normY !== 0) {
            facing = normY > 0 ? 'down' : 'up';
          }

          if (this.playerRenderParams) {
            if (this.playerRenderParams.facing !== facing) {
              this.playerRenderParams.facing = facing;
              this.playerNeedsTextureRefresh = true;
            }
          }

          // Sync integer coordinates back to React to trigger map transition & targeting
          const targetX = Math.round(this.logicalPlayerPos.x);
          const targetY = Math.round(this.logicalPlayerPos.y);
          if (targetX !== this.lastSyncedX || targetY !== this.lastSyncedY || facing !== this.lastSyncedFacing) {
            this.lastSyncedX = targetX;
            this.lastSyncedY = targetY;
            this.lastSyncedFacing = facing;
            if (this.onPlayerMoveContinuousCallback) {
              this.onPlayerMoveContinuousCallback(targetX, targetY, facing);
            }
          }
        }

        const prevPx = this.smoothPlayerPos.x;
        const prevPy = this.smoothPlayerPos.y;

        // Position directly (No movement lag/lerp!)
        this.smoothPlayerPos.x = this.logicalPlayerPos.x;
        this.smoothPlayerPos.y = this.logicalPlayerPos.y;

        const px = this.smoothPlayerPos.x;
        const py = this.smoothPlayerPos.y;

        // Calculate physical 3D distance moved THIS FRAME for sprite strides
        const pDistThisFrame = Math.hypot(px - prevPx, py - prevPy);

        let pAnimFrame = 0;
        if (pDistThisFrame > 0.001) {
          this.playerWalkDistance += pDistThisFrame;
          // Stride ratio: 1 tile (1.0 3D unit) = 1 complete 4-step walk cycle
          pAnimFrame = Math.floor(this.playerWalkDistance * 4.0) % 4;
        } else {
          pAnimFrame = 0;
        }

        if (this.playerRenderParams) {
          const bodyUrl = this.playerRenderParams.spriteUrl;
          const headUrl = this.playerRenderParams.headUrl;
          const facing = this.playerRenderParams.facing;
          const activeAction = this.getActivePlayerAction();

          if (!this.playerGroup) {
            const pScale = getEntityWorldScale('player');

            // Canvas-composited weapon+body+head on a single 256×256 texture
            const weaponUrl = this.playerRenderParams.weaponUrl;
            const compositeCanvas = this.renderPlayerComposite(bodyUrl, headUrl, facing, pAnimFrame, activeAction, weaponUrl);
            const compositeKey = `player_${bodyUrl}_${headUrl}_${weaponUrl || ''}_${facing}_${pAnimFrame}_${activeAction || 'walk'}_pp${this.pixelPerfectEnabled}`;
            const tex = new THREE.CanvasTexture(compositeCanvas);
            this.applySpriteTextureFiltering(tex);

            const mat = new THREE.SpriteMaterial({
              map: tex,
              alphaTest: this.pixelPerfectEnabled ? 0.5 : 0.05,
              transparent: true,
              depthWrite: true,
            });

            const playerSprite = new THREE.Sprite(mat);
            // Dimensionless LOCAL offset: the group scale multiplies child
            // positions, so this constant must be applied exactly once here.
            // Quad center at +0.4453 (local) → authored feet row lands at y=0,
            // same single-scale anchor as the instanced mob/NPC geometry.
            playerSprite.position.y = QUAD_CENTER_TO_FEET_UNIT;

            this.playerGroup = new THREE.Group();
            this.playerGroup.add(playerSprite);
            this.playerGroup.frustumCulled = true;
            this.entityGroup.add(this.playerGroup);
            this.playerGroup.scale.set(pScale, pScale, 1);
            this.playerLastAnimFrame = pAnimFrame;
            this.playerCompositeKey = compositeKey;
          } else if (pAnimFrame !== this.playerLastAnimFrame || this.playerNeedsTextureRefresh) {
            this.playerLastAnimFrame = pAnimFrame;
            this.playerNeedsTextureRefresh = false;

            // Re-composite weapon+body+head canvas with new frame/calibration
            const weaponUrl = this.playerRenderParams.weaponUrl;
            const compositeCanvas = this.renderPlayerComposite(bodyUrl, headUrl, facing, pAnimFrame, activeAction, weaponUrl);
            const compositeKey = `player_${bodyUrl}_${headUrl}_${weaponUrl || ''}_${facing}_${pAnimFrame}_${activeAction || 'walk'}_pp${this.pixelPerfectEnabled}`;
            const playerSprite = this.playerGroup.children[0] as THREE.Sprite | undefined;
            if (playerSprite?.material) {
              const oldTex = (playerSprite.material as THREE.SpriteMaterial).map;
              if (oldTex) oldTex.dispose();
              const tex = new THREE.CanvasTexture(compositeCanvas);
              this.applySpriteTextureFiltering(tex);
              (playerSprite.material as THREE.SpriteMaterial).map = tex;
              playerSprite.material.needsUpdate = true;
            }
            this.playerCompositeKey = compositeKey;
          }

          const renderPx = this.snapVal(px);
          const renderPy = this.snapVal(py);

          // Update Group position and scale (fixed world scale)
          const pScale = getEntityWorldScale('player');
          this.playerGroup.scale.set(pScale, pScale, 1);
          this.playerGroup.position.set(renderPx, 0, renderPy);
          this.playerGroup.quaternion.copy(this.camera.quaternion);

          if (this.playerLight) {
            this.playerLight.position.set(renderPx, 1.5, renderPy);
          }
          if (this.dirLight) {
            this.dirLight.position.set(renderPx + 15, 30, renderPy + 20);
            this.dirLight.target.position.set(renderPx, 0, renderPy);
            this.dirLight.target.updateMatrixWorld();
          }
          if (this.playerFacingIndicator) {
            this.playerFacingIndicator.position.set(renderPx, 0.02, renderPy);
          }

          // Responsive Camera Target Adaptation for Mobile Portrait vs Desktop Viewports
          const aspect = this.container.clientWidth / (this.container.clientHeight || 1);

          this.cameraManager.update(px, py, aspect, this.pixelPerfectEnabled, (val) => this.snapVal(val));

          // Update atmospheric particles around player
          this.updateAtmosphericParticles(px, py);

          if (this.showDebugBounds) {
            this.updateDebugWireframes(px, py);
          }
        }
      }

      // Reset instanced mob batch counts and shadow index
      this.instancingManager.beginFrame();

      // Pack Player Shadow into Instanced Shadow Mesh
      if (this.smoothPlayerPos && this.playerRenderParams) {
        const renderPx = this.snapVal(this.smoothPlayerPos.x);
        const renderPy = this.snapVal(this.smoothPlayerPos.y);
        this.instancingManager.packShadowInstance(renderPx, renderPy, SHADOW_RADIUS.player);
      }

      // 2. Smooth Mobs Position Lerp & Instanced Billboard Rendering
      this.currentActiveMobs.forEach((mob) => {
        const mobData = this.mobRenderParams.get(mob.instanceId);
        if (!mobData) return;

        let smoothMob = this.smoothMobPos.get(mob.instanceId);
        if (!smoothMob) {
          smoothMob = { x: mob.x, y: mob.y };
          this.smoothMobPos.set(mob.instanceId, smoothMob);
        }

        const prevMx = smoothMob.x;
        const prevMy = smoothMob.y;

        smoothMob.x += (mob.x - smoothMob.x) * 0.15;
        smoothMob.y += (mob.y - smoothMob.y) * 0.15;

        // Distance-based frustum culling: skip rendering mobs beyond view distance
        const cullDist = mobData.isBoss ? 16 : 12;
        if (this.currentPlayerPos) {
          const mobDistToPlayer = Math.hypot(smoothMob.x - this.currentPlayerPos.x, smoothMob.y - this.currentPlayerPos.y);
          if (mobDistToPlayer > cullDist) return;
        }

        const mobDistThisFrame = Math.hypot(smoothMob.x - prevMx, smoothMob.y - prevMy);
        let mobWalkDist = this.mobWalkDistances.get(mob.instanceId) || 0;
        let mobAnimFrame = 0;

        if (mobDistThisFrame > 0.001) {
          mobWalkDist += mobDistThisFrame;
          this.mobWalkDistances.set(mob.instanceId, mobWalkDist);
          mobAnimFrame = Math.floor(mobWalkDist * 4.0) % 4;
        } else {
          mobAnimFrame = 0;
        }

        // Create 4-frame atlas for batch instancing (cached per mob type + facing)
        const atlasCacheKey = `${mobData.spriteUrl || mobData.sprite}_${mobData.facing}`;
        let atlasTexture = this.atlasTextureCache.get(atlasCacheKey);
        if (!atlasTexture && mobData.spriteUrl) {
          const atlasCanvas = this.render4FrameAtlas(
            mobData.spriteUrl, mobData.glowColor, mobData.name, mobData.facing, false
          );
          atlasTexture = new THREE.CanvasTexture(atlasCanvas);
          this.applySpriteTextureFiltering(atlasTexture);
          this.atlasTextureCache.set(atlasCacheKey, atlasTexture);

          // Generate PBR textures for runtime-created atlas
          const pbrKey = `atlas_pbr_${atlasCacheKey}`;
          if (!this.atlasPBRCache.has(pbrKey)) {
            const pbr = this.pbrGenerator.generateAtlasPBRTextures(atlasCanvas, pbrKey);
            this.atlasPBRCache.set(pbrKey, pbr);
          }
        }

        // Use atlas PBR textures when available, fallback to individual frame PBR
        const atlasPBR = atlasTexture ? this.atlasPBRCache.get(`atlas_pbr_${atlasCacheKey}`) : undefined;
        const spriteTextures = atlasTexture
          ? {
              texture: atlasTexture,
              normalTexture: atlasPBR?.normalTexture,
              roughnessTexture: atlasPBR?.roughnessTexture,
              metalnessTexture: atlasPBR?.metalnessTexture,
              atlasFrames: 4,
            }
          : this.getOrCreateSpriteTextures(
              mobData.sprite, mobData.glowColor, mobData.name, false,
              mobData.spriteUrl, mobData.facing, mobAnimFrame
            );

        const isPixelMode = this.pixelPerfectEnabled;
        const isDebug = this.showDebugBounds;
        // Stable batch key: no animation frame, no debug flag — one batch per mob type
        const batchKey = atlasTexture
          ? `${mobData.batchBaseKey}_atlas_pp${isPixelMode}`
          : `${mobData.batchBaseKey}_${mobAnimFrame}_pp${isPixelMode}_dbg${isDebug}`;

        const renderMx = this.snapVal(smoothMob.x);
        const renderMy = this.snapVal(smoothMob.y);
        // Fixed world scale from the global sizing contract. No per-frame LOD
        // drift: distance culling + mipmapping handle far entities instead.
        const mScale = getEntityWorldScale(mobData.isBoss ? 'boss' : 'mob');

        // Returns false at batch capacity: skip instead of corrupting buffers.
        const packed = this.instancingManager.addMobInstance(
          batchKey,
          mob,
          renderMx,
          renderMy,
          mScale,
          camQuat,
          () => {
            if (atlasTexture) {
              // Create material with 4-frame atlas texture
              const atlasTextures = { ...spriteTextures, texture: atlasTexture, atlasFrames: 4 };
              return this.create2DSpriteMaterial(atlasTextures);
            }
            return this.create2DSpriteMaterial(spriteTextures);
          },
          (mat) => {
            if (this.mobsNeedTextureRefresh) {
              if (atlasTexture) {
                const atlasTextures = { ...spriteTextures, texture: atlasTexture, atlasFrames: 4 };
                this.update2DSpriteMaterial(mat, atlasTextures);
              } else {
                this.update2DSpriteMaterial(mat, spriteTextures);
              }
            }
          },
          mobAnimFrame
        );
        if (!packed) {
          this.warnBatchOverflow(batchKey);
        }

        this.instancingManager.packShadowInstance(renderMx, renderMy, mobData.isBoss ? SHADOW_RADIUS.boss : SHADOW_RADIUS.mob);

        this.updateMobHpBar(mob, renderMx, renderMy);
      });
      this.mobsNeedTextureRefresh = false;
    } // fin if (!isHitFrozen) — lógica de juego congelada durante hit freeze

    // 3. Update NPCs & Pack NPC Shadows (solo cuando no hay hit freeze)
    if (!isHitFrozen && this.currentMap) {
      this.npcSprites.forEach((mesh, npcId) => {
        const npc = this.currentMap!.npcs.find((n) => n.id === npcId);
        if (npc) {
          const scale = getEntityWorldScale('npc');
          mesh.scale.set(scale, scale, 1);
          mesh.quaternion.copy(camQuat);

          const renderNx = this.snapVal(npc.x);
          const renderNy = this.snapVal(npc.y);
          mesh.position.set(renderNx, 0, renderNy);

          this.instancingManager.packShadowInstance(renderNx, renderNy, SHADOW_RADIUS.npc);
        }
      });
    }

    // Update Instanced Mesh Counts and Matrices — SIEMPRE se ejecuta
    // (incluso durante hit freeze) para que el render no se congele.
    this.instancingManager.commitFrame();

      // Re-orient world-art billboards (Cainos props/plants) toward the camera
      this.envGen.updateBillboardOrientations(camQuat);

      // Ground Reticle Continuous Animation — slow, clean rotation
      if (this.groundReticleGroup && this.groundReticleGroup.visible) {
        if (this.reticleOuterRing) {
          this.reticleOuterRing.rotation.z += 0.008;
        }
        if (this.reticleInnerRing) {
          this.reticleInnerRing.rotation.z -= 0.012;
        }
        // Pulse ring: expands and fades on combat events
        if (this.reticleInnerPulse) {
          const pulseMat = this.reticleInnerPulse.material as THREE.MeshBasicMaterial;
          if (pulseMat.opacity > 0.001) {
            const s = this.reticleInnerPulse.scale.x + 0.04;
            this.reticleInnerPulse.scale.set(s, s, s);
            pulseMat.opacity *= 0.92;
          }
        }
      }

      this.postProcessingManager.render(this.renderer, this.scene, this.cameraManager.getCamera());

      if (!this.hasRenderedCurrentMap && this.currentMap) {
        this.hasRenderedCurrentMap = true;
        if (this.onMapRenderedCallback) {
          this.onMapRenderedCallback();
        }
      }
    };
    animate();
  }

  private resolvePlayerCollision(px: number, py: number): { x: number, y: number } {
    if (!this.currentMap) return { x: px, y: py };

    const radius = 0.35;

    // 1. Map boundaries
    px = Math.max(-0.5 + radius, Math.min(this.currentMap.width - 0.5 - radius, px));
    py = Math.max(-0.5 + radius, Math.min(this.currentMap.height - 0.5 - radius, py));

    // 2. Tile collisions (AABB vs Circle)
    const playerGridX = Math.round(px);
    const playerGridY = Math.round(py);

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = playerGridX + dx;
        const ty = playerGridY + dy;

        // Skip out of bounds tiles
        if (tx < 0 || tx >= this.currentMap.width || ty < 0 || ty >= this.currentMap.height) {
          continue;
        }

        const tileType = this.currentMap.tiles[ty]?.[tx] ?? 1;
        const isBlocking = (t: number) => [1, 2, 5, 6, 7].includes(t);
        if (isBlocking(tileType)) {
          // Solid tile center tx, ty
          const minX = tx - 0.5;
          const maxX = tx + 0.5;
          const minY = ty - 0.5;
          const maxY = ty + 0.5;

          // Closest point on AABB
          const cx = Math.max(minX, Math.min(px, maxX));
          const cy = Math.max(minY, Math.min(py, maxY));

          const diffX = px - cx;
          const diffY = py - cy;
          const dist = Math.sqrt(diffX * diffX + diffY * diffY);

          if (dist < radius) {
            const overlap = radius - dist;
            if (dist > 0.0001) {
              px += (diffX / dist) * overlap;
              py += (diffY / dist) * overlap;
            } else {
              const pushX = px - tx;
              const pushY = py - ty;
              const pushDist = Math.hypot(pushX, pushY);
              if (pushDist > 0.0001) {
                px += (pushX / pushDist) * overlap;
                py += (pushY / pushDist) * overlap;
              }
            }
          }
        }
      }
    }

    // 3. NPC collisions (Circle vs Circle)
    this.currentMap.npcs.forEach((npc) => {
      const dx = px - npc.x;
      const dy = py - npc.y;
      const dist = Math.hypot(dx, dy);
      const minDist = 0.70;
      if (dist < minDist) {
        const overlap = minDist - dist;
        const normalX = dist > 0.0001 ? dx / dist : 1;
        const normalY = dist > 0.0001 ? dy / dist : 0;
        px += normalX * overlap;
        py += normalY * overlap;
      }
    });

    // 4. Mob collisions (Circle vs Circle)
    this.currentActiveMobs.forEach((mob) => {
      const dx = px - mob.x;
      const dy = py - mob.y;
      const dist = Math.hypot(dx, dy);
      const isBoss = mob.isBoss;
      const minDist = isBoss ? 1.0 : 0.70;
      if (dist < minDist) {
        const overlap = minDist - dist;
        const normalX = dist > 0.0001 ? dx / dist : 1;
        const normalY = dist > 0.0001 ? dy / dist : 0;
        px += normalX * overlap;
        py += normalY * overlap;
      }
    });

    return { x: px, y: py };
  }

  private updateDebugWireframes(px: number, py: number): void {
    if (!this.showDebugBounds) return;

    this.clearDebugWireframes();

    // 1. Player 3D Sprite Quad Box (Green Wireframe)
    const playerScale = getEntityWorldScale('player');
    const quadYCenter = getFeetOffsetWorld('player');
    const quadGeo = new THREE.BoxGeometry(playerScale, playerScale, 0.05);
    const quadMat = new THREE.MeshBasicMaterial({ color: 0x22c55e, wireframe: true });
    const quadBox = new THREE.Mesh(quadGeo, quadMat);
    quadBox.position.set(px, quadYCenter, py);
    this.debugGroup.add(quadBox);
    this.debugWireframes.push(quadBox);

    // 2. Player Collision Box (Cyan Wireframe)
    const colGeo = new THREE.BoxGeometry(1.0, 2.0, 1.0);
    const colMat = new THREE.MeshBasicMaterial({ color: 0x06b6d4, wireframe: true });
    const colBox = new THREE.Mesh(colGeo, colMat);
    colBox.position.set(px, 1.0, py);
    this.debugGroup.add(colBox);
    this.debugWireframes.push(colBox);

    // 3. Player Head Top Marker (Yellow Pointer Sphere)
    const head3DY = canvasYToWorldY(50, 'player'); // canvas row 50 from top ≈ crown of head (192px above the feet line)
    const headGeo = new THREE.SphereGeometry(0.12, 8, 8);
    const headMat = new THREE.MeshBasicMaterial({ color: 0xeab308 });
    const headPoint = new THREE.Mesh(headGeo, headMat);
    headPoint.position.set(px, head3DY, py);
    this.debugGroup.add(headPoint);
    this.debugWireframes.push(headPoint);

    // 4. Mob Wireframes (Red & Orange Wireframes)
    this.currentActiveMobs.forEach((mob) => {
      const mobData = this.mobRenderParams.get(mob.instanceId);
      const isBoss = mobData?.isBoss;
      const mSize = getEntityWorldScale(isBoss ? 'boss' : 'mob');
      const mQuadYCenter = getFeetOffsetWorld(isBoss ? 'boss' : 'mob');

      const mQuadGeo = new THREE.BoxGeometry(mSize, mSize, 0.05);
      const mQuadMat = new THREE.MeshBasicMaterial({ color: 0xef4444, wireframe: true });
      const mQuadBox = new THREE.Mesh(mQuadGeo, mQuadMat);
      mQuadBox.position.set(this.snapVal(mob.x), mQuadYCenter, this.snapVal(mob.y));
      this.debugGroup.add(mQuadBox);
      this.debugWireframes.push(mQuadBox);

      const mColGeo = new THREE.BoxGeometry(isBoss ? 2.0 : 1.0, isBoss ? 3.0 : 1.8, isBoss ? 2.0 : 1.0);
      const mColMat = new THREE.MeshBasicMaterial({ color: 0xf97316, wireframe: true });
      const mColBox = new THREE.Mesh(mColGeo, mColMat);
      mColBox.position.set(this.snapVal(mob.x), isBoss ? 1.5 : 0.9, this.snapVal(mob.y));
      this.debugGroup.add(mColBox);
      this.debugWireframes.push(mColBox);
    });

    // 5. Camera Deadzone representation on the ground (Magenta Circle)
    const deadzoneRadius = this.getCameraDeadzoneUnits();
    const deadzoneGeo = new THREE.RingGeometry(deadzoneRadius - 0.03, deadzoneRadius + 0.03, 32);
    const deadzoneMat = new THREE.MeshBasicMaterial({ color: 0xec4899, side: THREE.DoubleSide });
    const deadzoneRing = new THREE.Mesh(deadzoneGeo, deadzoneMat);
    deadzoneRing.rotation.x = -Math.PI / 2;
    deadzoneRing.position.set(this.logicalCameraTarget.x, 0.02, this.logicalCameraTarget.z);
    this.debugGroup.add(deadzoneRing);
    this.debugWireframes.push(deadzoneRing);
  }

  // --- LOOT ANIMATION WITH PARTICLE TRAIL ---
  public spawnLootAnimation(
    mobX: number,
    mobY: number,
    itemIcon: string,
    onArrive: () => void
  ) {
    if (this.isDestroyed) return;

    // 1. Create a 2D Canvas to draw the item icon as a glowing sphere
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;

    // Draw glowing gold/amber backdrop circle
    const grad = ctx.createRadialGradient(64, 64, 10, 64, 64, 60);
    grad.addColorStop(0, 'rgba(255, 230, 100, 1)');
    grad.addColorStop(0.4, 'rgba(245, 158, 11, 0.95)');
    grad.addColorStop(1, 'rgba(251, 191, 36, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(64, 64, 60, 0, Math.PI * 2);
    ctx.fill();

    // Draw the emoji icon in the middle
    ctx.font = '64px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(itemIcon, 64, 64);

    const texture = new THREE.CanvasTexture(canvas);
    texture.generateMipmaps = false;
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearFilter;

    const material = new THREE.SpriteMaterial({
      map: texture,
      transparent: true,
      opacity: 1,
      depthWrite: false,
    });

    const sprite = new THREE.Sprite(material);
    // Position slightly offset from the exact tile to give a random hop velocity
    const randomAngle = Math.random() * Math.PI * 2;
    const spreadDistance = 0.2 + Math.random() * 0.3;
    const startX = mobX + Math.cos(randomAngle) * spreadDistance;
    const startZ = mobY + Math.sin(randomAngle) * spreadDistance;
    const startY = 0.25;

    sprite.position.set(startX, startY, startZ);
    sprite.scale.set(0.65, 0.65, 1);
    this.vfxGroup.add(sprite);

    // Track state variables for flight logic
    const startTime = Date.now();
    const hopDuration = 600; // Duration of initial jump arc (0.6s)
    const flyDuration = 800; // Time spent flying to player (0.8s)
    let reachedPlayer = false;

    // Reuse a single geometry for particles to keep memory super clean
    const pGeo = new THREE.SphereGeometry(0.05, 4, 4);

    // We'll create a local particles array to update trails
    const trailParticles: Array<{
      mesh: THREE.Mesh;
      age: number;
      maxAge: number;
      vel: THREE.Vector3;
    }> = [];

    // Helper to spawn a trail particle
    const spawnTrailParticle = (pos: THREE.Vector3) => {
      const pColor = new THREE.Color(Math.random() > 0.45 ? 0xf59e0b : 0xfef08a);
      const pMat = new THREE.MeshBasicMaterial({
        color: pColor,
        transparent: true,
        opacity: 0.95,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const pMesh = new THREE.Mesh(pGeo, pMat);
      
      const pVel = new THREE.Vector3(
        (Math.random() - 0.5) * 0.25,
        (Math.random() - 0.2) * 0.2,
        (Math.random() - 0.5) * 0.25
      );

      pMesh.position.copy(pos);
      // Add random slight variation in particle starting scale
      const rScale = 0.7 + Math.random() * 0.6;
      pMesh.scale.set(rScale, rScale, rScale);

      this.vfxGroup.add(pMesh);

      trailParticles.push({
        mesh: pMesh,
        age: 0,
        maxAge: 15 + Math.floor(Math.random() * 12),
        vel: pVel,
      });
    };

    const animateLoot = () => {
      if (this.isDestroyed || reachedPlayer) {
        cleanUpAll();
        return;
      }

      const now = Date.now();
      const elapsed = now - startTime;

      let currentPos = new THREE.Vector3().copy(sprite.position);

      // Phase 1: Bounce Hop (parabolic arc)
      if (elapsed < hopDuration) {
        const t = elapsed / hopDuration;
        const currentHeight = startY + Math.sin(t * Math.PI) * 1.35; // hop height
        sprite.position.x = startX;
        sprite.position.z = startZ;
        sprite.position.y = currentHeight;
        currentPos.copy(sprite.position);

        const s = 0.65 + Math.sin(t * Math.PI) * 0.15;
        sprite.scale.set(s, s, 1);
        
        if (Math.random() > 0.4) {
          spawnTrailParticle(currentPos);
        }
      }
      // Phase 2: Magnetized Flight towards player
      else {
        const flyElapsed = elapsed - hopDuration;
        const t = Math.min(1, flyElapsed / flyDuration);

        // Fetch player's current smooth position
        let pX = startX;
        let pY = startZ;
        if (this.currentPlayerPos) {
          pX = this.currentPlayerPos.x;
          pY = this.currentPlayerPos.y;
        }

        const targetX = pX;
        const targetZ = pY;
        const targetY = 0.75; // chest level

        // Starting peak of Phase 1 height
        const startPeakY = startY + Math.sin(1.0 * Math.PI) * 1.35;

        // Accelerate as it gets closer
        const easeT = Math.pow(t, 2.5);
        
        sprite.position.x = THREE.MathUtils.lerp(startX, targetX, easeT);
        sprite.position.z = THREE.MathUtils.lerp(startZ, targetZ, easeT);
        sprite.position.y = THREE.MathUtils.lerp(startPeakY, targetY, easeT);
        
        const s = 0.65 * (1 - easeT * 0.5);
        sprite.scale.set(s, s, 1);

        currentPos.copy(sprite.position);

        // Spawn multiple trail particles during active fly
        for (let i = 0; i < 2; i++) {
          spawnTrailParticle(currentPos);
        }

        if (t >= 1) {
          reachedPlayer = true;
          onArrive();
        }
      }

      // Update and fade trail particles
      for (let i = trailParticles.length - 1; i >= 0; i--) {
        const p = trailParticles[i];
        p.age += 1;
        
        p.mesh.position.addScaledVector(p.vel, 0.05);
        p.vel.y -= 0.003; // mild gravity drop

        const mat = p.mesh.material as THREE.MeshBasicMaterial;
        const lifeRatio = 1 - p.age / p.maxAge;
        mat.opacity = lifeRatio * 0.95;
        p.mesh.scale.setScalar(lifeRatio * (p.mesh.scale.x || 1.0));

        if (p.age >= p.maxAge) {
          this.vfxGroup.remove(p.mesh);
          mat.dispose();
          trailParticles.splice(i, 1);
        }
      }

      requestAnimationFrame(animateLoot);
    };

    const cleanUpAll = () => {
      this.vfxGroup.remove(sprite);
      texture.dispose();
      material.dispose();
      
      // Clean remaining particles
      trailParticles.forEach((p) => {
        this.vfxGroup.remove(p.mesh);
        (p.mesh.material as THREE.Material).dispose();
      });
      trailParticles.length = 0;
      pGeo.dispose();
    };

    animateLoot();
  }

  // --- SHADER PASS CONTROLS ---
  public getPixelShaderConfig(): PixelShaderConfig {
    return this.postProcessingManager.getConfig();
  }

  public updatePixelShaderConfig(cfg: Partial<PixelShaderConfig>): void {
    this.postProcessingManager.updateConfig(cfg);
  }

  public applyPixelShaderPreset(mode: ShaderPresetMode): void {
    this.postProcessingManager.applyPreset(mode);
  }

  // --- PERFORMANCE PROFILE SNAPSHOT ---
  public getPerfStats(): object {
    return {
      fps: Math.round(this.perfStats.fps * 10) / 10,
      spriteTextureMisses: this.perfStats.spriteTextureMisses,
      hpBarUpdates: this.perfStats.hpBarUpdates,
      spriteTextureCacheSize: this.spriteTextureCache.size,
    };
  }

  public resetPerfStats(): void {
    this.perfStats.spriteTextureMisses = 0;
    this.perfStats.pbrTextureMisses = 0;
    this.perfStats.hpBarUpdates = 0;
    // Restart the FPS sampling window so the next stat is representative.
    this.perfStats.fpsFrames = 0;
    this.perfStats.fpsAccum = 0;
    this.perfStats.fps = 0;
    this.perfStats.lastFpsSample = 0;
    this.lastFrameTime = 0;
  }

  public destroy() {
    this.isDestroyed = true;
    activeRenderers.delete(this);
    if (this.postProcessingManager) {
      this.postProcessingManager.dispose();
    }
    if (this.instancingManager) {
      this.instancingManager.dispose();
    }

    // Release all remaining GPU resources in every group (R7) — no leaks on unmount/hot-reload.
    this.disposeGroupChildren(this.tileGroup);
    this.disposeGroupChildren(this.entityGroup);
    this.disposeGroupChildren(this.vfxGroup);
    this.disposeGroupChildren(this.telegraphGroup);
    this.telegraphPool.forEach(m => { m.geometry.dispose(); (m.material as THREE.Material).dispose(); });
    this.telegraphPool = [];
    this.telegraphArriviste.forEach(m => { m.geometry.dispose(); (m.material as THREE.Material).dispose(); });
    this.telegraphArriviste = [];
    this.disposeGroupChildren(this.lightGroup);
    this.disposeGroupChildren(this.debugGroup);

    this.mobHpBarSprites.clear();
    this.mobHpBarTextures.clear();
    this.spriteTextureCache.forEach((tex) => tex.dispose());
    this.spriteTextureCache.clear();
    this.atlasTextureCache.forEach((tex) => tex.dispose());
    this.atlasTextureCache.clear();
    this.atlasPBRCache.forEach((pbr) => {
      pbr.normalTexture.dispose();
      pbr.roughnessTexture.dispose();
      pbr.metalnessTexture.dispose();
    });
    this.atlasPBRCache.clear();
    this.pbrGenerator.clearCaches();
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
    }
    if (this.boundKeyDown) {
      window.removeEventListener('keydown', this.boundKeyDown);
    }
    if (this.boundKeyUp) {
      window.removeEventListener('keyup', this.boundKeyUp);
    }
    this.renderer.dispose();
    if (this.renderer.domElement && this.renderer.domElement.parentElement) {
      this.renderer.domElement.parentElement.removeChild(this.renderer.domElement);
    }
  }
}

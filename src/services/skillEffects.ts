/**
 * SkillEffects — efectos de poder (VFX) por tipo de arma / habilidad.
 *
 * Diseño para 60fps en móviles de gama baja:
 *  - Todas las partículas usan el VfxPool (geometría compartida, max 64 activas).
 *  - Máximo ~12 partículas por efecto; si se lanzan varios a la vez, el pool
 *    reutiliza las más viejas.
 *  - Sin geometría compleja: planos, arcos y anillos simples.
 *  - TTL corto (300–700 ms) para que las partículas reciclen rápido.
 *  - Colores por tema de habilidad (fuego, hielo, rayo, sombra, santo).
 *
 * Las funciones son puras en cuanto a parámetros; el lado impuro (añadir a la
 * escena) se delega en VfxPool.acquire() que ya maneja el group.
 */
import type { TilePos } from './targeting';
import { VfxPool } from './vfxPool';

/** Colores por elemento (hex). */
export const ELEMENT_COLORS: Record<string, number> = {
  fire: 0xf59e0b,   // amber
  ice: 0x38bdf8,    // sky
  lightning: 0x22d3ee, // cyan
  shadow: 0x4c1d95, // purple
  holy: 0xfcd34d,   // yellow
  physical: 0xef4444, // red
  poison: 0x10b981, // emerald
};

export interface SkillVfxOptions {
  x: number;
  y: number;
  z?: number;
  element?: keyof typeof ELEMENT_COLORS;
  intensity?: number; // 0..1, afecta tamaño y velocidad
  /** Si el pool no está disponible, no hace nada. */
  pool?: VfxPool | null;
}

/** Golpe físico estándar (corte/golpe): anillo + chispas radiales bajas. */
export function spawnPhysicalHit(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.physical;
  const count = Math.max(4, Math.round(8 * intensity));

  // Anillo de impacto en el suelo
  pool.acquire({ x, y: 0.04, z, color: 0xef4444, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 350, fadeOut: true });

  // Chispas radiales
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const speed = (0.04 + Math.random() * 0.06) * intensity;
    pool.acquire({
      x, y: 0.2, z,
      color,
      vx: Math.cos(angle) * speed,
      vy: 0.05 + Math.random() * 0.05,
      vz: Math.sin(angle) * speed,
      gravity: 6,
      ttlMs: 300 + Math.random() * 200,
      fadeOut: true,
    });
  }
}

/** Estocada crítica (picaro/daga): anillo púrpura + destello central. */
export function spawnStabCrit(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.shadow;
  const count = Math.max(4, Math.round(10 * intensity));

  pool.acquire({ x, y: 0.05, z, color: 0xa855f7, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 400, fadeOut: true });

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const speed = (0.06 + Math.random() * 0.08) * intensity;
    pool.acquire({
      x, y: 0.25, z,
      color: 0xfacc15,
      vx: Math.cos(angle) * speed,
      vy: 0.08 + Math.random() * 0.06,
      vz: Math.sin(angle) * speed,
      gravity: 8,
      ttlMs: 350 + Math.random() * 150,
      fadeOut: true,
    });
  }
}

/** Disparo de arco: estela corta + impacto en el objetivo. */
export function spawnArrowShot(opts: SkillVfxOptions & { targetX: number; targetY: number }) {
  const { pool, x, y, z = 0, targetX, targetY, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.physical;

  // Estela de vuelo (pocos segmentos, bajo costo)
  const steps = 3;
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const px = x + (targetX - x) * t;
    const py = y + (targetY - y) * t;
    pool.acquire({
      x: px, y: 0.3, z,
      color: 0xffffff,
      vx: 0, vy: 0, vz: 0, gravity: 0,
      ttlMs: 150,
      fadeOut: true,
    });
  }

  // Impacto en el objetivo
  pool.acquire({ x: targetX, y: 0.04, z: targetY, color: 0xef4444, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 300, fadeOut: true });
}

/** Bola de fuego: anillo ámbar + partículas que suben y explotan. */
export function spawnFireball(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.fire;
  const count = Math.max(4, Math.round(10 * intensity));

  pool.acquire({ x, y: 0.05, z, color: 0xf59e0b, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 450, fadeOut: true });

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const speed = (0.05 + Math.random() * 0.07) * intensity;
    pool.acquire({
      x, y: 0.3, z,
      color: 0xf97316,
      vx: Math.cos(angle) * speed,
      vy: 0.06 + Math.random() * 0.06,
      vz: Math.sin(angle) * speed,
      gravity: 4,
      ttlMs: 500 + Math.random() * 200,
      fadeOut: true,
    });
  }
}

/** Explosión de hielo: anillo celeste + partículas que caen lento. */
export function spawnIceExplosion(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.ice;
  const count = Math.max(4, Math.round(8 * intensity));

  pool.acquire({ x, y: 0.04, z, color: 0x38bdf8, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 500, fadeOut: true });

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const speed = (0.03 + Math.random() * 0.04) * intensity;
    pool.acquire({
      x, y: 0.2, z,
      color: 0xbfdbfe,
      vx: Math.cos(angle) * speed,
      vy: -0.02 + Math.random() * 0.02,
      vz: Math.sin(angle) * speed,
      gravity: 1,
      ttlMs: 600 + Math.random() * 200,
      fadeOut: true,
    });
  }
}

/** Rayo: destello central + chispas que salen hacia arriba. */
export function spawnLightning(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.lightning;
  const count = Math.max(4, Math.round(10 * intensity));

  pool.acquire({ x, y: 0.1, z, color: 0x22d3ee, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 200, fadeOut: true });

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const speed = (0.08 + Math.random() * 0.1) * intensity;
    pool.acquire({
      x, y: 0.3, z,
      color: 0x67e8f9,
      vx: Math.cos(angle) * speed * 0.5,
      vy: 0.12 + Math.random() * 0.08,
      vz: Math.sin(angle) * speed * 0.5,
      gravity: 2,
      ttlMs: 400 + Math.random() * 150,
      fadeOut: true,
    });
  }
}

/** Veneno / nube tóxica: partículas verdes que flotan y se dispersan. */
export function spawnPoisonCloud(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.poison;
  const count = Math.max(4, Math.round(10 * intensity));

  for (let i = 0; i < count; i++) {
    pool.acquire({
      x: x + (Math.random() - 0.5) * 0.6,
      y: 0.15 + Math.random() * 0.3,
      z: z + (Math.random() - 0.5) * 0.6,
      color: 0x10b981,
      vx: (Math.random() - 0.5) * 0.02 * intensity,
      vy: 0.01 + Math.random() * 0.02,
      vz: (Math.random() - 0.5) * 0.02 * intensity,
      gravity: 0,
      ttlMs: 700 + Math.random() * 300,
      fadeOut: true,
    });
  }
}

/** Sombra oscura: anillo negro + partículas que se hunden. */
export function spawnShadowWave(opts: SkillVfxOptions) {
  const { pool, x, y, z = 0, intensity = 1 } = opts;
  if (!pool) return;
  const color = ELEMENT_COLORS.shadow;
  const count = Math.max(4, Math.round(8 * intensity));

  pool.acquire({ x, y: 0.03, z, color: 0x4c1d95, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs: 500, fadeOut: true });

  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2;
    const speed = (0.04 + Math.random() * 0.05) * intensity;
    pool.acquire({
      x, y: 0.2, z,
      color: 0x6d28d9,
      vx: Math.cos(angle) * speed,
      vy: -0.03 - Math.random() * 0.03,
      vz: Math.sin(angle) * speed,
      gravity: 3,
      ttlMs: 450 + Math.random() * 150,
      fadeOut: true,
    });
  }
}

/**
 * Mapeo de tipo de ataque/arma → función VFX.
 * Permite llamar desde App.tsx sin conocer la implementación.
 */
export function playAttackVfx(
  pool: VfxPool | null,
  attackType: 'melee' | 'ranged' | 'unarmed' | 'magic' | 'stab',
  element: keyof typeof ELEMENT_COLORS | null,
  x: number,
  y: number,
  targetX?: number,
  targetY?: number,
  intensity = 1
) {
  if (!pool) return;
  const el = element ?? 'physical';

  switch (attackType) {
    case 'stab':
      spawnStabCrit({ pool, x, y, intensity });
      break;
    case 'ranged':
      if (targetX !== undefined && targetY !== undefined) {
        spawnArrowShot({ pool, x, y, targetX, targetY, intensity });
      } else {
        spawnPhysicalHit({ pool, x, y, element: el as keyof typeof ELEMENT_COLORS, intensity });
      }
      break;
    case 'magic':
      // Por defecto fuego si no se especifica elemento
      if (el === 'fire') spawnFireball({ pool, x, y, intensity });
      else if (el === 'ice') spawnIceExplosion({ pool, x, y, intensity });
      else if (el === 'lightning') spawnLightning({ pool, x, y, intensity });
      else if (el === 'shadow') spawnShadowWave({ pool, x, y, intensity });
      else if (el === 'poison') spawnPoisonCloud({ pool, x, y, intensity });
      else spawnPhysicalHit({ pool, x, y, element: el, intensity });
      break;
    case 'unarmed':
    case 'melee':
    default:
      spawnPhysicalHit({ pool, x, y, element: el as keyof typeof ELEMENT_COLORS, intensity });
      break;
  }
}

/**
 * Efecto de suelo persistente (decal ligero) — usado para marcas de batalla.
 * Crea un plano fino en el suelo que se desvanece tras ttlMs.
 */
export function spawnGroundMark(
  pool: VfxPool | null,
  x: number,
  y: number,
  color: number,
  ttlMs = 1500
) {
  if (!pool) return;
  pool.acquire({ x, y: 0.02, z: y, color, vx: 0, vy: 0, vz: 0, gravity: 0, ttlMs, fadeOut: true });
}

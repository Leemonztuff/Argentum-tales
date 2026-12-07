/**
 * VFX Particle Pool — optimización para 60fps en móviles de gama baja.
 *
 * En lugar de crear/destruir THREE.Mesh por cada partícula (costoso en GC
 * y en subidas de geometría a la GPU), mantenemos un pool de meshes planos
 * pre-creados que se reutilizan. Máximo 64 partículas activas simultáneas;
 * si se pide más, se reutilizan las más viejas.
 *
 * Uso típico:
 *   const p = pool.acquire(color, x, y, z);
 *   pool.release(p);  // o deja que expire por tiempo
 */
import * as THREE from 'three';

const MAX_PARTICLES = 64;
const PARTICLE_SIZE = 0.14;

export interface PooledParticle {
  mesh: THREE.Mesh;
  /** Vida restante en ms. <= 0 significa libre para reutilizar. */
  ttlMs: number;
  vx: number;
  vy: number;
  vz: number;
  gravity: number;
  fadeOut: boolean;
  onExpire?: () => void;
}

export class VfxPool {
  private pool: PooledParticle[] = [];
  private active: Set<PooledParticle> = new Set();
  private geometry: THREE.PlaneGeometry;
  private group: THREE.Group | null = null;

  constructor(private scene: THREE.Scene) {
    // Geometría compartida: un solo plano para todas las partículas.
    this.geometry = new THREE.PlaneGeometry(PARTICLE_SIZE, PARTICLE_SIZE);
    this.geometry.rotateX(-Math.PI / 2); // tumbado al suelo

    // Pre-calcular 64 materiales distintos por color? No: usamos un material
    // base y clonamos con color distinto al adquirir. El clon es barato.
  }

  public setGroup(group: THREE.Group) {
    this.group = group;
  }

  /**
   * Adquiere una partícula del pool. Si no hay libre, reutiliza la más vieja.
   */
  public acquire({
    x = 0,
    y = 0.1,
    z = 0,
    color = 0xffffff,
    vx = 0,
    vy = 0,
    vz = 0,
    gravity = 0,
    ttlMs = 500,
    fadeOut = true,
    onExpire,
  }: {
    x?: number;
    y?: number;
    z?: number;
    color?: number;
    vx?: number;
    vy?: number;
    vz?: number;
    gravity?: number;
    ttlMs?: number;
    fadeOut?: boolean;
    onExpire?: () => void;
  } = {}): PooledParticle {
    let p: PooledParticle | null = null;

    // Buscar libre
    for (const cand of this.pool) {
      if (!this.active.has(cand)) {
        p = cand;
        break;
      }
    }

    // Si no hay libre, robar la más vieja (menor ttl restante)
    if (!p && this.pool.length >= MAX_PARTICLES) {
      let oldest: PooledParticle | null = null;
      let oldestTtl = Infinity;
      for (const cand of this.active) {
        if (cand.ttlMs < oldestTtl) {
          oldestTtl = cand.ttlMs;
          oldest = cand;
        }
      }
      if (oldest) {
        p = oldest;
        this.release(oldest);
      }
    }

    // Crear nueva si hace falta
    if (!p) {
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this.geometry, mat);
      mesh.position.set(x, y, z);
      p = { mesh, ttlMs, vx, vy, vz, gravity, fadeOut, onExpire };
      this.pool.push(p);
      if (this.group) this.group.add(mesh);
    }

    // Configurar y activar
    const material = p.mesh.material as THREE.MeshBasicMaterial;
    material.color.setHex(color);
    material.opacity = 1;
    p.mesh.position.set(x, y, z);
    p.mesh.scale.set(1, 1, 1);
    p.mesh.visible = true;
    p.ttlMs = ttlMs;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.gravity = gravity;
    p.fadeOut = fadeOut;
    p.onExpire = onExpire ?? undefined;
    this.active.add(p);

    return p;
  }

  public release(p: PooledParticle) {
    if (!this.active.has(p)) return;
    this.active.delete(p);
    p.mesh.visible = false;
    if (p.onExpire) {
      const cb = p.onExpire;
      p.onExpire = undefined;
      cb();
    }
  }

  /**
   * Actualizar todas las partículas activas. Llamar cada frame (o cada
   * N frames en móviles de gama baja). Devuelve true si hay algo activo.
   */
  public update(dtSec: number): boolean {
    let anyActive = false;
    const dtMs = dtSec * 1000;

    for (const p of this.active) {
      p.ttlMs -= dtMs;
      if (p.ttlMs <= 0) {
        this.release(p);
        continue;
      }

      anyActive = true;

      const mesh = p.mesh;
      mesh.position.x += p.vx * dtSec;
      mesh.position.y += p.vy * dtSec;
      mesh.position.z += p.vz * dtSec;
      p.vy -= p.gravity * dtSec;

      const material = mesh.material as THREE.MeshBasicMaterial;
      if (p.fadeOut) {
        const progress = 1 - p.ttlMs / 500; // asumimos ttl base 500 para fade
        material.opacity = Math.max(0, 1 - progress);
      }
      mesh.scale.setScalar(1 + 0.5 * (1 - p.ttlMs / 500));
    }

    return anyActive;
  }

  public dispose() {
    for (const p of this.pool) {
      if (this.group) this.group.remove(p.mesh);
      p.mesh.geometry.dispose();
      (p.mesh.material as THREE.Material).dispose();
    }
    this.pool = [];
    this.active.clear();
    this.geometry.dispose();
  }
}

/**
 * Instancia singleton opcional para uso global desde App/Game3DRenderer.
 * Se inicializa con la escena en Game3DRenderer.init().
 */
export let globalVfxPool: VfxPool | null = null;

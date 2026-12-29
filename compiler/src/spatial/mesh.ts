/** Mesh integrity for Spatial v1. The mesh must never be broken. */
import type { SpatialCompileContext, SpatialModel, SpatialPart, SpatialValue } from './index.js';

export type SpatialVec3 = readonly [number, number, number];
export interface SpatialMesh {
  vertices: readonly SpatialVec3[];
  faces: readonly (readonly number[])[];
}
export interface SpatialMeshReport {
  vertices: number;
  faces: number;
  boundaryEdges: number;
  components: number;
  closed: boolean;
}
export class SpatialMeshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpatialMeshError';
  }
}

const AREA_EPS = 1e-12;
function fail(message: string): never {
  throw new SpatialMeshError(`never mesh.broken: ${message}`);
}
const edgeKey = (a: number, b: number): string => a < b ? `${a}:${b}` : `${b}:${a}`;
const faceKey = (face: readonly number[]): string => [...face].sort((x, y) => x - y).join(':');

function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readMesh(value: unknown, label: string): SpatialMesh {
  if (!object(value) || !Array.isArray(value.vertices) || !Array.isArray(value.faces)) fail(`${label} mesh must have vertices and faces`);
  const rawVertices = value.vertices;
  const rawFaces = value.faces;
  const vertices: SpatialVec3[] = [];
  for (let i = 0; i < rawVertices.length; i++) {
    const p = rawVertices[i];
    if (!Array.isArray(p) || p.length !== 3 || p.some(n => typeof n !== 'number' || !Number.isFinite(n))) {
      fail(`${label} vertex ${i} is not a finite XYZ triple`);
    }
    vertices.push([p[0] as number, p[1] as number, p[2] as number]);
  }
  const faces: number[][] = [];
  for (let i = 0; i < rawFaces.length; i++) {
    const face = rawFaces[i];
    if (!Array.isArray(face) || face.length < 3 || face.some(n => !Number.isInteger(n))) fail(`${label} face ${i} is not an index loop`);
    faces.push(face as number[]);
  }
  if (!vertices.length || !faces.length) fail(`${label} mesh is empty`);
  return { vertices, faces };
}

function area(a: SpatialVec3, b: SpatialVec3, c: SpatialVec3): number {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const acx = c[0] - a[0], acy = c[1] - a[1], acz = c[2] - a[2];
  const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
  return Math.hypot(cx, cy, cz) / 2;
}

function inspect(mesh: SpatialMesh, label: string): SpatialMeshReport & { boundary: Set<string>; parent: number[] } {
  const { vertices, faces } = mesh;
  const used = new Uint8Array(vertices.length);
  const edgeFaces = new Map<string, number>();
  const parent = vertices.map((_, i) => i);
  const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]));
  const union = (a: number, b: number) => { const pa = find(a), pb = find(b); if (pa !== pb) parent[pa] = pb; };
  for (let fi = 0; fi < faces.length; fi++) {
    const face = faces[fi];
    const seen = new Set<number>();
    for (const index of face) {
      if (index < 0 || index >= vertices.length) fail(`${label} face ${fi} references missing vertex ${index}`);
      if (seen.has(index)) fail(`${label} face ${fi} repeats vertex ${index}`);
      seen.add(index);
      used[index] = 1;
    }
    let faceArea = 0;
    for (let i = 1; i < face.length - 1; i++) faceArea += area(vertices[face[0]], vertices[face[i]], vertices[face[i + 1]]);
    if (!(faceArea > AREA_EPS)) fail(`${label} face ${fi} is degenerate`);
    for (let i = 0; i < face.length; i++) {
      const a = face[i], b = face[(i + 1) % face.length];
      const key = edgeKey(a, b);
      const count = (edgeFaces.get(key) ?? 0) + 1;
      if (count > 2) fail(`${label} has a non-manifold edge ${key}`);
      edgeFaces.set(key, count);
      union(a, b);
    }
  }
  const boundary = new Set<string>();
  for (const [key, count] of edgeFaces) if (count === 1) boundary.add(key);
  const roots = new Set<number>();
  for (let i = 0; i < vertices.length; i++) if (used[i]) roots.add(find(i));
  return {
    vertices: vertices.length, faces: faces.length, boundaryEdges: boundary.size,
    components: roots.size, closed: boundary.size === 0, boundary, parent,
  };
}

/** Fail closed unless `after` is an intact mesh relative to `before`. Omit `after` to check one mesh. */
export function validateMeshIntegrity(before: unknown, after: unknown = before): SpatialMeshReport {
  const source = readMesh(before, 'source');
  const result = readMesh(after, after === before ? 'source' : 'result');
  const src = inspect(source, 'source');
  const out = inspect(result, 'result');
  if (after !== before) {
    const beforeFaces = new Set(source.faces.map(faceKey));
    const afterFaces = new Set(result.faces.map(faceKey));
    if (source.vertices.length === result.vertices.length) {
      for (const key of beforeFaces) if (!afterFaces.has(key)) fail(`result removed source face ${key}`);
      for (const key of out.boundary) if (!src.boundary.has(key)) fail(`result has a new open boundary edge ${key}`);
    } else {
      if (result.faces.length < source.faces.length) fail('result removed faces relative to the source topology');
      if (out.components > src.components) fail('result has detached pieces that were connected in the source');
      if (src.closed && !out.closed) fail('result opened a hole in a closed source mesh');
      if (out.boundaryEdges > src.boundaryEdges) fail('result has more open boundary edges than the source');
    }
  }
  return { vertices: out.vertices, faces: out.faces, boundaryEdges: out.boundaryEdges, components: out.components, closed: out.closed };
}

const TAU = Math.PI * 2;
function numeric(part: SpatialPart, key: string): number {
  const v = part.args[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`part ${part.id} is missing numeric ${key}`);
  return v as number;
}
function ringPoint(radiusX: number, radiusY: number, angle: number, z: number): SpatialVec3 {
  return [radiusX * Math.cos(angle), radiusY * Math.sin(angle), z];
}
function stitch(rings: SpatialVec3[][], cap = false): SpatialMesh {
  const n = rings[0].length;
  const vertices = rings.flat();
  const faces: number[][] = [];
  for (let row = 0; row < rings.length - 1; row++) {
    for (let i = 0; i < n; i++) {
      const a = row * n + i, b = row * n + (i + 1) % n;
      faces.push([a, b, b + n], [a, b + n, a + n]);
    }
  }
  if (cap) {
    const start = vertices.length;
    const last = rings[rings.length - 1];
    const cx = last.reduce((s, p) => s + p[0], 0) / n;
    const cy = last.reduce((s, p) => s + p[1], 0) / n;
    const cz = last.reduce((s, p) => s + p[2], 0) / n;
    vertices.push([cx, cy, cz]);
    const base = (rings.length - 1) * n;
    for (let i = 0; i < n; i++) faces.push([base + i, base + (i + 1) % n, start]);
  }
  return { vertices, faces };
}

function bandRadii(band: SpatialPart): { rx: number; ry: number; height: number; front: number; wave: number } {
  const radius = numeric(band, 'cut') / TAU;
  return { rx: radius * numeric(band, 'aspect'), ry: radius, height: numeric(band, 'height'), front: numeric(band, 'front'), wave: numeric(band, 'wave') };
}
function rim(band: ReturnType<typeof bandRadii>, angle: number): number {
  return -band.front * Math.sin(angle) + band.wave * Math.cos(2 * angle);
}

function tessellateBand(part: SpatialPart, segments: number): SpatialMesh {
  const band = bandRadii(part);
  const rings: SpatialVec3[][] = [0, 1].map(level => Array.from({ length: segments }, (_, i) => {
    const a = i * TAU / segments;
    return ringPoint(band.rx, band.ry, a, rim(band, a) + level * band.height);
  }));
  return stitch(rings);
}

function tessellateShell(part: SpatialPart, parent: SpatialPart): SpatialMesh {
  const band = bandRadii(parent);
  const panels = numeric(part, 'panels');
  const lift = numeric(part, 'lift');
  const fullness = numeric(part, 'fullness');
  const lean = numeric(part, 'lean');
  const offsetX = numeric(part, 'offsetX');
  const offsetY = numeric(part, 'offsetY');
  const segments = Math.max(8, panels * 8);
  const rows = 8;
  const rings: SpatialVec3[][] = [];
  for (let row = 0; row < rows; row++) {
    const t = row / rows;
    const rise = Math.sin(t * Math.PI / 2);
    rings.push(Array.from({ length: segments }, (_, i) => {
      const a = i * TAU / segments;
      const seam = ((1 + Math.cos(panels * a)) / 2) ** 7;
      let dent = 0;
      for (const crease of part.creases ?? []) {
        const [angle, fraction, , arc, reach, depth] = crease;
        const da = Math.atan2(Math.sin(a - angle), Math.cos(a - angle));
        if (Math.abs(da) <= arc && Math.abs(t - fraction) <= reach) dent = Math.max(dent, depth);
      }
      const bulge = fullness * Math.sin(Math.PI * t) * (1 - t) * (1 - 0.35 * Math.cos(panels * a));
      const radial = Math.max(0.2, band.rx + bulge - 3.5 * seam * Math.sin(Math.PI * t) - dent);
      const r = radial * Math.cos(t * Math.PI / 2);
      const z = band.height + rim(band, a) * (1 - rise) + lift * rise - 2.4 * seam * Math.sin(Math.PI * t);
      return [r * Math.cos(a) + offsetX * rise, r * Math.sin(a) * (band.ry / band.rx) + offsetY * rise - lean * rise ** 2, z];
    }));
  }
  return stitch(rings, true);
}

function tessellatePeak(part: SpatialPart, parent: SpatialPart): SpatialMesh {
  const band = bandRadii(parent);
  const reach = numeric(part, 'reach') * Math.max(band.rx, band.ry);
  const camber = numeric(part, 'camber');
  const wear = numeric(part, 'wear') / 100;
  const sweep = numeric(part, 'sweep');
  const flare = numeric(part, 'flare');
  const drop = numeric(part, 'drop');
  const curl = numeric(part, 'curl');
  const cols = 12, rows = 6;
  const vertices: SpatialVec3[] = [];
  const faces: number[][] = [];
  for (let row = 0; row <= rows; row++) {
    const t = row / rows;
    for (let col = 0; col <= cols; col++) {
      const u = col / cols * 2 - 1;
      const angle = u * sweep;
      const width = band.rx + flare * t;
      vertices.push([
        width * Math.sin(angle),
        -band.ry - reach * t,
        rim(band, angle) + band.height * 0.15 - drop * t - curl * t * t + camber * (1 - u * u) * t - wear * t,
      ]);
    }
  }
  const stride = cols + 1;
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    const a = row * stride + col;
    faces.push([a, a + 1, a + 1 + stride], [a, a + 1 + stride, a + stride]);
  }
  return { vertices, faces };
}

function tessellateTape(part: SpatialPart, parent: SpatialPart, peak: SpatialMesh): SpatialMesh {
  void part;
  const cols = 12, rows = 6, stride = cols + 1;
  const outer = Array.from({ length: stride }, (_, i) => peak.vertices[rows * stride + i]);
  const band = bandRadii(parent);
  const inner = outer.map(p => [p[0] * 0.92, p[1] + Math.max(0.4, band.ry * 0.02), p[2] + 0.4] as SpatialVec3);
  return stitch([inner, outer]);
}

function tessellateStud(part: SpatialPart, parent: SpatialPart): SpatialMesh {
  const band = bandRadii(parent);
  const diameter = numeric(part, 'diameter');
  const angle = numeric(part, 'angle');
  const level = numeric(part, 'level');
  const radius = diameter / 2;
  const z = rim(band, angle) + level * band.height;
  const cx = (band.rx + radius) * Math.cos(angle);
  const cy = (band.ry + radius) * Math.sin(angle);
  const segments = 8;
  const rings: SpatialVec3[][] = [0, 1].map(levelZ => Array.from({ length: segments }, (_, i) => {
    const a = i * TAU / segments;
    return [cx + radius * Math.cos(a), cy + radius * Math.sin(a), z + (levelZ - 0.5) * diameter] as SpatialVec3;
  }));
  const mesh = stitch(rings, false);
  const vertices = [...mesh.vertices];
  const faces = [...mesh.faces];
  const bottom = vertices.length, top = vertices.length + 1;
  vertices.push([cx, cy, z - diameter / 2], [cx, cy, z + diameter / 2]);
  for (let i = 0; i < segments; i++) {
    faces.push([i, (i + 1) % segments, bottom]);
    faces.push([segments + (i + 1) % segments, segments + i, top]);
  }
  return { vertices, faces };
}

/** Deterministic canonical mesh per Spatial part, in model order. */
export function tessellateSpatialMesh(model: SpatialModel): SpatialMesh[] {
  const parts = new Map(model.parts.map(p => [p.id, p]));
  const meshes = new Map<string, SpatialMesh>();
  return model.parts.map(part => {
    const parent = part.parent ? parts.get(part.parent) : undefined;
    let mesh: SpatialMesh | undefined;
    if (part.kind === 'OvalBand') mesh = tessellateBand(part, 32);
    else if (part.kind === 'GatheredShell' && parent) mesh = tessellateShell(part, parent);
    else if (part.kind === 'CurvedPeak' && parent) mesh = tessellatePeak(part, parent);
    else if (part.kind === 'EdgeTape' && parent) {
      const peak = meshes.get(parent.id);
      const band = parent.parent ? parts.get(parent.parent) : undefined;
      if (!peak || !band) fail(`part ${part.id} is missing its peak mesh`);
      mesh = tessellateTape(part, band, peak);
    } else if (part.kind === 'Stud' && parent) mesh = tessellateStud(part, parent);
    if (!mesh) fail(`cannot tessellate part ${part.id}`);
    meshes.set(part.id, mesh);
    return mesh;
  });
}

function reachedValues(context: SpatialCompileContext, model: SpatialModel, pin: string): number[] {
  const [part, field] = pin.split('.');
  const graph = context.graphs[part];
  const contract = context.contracts[context.patterns[model.pattern].model];
  const articles = context.cast.filter(a => a.pattern === model.pattern);
  if (!graph || !contract || !articles.length) fail(`no construction states for ${pin}`);
  const reached = new Set<number>();
  for (const article of articles) {
    let index = 0;
    for (const action of article.init) if (graph.handlers.includes(action)) {
      const edge = graph.nodes[index]?.next[action];
      if (!edge || !graph.nodes[edge.to]) fail(`invalid construction ${action}`);
      index = edge.to;
    }
    reached.add(index);
  }
  const values = new Set<number>();
  for (const index of reached) {
    const node = graph.nodes[index];
    const n = node?.state[field];
    if (typeof n !== 'number' || !Number.isFinite(n)) fail(`out of range ${pin}`);
    values.add(n as number);
    for (const [action, edge] of Object.entries(node.next)) if (!contract.construction.includes(action)) {
      if (!graph.nodes[edge.to]) fail(`invalid transition ${action}`);
      reached.add(edge.to);
    }
  }
  return [...values];
}

function resolveNumber(value: SpatialValue, model: SpatialModel, context: SpatialCompileContext, pins: Record<string, number>): number {
  if (typeof value === 'number') return value;
  if (value === 'cloth.cut_mm') return context.patterns[model.pattern].cut_mm;
  if (value === 'attachment.thickness_mm') return context.patterns[model.pattern].thickness_mm;
  if (value.startsWith('outputs.')) {
    const pin = value.slice(8);
    if (pin in pins) return pins[pin];
    const found = reachedValues(context, model, pin);
    if (found.length !== 1) fail(`unresolved ${value}`);
    return found[0];
  }
  fail(`unresolved ${String(value)}`);
}

function assignments(model: SpatialModel, context: SpatialCompileContext): Record<string, number>[] {
  const pins = [...new Set(model.parts.flatMap(p => Object.values(p.args)).filter((v): v is string => typeof v === 'string' && v.startsWith('outputs.')).map(v => v.slice(8)))].sort();
  const options = pins.map(pin => reachedValues(context, model, pin));
  let count = 1;
  for (const values of options) {
    count *= values.length;
    if (count > 256) fail('too many construction states to check mesh integrity');
  }
  const rows: Record<string, number>[] = [{}];
  pins.forEach((pin, i) => {
    const next: Record<string, number>[] = [];
    for (const row of rows) for (const value of options[i]) next.push({ ...row, [pin]: value });
    rows.splice(0, rows.length, ...next);
  });
  return rows;
}

function withNumbers(model: SpatialModel, context: SpatialCompileContext | undefined, pins: Record<string, number>): SpatialModel {
  if (!context) {
    const unresolved = model.parts.some(p => Object.values(p.args).some(v => typeof v !== 'number'));
    if (unresolved) fail('mesh integrity requires a resolved numeric model');
    return model;
  }
  return {
    ...model,
    dye: model.dye.map(v => resolveNumber(v, model, context, pins)),
    parts: model.parts.map(part => ({
      ...part,
      args: Object.fromEntries(Object.entries(part.args).map(([k, v]) => [k, resolveNumber(v, model, context, pins)])),
    })),
  };
}

/** Tessellate a Spatial model and refuse a broken canonical mesh. */
export function assertSpatialMeshIntact(model: SpatialModel, context?: SpatialCompileContext): void {
  const rows = context ? assignments(model, context) : [{}];
  for (const pins of rows) {
    const resolved = withNumbers(model, context, pins);
    for (const mesh of tessellateSpatialMesh(resolved)) validateMeshIntegrity(mesh);
  }
}

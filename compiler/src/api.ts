// Side-effect-free public package API. The CLI entry point is not import-safe.
export * from './spatial/input.js';
export { compileSpatial, SpatialCompileError } from './spatial/index.js';
export type { SpatialArticle, SpatialCompileContext, SpatialContract, SpatialGraph, SpatialGraphNode, SpatialModel, SpatialPattern, SpatialPinType } from './spatial/index.js';
export { assertSpatialMeshIntact, tessellateSpatialMesh, validateMeshIntegrity, SpatialMeshError } from './spatial/mesh.js';
export type { SpatialMesh, SpatialMeshReport, SpatialVec3 } from './spatial/mesh.js';
export { checkSpatialInvariants, MESH_INTACT } from './spatial/invariants.js';
export type { SpatialInvariant } from './spatial/invariants.js';
export { validateContactAssembly } from './spatial/contact-assembly.js';
export type { ContactAssembly, ContactAssemblyGraph, ContactAssemblyReport, ContactAssemblyRoute } from './spatial/contact-assembly.js';
export { exportReachableGraph } from './reachable-graph.js';
export type { ReachableGraph, ReachableGraphOptions } from './reachable-graph.js';

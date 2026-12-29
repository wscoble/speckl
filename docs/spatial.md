# Spatial v1 input

Speckl compiles Spatial v1 geometry as a read-only companion. It does not verify geometry with Z3, apply geometry to a runtime, or infer missing bindings. Existing SpeckDL compilation remains separate.

## CLI

Build from `compiler/`, then run either a standalone model or an inline block. Both require an explicit local JSON context; there is no implicit lookup or default registry.

```sh
cd compiler
npm run build
node dist/index.js spatial ../examples/spatial/Panel.spatial \
  --context ../examples/spatial/context.json --output /tmp/panel.json
node dist/index.js spatial ../examples/spatial/PanelInline.speckdl --inline \
  --context ../examples/spatial/context.json --output /tmp/panel-inline.json
cmp /tmp/panel.json /tmp/panel-inline.json
```

The `speckl spatial` and legacy `speckl-compile spatial` commands use the same entry point. Errors fail nonzero; malformed or unbound inputs are not skipped.

## TypeScript API

The package exports `speckl/spatial` with `compileSpatialInput(text, context, { file?, inline? })`. Supply the typed context object directly. `inline: true` extracts exactly one `spatial { ... }` block. The body is the existing Spatial v1 model text, unchanged from a standalone `.spatial` document. Inline extraction is an input-format option only: it does not add geometric obligations to SpeckDL `verify` or Z3, and standalone and inline input use the same read-only Spatial compiler. `extractSpatialBlock` is also exported for callers that only need extraction. An inline block inherits the enclosing speck's invariants; see Invariants.

The context JSON has `patterns`, `contracts`, `graphs`, `cast`, and `spatialPins` members. The runnable, synthetic example is `examples/spatial/context.json`; it is data only and contains no code loading. Binding and value checks remain fail-closed in the text compiler. Comments and strings are respected while finding the balanced block. A SpeckDL identifier named `spatial` is not itself a block.

Spatial v1 supports the kernels and typed pins listed in `compiler/src/spatial/index.ts`. It is limited to one model per input and bounded to 128 parts and 64 creases per shell. ContactAssembly JSON is a separate validator and requires its linked machine action list; it is not Spatial v1 geometry.

## Invariants

Speckl invariants spill over into Spatial. The same `invariant` and `never` syntax used by SpeckDL applies here. `never Name { condition }` is sugar for `invariant Name { not (condition) }`.

An inline `spatial { ... }` block inherits the enclosing machine's invariants. A standalone `.spatial` model declares them with that same syntax. Spatial checks spilled geometric and pin invariants at compile, bracket, freeze, and replay. Those checks use the Spatial validator, not Z3. A failed or unevaluable Spatial invariant is a failure. A declared invariant that Spatial classifies as Spatial is never silently skipped; the classification rule and its misspelled-pin gap are stated below.

The mesh must never be broken. That is the first built-in geometric invariant. It is always on and cannot be disabled:

```
never MeshIntact {
  mesh.broken
}
```

`invariant MeshIntact { not (mesh.broken) }` is the same rule. Omitting the clause does not turn it off.

A mesh is broken when any of these hold:

- a vertex is NaN or Infinity
- a face is degenerate or has zero area
- an edge is non-manifold
- faces were removed relative to the source or declared topology
- the result has new open boundary edges (holes) beyond those the source or declared shell already has
- pieces that were connected in the source are detached

`compileSpatial` tessellates a deterministic canonical mesh for each part and refuses a broken result. Bracket draws do the same after resolving pins: a candidate whose geometry would be broken is rejected, cannot be frozen, and is checked again on replay.

Consumers such as Blender, three.js preview, and rig tools should call the same check on their outputs:

```ts
import { validateMeshIntegrity } from 'speckl/spatial';
validateMeshIntegrity(before, after);
```

`validateMeshIntegrity(before, after)` throws `SpatialMeshError` with a `never mesh.broken` diagnostic when the transform yields a broken mesh. `tessellateSpatialMesh(model)` returns the canonical part meshes for a resolved numeric model.

Spatial decides which declared invariants to check by the names they use. An invariant is checked by Spatial when it names `mesh.<field>`, `cloth.cut_mm`, `attachment.thickness_mm` or a pin listed in the context `spatialPins`, or when it is constant (only literals, `not`, `and`, `or` and comparisons). Any other invariant is treated as machine-only and is not checked by Spatial. A misspelled pin such as `Crown.liftMM` is therefore skipped by Spatial rather than reported, and an inherited machine invariant stays a Z3 obligation. Z3 emits a `mesh.<field>` invariant only as a `; spatial-invariant` comment, because `mesh` is not a machine state variable.

A user invariant over Spatial pins is checked the same way:

```
invariant CrownLift {
  Crown.liftMm >= 20
}
```

## Seeded design brackets

A bracket samples named channels of a data-only potential against a Spatial
model. The operator chooses which accepted candidate to freeze. A branch
reopens only the named channels. The compiler has no ranking or automatic
selection step.

From `compiler/`, after `npm run build`:

```sh
out=$(mktemp -d)
examples=../examples/spatial
node dist/index.js spatial bracket "$examples/Panel.spatial" \
  --context "$examples/context.json" --potential "$examples/Panel.potential.json" \
  --seed 847291 --count 16 -o "$out/bracket.json"
node dist/index.js spatial freeze "$out/bracket.json" --pick 7 -o "$out/07.lock.json"
node dist/index.js spatial branch "$out/07.lock.json" --vary dye \
  --seed 902 --count 4 -o "$out/dye.json"
node dist/index.js spatial replay "$out/07.lock.json" -o "$out/07.model.json"
```

Use `PanelInline.speckdl` and `--inline` instead of `Panel.spatial` to sample
an embedded block. `bracketSpatial`, `freezeSpatial`, `branchSpatial` and
`replaySpatial` are exported from `speckl` and `speckl/spatial`. The API
accepts the extracted model text, not the surrounding SpeckDL machine.

```ts
const batch = bracketSpatial(text, context, potential, { seed: 847291, count: 16 });
const chosen = freezeSpatial(batch, 7);
const colors = branchSpatial(chosen, { seed: 902, count: 4, vary: ['dye'] });
const resolvedModel = replaySpatial(chosen);
```

### Potential and sampling contract

- `version: 1` and `channels` are required. Each named channel is either
  `{ "pin": "Band.heightMm", "min": 20, "max": 44, "step": 4 }` (an inclusive,
  evenly divisible integer range), or a nonempty array of pin assignments.
  Rows in one array must set exactly the same pins. For example, use a row
  per RGB triple to keep a palette together. Numeric values use the pin's
  existing units. No two channels may own the same pin.
- All referenced render pins must be static: one state, no handlers and no
  outgoing edges. A dynamic graph fails rather than being overwritten or
  silently frozen at state zero. Ordinary Spatial compilation is unchanged.
- A seed is a nonnegative safe integer. Attempts are numbered 1 through
  `count` (maximum 256). Each named channel uses a separate deterministic
  stream keyed by seed, attempt number and channel name. In `sha256-u32-v1`,
  hash the UTF-8 compact JSON array `["spatial-v1",seed,index,name,counter]`,
  starting at counter zero. Use the first unsigned big-endian 32 bits, rejecting
  the incomplete upper bucket before taking the remainder by option count.
  Increasing count, reordering channel definitions or adding an independent
  channel does not shift the other draws. Repeats are possible. Use a new seed
  to reroll the same channels. A path can contain at most 64 selections.
- Each draw is checked by the existing Spatial compiler, not a second copy of
  its range rules. A rejected attempt keeps its number, sampled pins and
  diagnostic. It cannot be frozen. A completely rejected bracket is still
  written for inspection and exits nonzero. Malformed recipes fail before
  generation. These four commands refuse to overwrite existing files.
- A lock stores the model source, **full context**, potential, versioned sampler,
  draw history, selected pins and numeric model. Treat it as source data when
  sharing. A digest detects accidental edits, not malicious replacement.
  Replay regenerates from the embedded recipe and checks both pins and model;
  an unsupported version or mismatch is an error. The numeric model is also
  readable independently of the sampler. Preview meshes and external tools
  are not part of the lock. This is not a guarantee of pixel identity.

### Optional Panel preview

`examples/spatial/panel-preview.py` is a separate example consumer for Blender
5.3. It approximates just the circular band and uncreased gathered shell in
this example. Use a Blender Python environment with NumPy and glTF export
available. Never pass an untrusted script to Blender.

```sh
preview() {
  blender -b --factory-startup --python-exit-code 1 \
    --python "$examples/panel-preview.py" -- "$1" "$2"
}
preview "$out/bracket.json" "$out/bracket.svg"
preview "$out/dye.json" "$out/dye.svg"
preview "$out/07.model.json" "$out/07.glb"
```

The contact sheet displays up to 16 attempts with one orthographic view and
fixed directional lighting. Rejected rows have no mesh. The GLB is a static
preview in meters, not a native Unreal asset, a collision model, a garment fit
check or a manufacturing pattern. For seed 847291, selection 7 has a 24 mm
band and a 60 mm, eight-panel crown. The dye branch keeps both parts fixed.

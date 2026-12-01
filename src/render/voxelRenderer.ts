// Voxel world renderer: GPU ray marching of the sparse brick map into a G-buffer, rigid bodies
// rasterized into the same G-buffer, deferred lighting, tone mapping. The fullscreen passes are
// drawn with one triangle through three's renderer.

import * as THREE from 'three';
import { INSTANCE_FLOATS } from '../physics/client';
import { MAX_BODIES } from '../physics/protocol';
import { ATLAS_BRICKS, ATLAS_SIZE, BRICK, type BrickMap } from '../vox/brickMap';
import { occupancyGrid, toDense } from '../vox/lod';
import type { VoxelVolume } from '../vox/volume';
import type { Camera } from './camera';
import { Cascades } from './csm';
import { GpuTimer } from './gpuTimer';
import { BODY_SHADOW_FS, BODY_SHADOW_VS, BODY_VS, bodyFS } from './shaders/body';
import { FULLSCREEN_VS } from './shaders/common';
import { LIGHT_FS, marchFS, TONEMAP_FS } from './shaders/march';
import { WIRE_FS, WIRE_VS } from './shaders/wire';

/** Shadows cast by rigid bodies: cascades, texels per cascade edge, reach in metres. */
const CSM_CASCADES = 4;
const CSM_SIZE = 4096;
const CSM_DISTANCE = 64;
/** Room for debug lines, in vertices (two per line). */
const WIRE_VERTS = 400000;

export interface RenderOptions {
  /** Traced sun shadows. */
  shadows: boolean;
  /** Shadows cast by rigid bodies (cascaded shadow map, soft PCF). */
  bodyShadows: boolean;
  /** Ambient occlusion rays per voxel face (0 = off). */
  aoRays: number;
  /** Reach of the occlusion rays in metres. */
  aoDist: number;
  /** Voxels switch to the next LOD when they get smaller than this many pixels (0 = always LOD 0). */
  lodPx: number;
  /** Width of the dithered LOD transition, as a fraction of the switch distance. */
  lodDither: number;
  maxSteps: number;
  shadowSteps: number;
  /** Benchmark: shade inside the march pass and skip the G-buffer (rigid bodies are not drawn). */
  direct: boolean;
  /** 0 = off, 1 = traversal steps, 2 = LOD, 3 = hit distance, 4 = screen velocity (3, 4: automation). */
  debug: number;
  exposure: number;
}

type Uniforms = Record<string, THREE.IUniform>;

const lerp3 = (out: THREE.Vector3, a: readonly number[], b: readonly number[], t: number, scale: number): void => {
  out.set((a[0] + (b[0] - a[0]) * t) * scale, (a[1] + (b[1] - a[1]) * t) * scale, (a[2] + (b[2] - a[2]) * t) * scale);
};
const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Unit cube (corners at +-1) with face normals, counter-clockwise seen from outside. */
function cubeGeometry(geo: THREE.BufferGeometry): void {
  const faces: number[][] = [
    [1, 0, 0, 0, 1, 0, 0, 0, 1],
    [-1, 0, 0, 0, 0, 1, 0, 1, 0],
    [0, 1, 0, 0, 0, 1, 1, 0, 0],
    [0, -1, 0, 1, 0, 0, 0, 0, 1],
    [0, 0, 1, 1, 0, 0, 0, 1, 0],
    [0, 0, -1, 0, 1, 0, 1, 0, 0],
  ];
  const pos: number[] = [];
  const nor: number[] = [];
  const idx: number[] = [];
  for (const [nx, ny, nz, ux, uy, uz, vx, vy, vz] of faces) {
    const base = pos.length / 3;
    for (const [a, b] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      pos.push(nx + a * ux + b * vx, ny + a * uy + b * vy, nz + a * uz + b * vz);
      nor.push(nx, ny, nz);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nor), 3));
  geo.setIndex(idx);
}

export class VoxelRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly gl: WebGL2RenderingContext;
  readonly timer: GpuTimer;
  readonly options: RenderOptions = {
    shadows: true,
    bodyShadows: true,
    aoRays: 4,
    aoDist: 1.6,
    lodPx: 1,
    lodDither: 0.25,
    maxSteps: 384,
    shadowSteps: 256,
    direct: false,
    debug: 0,
    exposure: 0.75,
  };
  width = 1;
  height = 1;
  /** Bytes of GPU memory held by the voxel textures and the render targets. */
  voxelBytes = 0;
  targetBytes = 0;
  frame = 0;
  /** Milliseconds spent compiling the march program (first frame). */
  compileMs = 0;
  /** Streaming terrain (clipmap walk): half sizes of the level boxes in voxels, set by the terrain every frame. */
  clip = false;
  readonly clipR = new Float32Array(4);
  /** Bricks the atlas texture has room for (the world's bricks plus spare room for edits). */
  atlasCapacity = 0;
  /** Rigid-body instances: fill bodyData (INSTANCE_FLOATS per body), then call setBodyCount. */
  readonly bodyData = new Float32Array(MAX_BODIES * INSTANCE_FLOATS);
  bodyCount = 0;
  /** Texture uploads issued by voxel edits since the counter was last cleared. */
  uploads = 0;
  /** Debug lines: 6 floats per vertex (world position in metres, colour); then call setWireCount. */
  readonly wireData = new Float32Array(WIRE_VERTS * 6);
  wireCount = 0;

  private scene = new THREE.Scene();
  private quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private mesh: THREE.Mesh;
  private bodyScene = new THREE.Scene();
  private bodyMesh: THREE.Mesh;
  private bodyGeo = new THREE.InstancedBufferGeometry();
  private bodyBuf: THREE.InstancedInterleavedBuffer;
  private bodyU: Uniforms;
  private bodyMat: THREE.RawShaderMaterial | null = null;
  private csm = new Cascades(CSM_CASCADES, CSM_SIZE, CSM_DISTANCE);
  private csmTarget: THREE.WebGLRenderTarget;
  private csmU: Uniforms;
  private csmMat: THREE.RawShaderMaterial;
  private sunAxis = new THREE.Vector3(0, 0, 1);
  private wireScene = new THREE.Scene();
  private wireGeo = new THREE.BufferGeometry();
  private wireBuf: THREE.InterleavedBuffer;
  private wireU: Uniforms;
  private gbuffer!: THREE.WebGLRenderTarget;
  private hdr!: THREE.WebGLRenderTarget;
  private marchU: Uniforms;
  private shadeU: Uniforms;
  private lightU: Uniforms;
  private tonemapU: Uniforms;
  private march: THREE.RawShaderMaterial | null = null;
  private marchDirect: THREE.RawShaderMaterial | null = null;
  private light: THREE.RawShaderMaterial;
  private tonemap: THREE.RawShaderMaterial;
  private dense = false;
  private lods = 1;
  private voxelSize = 0.025;
  private textures: THREE.Texture[] = [];
  private topTex: THREE.Data3DTexture | null = null;
  private atlasTex: THREE.Data3DTexture | null = null;
  private coarseTex: THREE.Data3DTexture | null = null;
  private rawBound: THREE.Texture | null = null;
  private coarseSize: [number, number, number] = [1, 1, 1];
  private brush = new THREE.Vector4(0, 0, 0, 0);

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(1);
    this.gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.timer = new GpuTimer(this.gl);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));

    const camU: Uniforms = {
      uProj: { value: new THREE.Vector4() },
      uCamToWorld: { value: new THREE.Matrix3() },
      uNearFar: { value: new THREE.Vector2(0.05, 400) },
    };
    this.shadeU = {
      uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.5).normalize() },
      uSunColor: { value: new THREE.Vector3() },
      uSkyZenith: { value: new THREE.Vector3() },
      uSkyHorizon: { value: new THREE.Vector3() },
      uAmbientSky: { value: new THREE.Vector3() },
      uAmbientGround: { value: new THREE.Vector3() },
      uFogDensity: { value: 0.004 },
    };
    this.marchU = {
      ...camU,
      ...this.shadeU,
      uTop: { value: null },
      uAtlas: { value: null },
      uCoarse: { value: null },
      uVox: { value: null },
      uOcc2: { value: null },
      uOcc4: { value: null },
      uTiles: { value: new Int32Array([1, 1]) },
      uDims: { value: new Int32Array(3) },
      uTopZ: { value: new Int32Array(4) },
      uLodMax: { value: 0 },
      uCamPos: { value: new THREE.Vector3() },
      uOrigin: { value: new Int32Array(3) },
      uClipC: { value: new THREE.Vector3() },
      uClipR: { value: new THREE.Vector4() },
      uVoxelSize: { value: 0.025 },
      uViewProj: { value: new THREE.Matrix4() },
      uPrevViewProj: { value: new THREE.Matrix4() },
      uCamDelta: { value: new THREE.Vector3() },
      uPalette: { value: null },
      uMaxSteps: { value: 384 },
      uLodDist: { value: 1e9 },
      uLodDither: { value: 0 },
      uShadowSteps: { value: 256 },
      uShadowLodDist: { value: 160 },
      uAoRays: { value: 4 },
      uAoSteps: { value: 48 },
      uAoDist: { value: 64 },
      uDebug: { value: 0 },
      uEyeSkips: { value: 8 },
      uFrame: { value: 0 },
    };
    this.lightU = {
      ...camU,
      ...this.shadeU,
      uGAlbedo: { value: null },
      uGNormal: { value: null },
      uGMisc: { value: null },
      uGDepth: { value: null },
      uBrush: { value: new THREE.Vector4(0, 0, 0, 0) },
      uBrushColor: { value: new THREE.Vector3(1, 1, 1) },
      uView: { value: 0 },
      uCsmOn: { value: 0 },
      uCsm: { value: null },
      uCsmMat: { value: this.csm.sampleMat },
      uCsmTexel: { value: this.csm.texelVec },
      uCsmBias: { value: this.csm.bias },
      uCsmInv: { value: 1 / this.csm.atlasW },
    };
    this.tonemapU = { uHdr: { value: null }, uExposure: { value: 0.75 }, uRaw: { value: 0 } };
    this.light = this.material(LIGHT_FS, this.lightU, false);
    this.tonemap = this.material(TONEMAP_FS, this.tonemapU, false);
    this.mesh = new THREE.Mesh(geo, this.tonemap);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);

    // rigid bodies: one instanced cube
    const m = this.marchU;
    this.bodyU = {
      uViewProjJ: { value: new THREE.Matrix4() },
      uViewProj: m.uViewProj,
      uPrevViewProj: m.uPrevViewProj,
      uEye: { value: new THREE.Vector3() },
      uEyeDelta: { value: new THREE.Vector3() },
      uVoxelSize: m.uVoxelSize,
      uCamPos: m.uCamPos,
      uPalette: m.uPalette,
      uSunDir: this.shadeU.uSunDir,
      uShadowSteps: m.uShadowSteps,
      uShadowLodDist: m.uShadowLodDist,
      uTop: m.uTop,
      uAtlas: m.uAtlas,
      uCoarse: m.uCoarse,
      uVox: m.uVox,
      uOcc2: m.uOcc2,
      uOcc4: m.uOcc4,
      uTiles: m.uTiles,
      uDims: m.uDims,
      uTopZ: m.uTopZ,
      uLodMax: m.uLodMax,
      uOrigin: m.uOrigin,
      uClipC: m.uClipC,
      uClipR: m.uClipR,
    };
    cubeGeometry(this.bodyGeo);
    this.bodyBuf = new THREE.InstancedInterleavedBuffer(this.bodyData, INSTANCE_FLOATS);
    this.bodyBuf.setUsage(THREE.DynamicDrawUsage);
    const inst: [string, number, number][] = [
      ['iPos', 3, 0],
      ['iQuat', 4, 3],
      ['iPrevPos', 3, 7],
      ['iPrevQuat', 4, 10],
      ['iHalf', 3, 14],
      ['iLook', 2, 17],
    ];
    for (const [name, size, offset] of inst) this.bodyGeo.setAttribute(name, new THREE.InterleavedBufferAttribute(this.bodyBuf, size, offset));
    this.bodyGeo.instanceCount = 0;
    this.bodyMesh = new THREE.Mesh(this.bodyGeo, this.tonemap);
    this.bodyMesh.frustumCulled = false;
    this.bodyScene.add(this.bodyMesh);

    // shadow atlas for the bodies: depth only (the colour attachment three insists on is one byte per texel)
    this.csm.casterHeight = 20;
    const shadowDepth = new THREE.DepthTexture(this.csm.atlasW, this.csm.atlasH, THREE.UnsignedIntType);
    shadowDepth.minFilter = THREE.LinearFilter;
    shadowDepth.magFilter = THREE.LinearFilter;
    shadowDepth.compareFunction = THREE.LessEqualCompare;
    this.csmTarget = new THREE.WebGLRenderTarget(this.csm.atlasW, this.csm.atlasH, {
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: shadowDepth,
    });
    this.lightU.uCsm.value = shadowDepth;
    this.csmU = { uShadowMat: { value: new THREE.Matrix4() }, uEye: this.bodyU.uEye };
    this.csmMat = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: BODY_SHADOW_VS,
      fragmentShader: BODY_SHADOW_FS,
      uniforms: this.csmU,
      blending: THREE.NoBlending,
      colorWrite: false,
      depthTest: true,
      depthWrite: true,
      depthFunc: THREE.LessEqualDepth,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: 1.5,
      polygonOffsetUnits: 2,
    });

    // debug lines
    this.wireU = {
      uViewProj: m.uViewProj,
      uEye: this.bodyU.uEye,
      uNearFar: camU.uNearFar,
      uGDepth: { value: null },
    };
    this.wireBuf = new THREE.InterleavedBuffer(this.wireData, 6);
    this.wireBuf.setUsage(THREE.DynamicDrawUsage);
    this.wireGeo.setAttribute('position', new THREE.InterleavedBufferAttribute(this.wireBuf, 3, 0));
    this.wireGeo.setAttribute('color', new THREE.InterleavedBufferAttribute(this.wireBuf, 3, 3));
    this.wireGeo.setDrawRange(0, 0);
    const wire = new THREE.LineSegments(
      this.wireGeo,
      new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: WIRE_VS,
        fragmentShader: WIRE_FS,
        uniforms: this.wireU,
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    );
    wire.frustumCulled = false;
    this.wireScene.add(wire);

    this.setSun(this.shadeU.uSunDir.value as THREE.Vector3);
  }

  private material(fragmentShader: string, uniforms: Uniforms, depth: boolean, defines: Record<string, number> = {}): THREE.RawShaderMaterial {
    return new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: FULLSCREEN_VS,
      fragmentShader,
      uniforms,
      defines,
      blending: THREE.NoBlending,
      depthTest: depth,
      depthWrite: depth,
      depthFunc: THREE.AlwaysDepth,
    });
  }

  /** Upload the voxel structure. `denseVol` switches to the dense reference walk (benchmark only). */
  setWorld(map: BrickMap, palette: Uint8Array, voxelSize: number, denseVol: VoxelVolume | null = null, clip: { layers: number; height: number; topY: number[]; topH: number } | null = null): void {
    this.clip = clip !== null;
    for (const t of this.textures) t.dispose();
    this.textures = [];
    this.voxelBytes = 0;
    this.voxelSize = voxelSize;
    this.lods = map.lods;
    const dense = denseVol !== null;
    if (dense !== this.dense) {
      this.march?.dispose();
      this.marchDirect?.dispose();
      this.bodyMat?.dispose();
      this.march = this.marchDirect = this.bodyMat = null;
    }
    this.dense = dense;
    this.coarseSize = map.coarseSize;
    const u = this.marchU;
    const tex3 = (data: Uint8Array | Uint32Array | null, w: number, h: number, d: number, wide: boolean): THREE.Data3DTexture => {
      const t = new THREE.Data3DTexture(data, w, h, d);
      t.format = THREE.RedIntegerFormat;
      t.type = wide ? THREE.UnsignedIntType : THREE.UnsignedByteType;
      t.internalFormat = wide ? 'R32UI' : 'R8UI';
      t.minFilter = THREE.NearestFilter;
      t.magFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
      t.unpackAlignment = 1;
      t.needsUpdate = true;
      this.textures.push(t);
      this.voxelBytes += w * h * d * (wide ? 4 : 1);
      return t;
    };

    const pal = new THREE.DataTexture(palette, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    pal.colorSpace = THREE.SRGBColorSpace;
    pal.minFilter = THREE.NearestFilter;
    pal.magFilter = THREE.NearestFilter;
    pal.needsUpdate = true;
    this.textures.push(pal);
    u.uPalette.value = pal;
    (u.uDims.value as Int32Array).set(map.dims);
    u.uVoxelSize.value = voxelSize;

    this.topTex = this.atlasTex = this.coarseTex = null;
    this.atlasCapacity = 0;
    if (clip) {
      // empty window textures; the terrain streams columns into them
      const mk = (w: number, h: number, d: number, wide: boolean): THREE.Data3DTexture => {
        const t = tex3(null, w, h, d, wide);
        t.source.dataReady = false;
        this.renderer.initTexture(t);
        return t;
      };
      u.uTop.value = this.topTex = mk(256, clip.topH, 256, true);
      u.uCoarse.value = this.coarseTex = mk(64, clip.topH >> 2, 64, false);
      u.uAtlas.value = this.atlasTex = mk(ATLAS_SIZE, ATLAS_SIZE, clip.layers * BRICK, false);
      this.atlasCapacity = clip.layers * ATLAS_BRICKS * ATLAS_BRICKS;
      (u.uDims.value as Int32Array).set([0, clip.height, 0]);
      (u.uTopZ.value as Int32Array).set(clip.topY);
      this.shadeU.uFogDensity.value = 0.011;
    } else if (denseVol) {
      u.uVox.value = tex3(toDense(denseVol), denseVol.sx, denseVol.sy, denseVol.sz, false);
      const o2 = occupancyGrid(denseVol, 4);
      u.uOcc2.value = tex3(o2.data, o2.sx, o2.sy, o2.sz, false);
      const o4 = occupancyGrid(denseVol, 16);
      u.uOcc4.value = tex3(o4.data, o4.sx, o4.sy, o4.sz, false);
    } else {
      this.topTex = tex3(map.top, map.topSize[0], map.topSize[1], map.topSize[2], true);
      this.coarseTex = tex3(map.coarse, map.coarseSize[0], map.coarseSize[1], map.coarseSize[2], false);
      // Created now (not on first use) so that edits can write into them at any time.
      this.renderer.initTexture(this.topTex);
      this.renderer.initTexture(this.coarseTex);
      u.uTop.value = this.topTex;
      u.uCoarse.value = this.coarseTex;
      const topZ = u.uTopZ.value as Int32Array;
      for (let i = 0; i < 4; i++) topZ[i] = map.topZ[Math.min(i, map.topZ.length - 1)];

      // The atlas is allocated empty and filled layer by layer, so the CPU never holds one huge
      // array. One extra layer (65536 bricks) is room for bricks that edits create.
      const layers = Math.max(1, map.atlasLayers.length) + 1;
      const atlas = tex3(null, ATLAS_SIZE, ATLAS_SIZE, layers * BRICK, false);
      atlas.source.dataReady = false;
      this.renderer.initTexture(atlas);
      const gl = this.gl;
      this.bindRaw(atlas);
      for (let l = 0; l < map.atlasLayers.length; l++) {
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, l * BRICK, ATLAS_SIZE, ATLAS_SIZE, BRICK, gl.RED_INTEGER, gl.UNSIGNED_BYTE, map.atlasLayers[l]);
      }
      this.endUploads();
      u.uAtlas.value = atlas;
      this.atlasTex = atlas;
      this.atlasCapacity = layers * ATLAS_BRICKS * ATLAS_BRICKS;
    }
  }

  // --- voxel edits: partial texture updates ----------------------------------------------------------

  private bindRaw(tex: THREE.Texture): void {
    if (this.rawBound === tex) return;
    const gl = this.gl;
    if (this.rawBound === null) {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }
    const glTex = (this.renderer.properties.get(tex) as { __webglTexture: WebGLTexture }).__webglTexture;
    this.renderer.state.bindTexture(gl.TEXTURE_3D, glTex);
    this.rawBound = tex;
  }

  /** One 8^3 brick of the atlas (512 bytes, x fastest, then y, then z). */
  uploadBrick(slot: number, data: Uint8Array): void {
    if (!this.atlasTex) return;
    const gl = this.gl;
    this.bindRaw(this.atlasTex);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, (slot & 255) * BRICK, ((slot >> 8) & 255) * BRICK, (slot >> 16) * BRICK, BRICK, BRICK, BRICK, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    this.uploads++;
  }

  /** n bricks on consecutive atlas slots of one row: 8n x 8 x 8 bytes. */
  uploadBricks(slot: number, n: number, data: Uint8Array): void {
    if (!this.atlasTex) return;
    const gl = this.gl;
    this.bindRaw(this.atlasTex);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, (slot & 255) * BRICK, ((slot >> 8) & 255) * BRICK, (slot >> 16) * BRICK, BRICK * n, BRICK, BRICK, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data, 0);
    this.uploads++;
  }

  /** A vertical run of chunk occupancy texels (streaming terrain). */
  uploadOcc(x: number, y: number, z: number, h: number, data: Uint8Array): void {
    if (!this.coarseTex) return;
    const gl = this.gl;
    this.bindRaw(this.coarseTex);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, x, y, z, 1, h, 1, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data, 0);
    this.uploads++;
  }

  /** A box of the brick directory. */
  uploadTop(x: number, y: number, z: number, w: number, h: number, d: number, data: Uint32Array): void {
    if (!this.topTex) return;
    const gl = this.gl;
    this.bindRaw(this.topTex);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, x, y, z, w, h, d, gl.RED_INTEGER, gl.UNSIGNED_INT, data);
    this.uploads++;
  }

  /** The whole chunk distance field (it is tiny). */
  uploadCoarse(data: Uint8Array): void {
    if (!this.coarseTex) return;
    const gl = this.gl;
    this.bindRaw(this.coarseTex);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, this.coarseSize[0], this.coarseSize[1], this.coarseSize[2], gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    this.uploads++;
  }

  /** Call after a batch of upload*() calls. */
  endUploads(): void {
    if (this.rawBound === null) return;
    this.renderer.state.unbindTexture();
    this.rawBound = null;
  }

  // --- per-frame state ---------------------------------------------------------------------------------

  setBodyCount(n: number): void {
    this.bodyCount = n;
    this.bodyGeo.instanceCount = n;
    if (n > 0) {
      this.bodyBuf.clearUpdateRanges();
      this.bodyBuf.addUpdateRange(0, n * INSTANCE_FLOATS);
      this.bodyBuf.needsUpdate = true;
    }
  }

  /** Number of vertices of wireData to draw as debug lines (0: none). */
  setWireCount(vertices: number): void {
    this.wireCount = vertices;
    this.wireGeo.setDrawRange(0, vertices);
    if (vertices > 0) {
      this.wireBuf.clearUpdateRanges();
      this.wireBuf.addUpdateRange(0, vertices * 6);
      this.wireBuf.needsUpdate = true;
    }
  }

  /** Ring drawn where the sphere (world metres) cuts the scene; radius <= 0 hides it. */
  setBrush(x: number, y: number, z: number, radius: number, r = 1, g = 1, b = 1): void {
    this.brush.set(x, y, z, radius);
    (this.lightU.uBrushColor.value as THREE.Vector3).set(r, g, b);
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height && this.gbuffer) return;
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this.gbuffer?.dispose();
    this.hdr?.dispose();
    const depth = new THREE.DepthTexture(width, height);
    depth.minFilter = THREE.NearestFilter;
    depth.magFilter = THREE.NearestFilter;
    this.gbuffer = new THREE.WebGLRenderTarget(width, height, {
      count: 3,
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
      depthTexture: depth,
    });
    this.gbuffer.textures[1].type = THREE.HalfFloatType;
    this.hdr = new THREE.WebGLRenderTarget(width, height, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
      depthBuffer: false,
      stencilBuffer: false,
    });
    this.targetBytes = width * height * (4 + 8 + 4 + 4 + 8) + this.csm.atlasW * this.csm.atlasH * (4 + 1);
  }

  /**
   * Sun direction (toward the sun) and the sky / light colours that go with its elevation. `axis` is
   * the fixed axis the sun turns around; it keeps the shadow cascades from rolling.
   */
  setSun(dir: THREE.Vector3, axis?: THREE.Vector3): void {
    const s = this.shadeU;
    if (axis) this.sunAxis.copy(axis).normalize();
    (s.uSunDir.value as THREE.Vector3).copy(dir).normalize();
    const e = dir.y;
    const warm = smooth(0.03, 0.5, e);
    const up = smooth(-0.04, 0.1, e);
    lerp3(s.uSunColor.value as THREE.Vector3, [1.0, 0.46, 0.2], [1.0, 0.84, 0.62], warm, 4.5 * up);
    lerp3(s.uSkyZenith.value as THREE.Vector3, [0.1, 0.16, 0.36], [0.16, 0.34, 0.78], warm, 0.25 + 0.75 * up);
    lerp3(s.uSkyHorizon.value as THREE.Vector3, [0.9, 0.56, 0.36], [0.6, 0.74, 0.92], warm, 0.25 + 0.75 * up);
    lerp3(s.uAmbientSky.value as THREE.Vector3, [0.36, 0.42, 0.62], [0.34, 0.5, 0.82], warm, 1.2 * (0.2 + 0.8 * up));
    lerp3(s.uAmbientGround.value as THREE.Vector3, [0.2, 0.14, 0.09], [0.16, 0.14, 0.1], warm, 1.2 * (0.2 + 0.8 * up));
  }

  private marchMaterial(direct: boolean): THREE.RawShaderMaterial {
    if (direct) {
      this.marchDirect ??= this.material(marchFS(this.dense), this.marchU, false, this.clip ? { DIRECT: 1, CLIPMAP: 1 } : { DIRECT: 1 });
      return this.marchDirect;
    }
    this.march ??= this.material(marchFS(this.dense), this.marchU, true, this.clip ? { CLIPMAP: 1 } : {});
    return this.march;
  }

  private bodyMaterial(): THREE.RawShaderMaterial {
    this.bodyMat ??= new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: BODY_VS,
      fragmentShader: bodyFS(this.dense),
      uniforms: this.bodyU,
      defines: this.clip ? { CLIPMAP: 1 } : {},
      blending: THREE.NoBlending,
      depthTest: true,
      depthWrite: true,
      depthFunc: THREE.LessEqualDepth,
    });
    return this.bodyMat;
  }

  private pass(name: string, material: THREE.RawShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.mesh.material = material;
    this.renderer.setRenderTarget(target);
    this.timer.begin(name);
    this.renderer.render(this.scene, this.quadCam);
    this.timer.end();
  }

  render(cam: Camera): void {
    const o = this.options;
    const vs = this.voxelSize;
    const u = this.marchU;
    (u.uProj.value as THREE.Vector4).copy(cam.projInfo);
    (u.uCamToWorld.value as THREE.Matrix3).copy(cam.camToWorld);
    (u.uNearFar.value as THREE.Vector2).set(cam.near, cam.far);
    // Streaming terrain: ray coordinates are relative to a snapped origin near the camera (floating origin).
    const ox = this.clip ? Math.floor(cam.x / vs / 256) * 256 : 0;
    const oz = this.clip ? Math.floor(cam.z / vs / 256) * 256 : 0;
    (u.uCamPos.value as THREE.Vector3).set(cam.x / vs - ox, cam.y / vs, cam.z / vs - oz);
    if (this.clip) {
      (u.uOrigin.value as Int32Array).set([ox, 0, oz]);
      (u.uClipC.value as THREE.Vector3).copy(u.uCamPos.value as THREE.Vector3);
      const r0 = Math.min(800, o.lodPx > 0 ? this.height / (2 * cam.projInfo.y) / o.lodPx : 800);
      const cr = this.clipR;
      const r3 = Math.min(7900, cr[3]);
      (u.uClipR.value as THREE.Vector4).set(Math.min(r0, cr[0], r3), Math.min(r0 * 2, cr[1], r3), Math.min(r0 * 4, cr[2], r3), r3);
    }
    (u.uViewProj.value as THREE.Matrix4).copy(cam.viewProj);
    (u.uPrevViewProj.value as THREE.Matrix4).copy(cam.prevViewProj);
    (u.uCamDelta.value as THREE.Vector3).copy(cam.camDelta).divideScalar(vs);
    const focalPx = this.height / (2 * cam.projInfo.y);
    const lodOn = o.lodPx > 0 && this.lods > 1 && !this.dense;
    u.uLodDist.value = lodOn ? focalPx / o.lodPx : 1e9;
    u.uLodMax.value = this.clip ? 3 : lodOn ? this.lods - 1 : 0;
    u.uLodDither.value = lodOn ? o.lodDither : 0;
    u.uMaxSteps.value = o.maxSteps;
    u.uShadowSteps.value = o.shadows ? o.shadowSteps : 0;
    u.uAoRays.value = o.aoRays;
    u.uAoDist.value = o.aoDist / vs;
    u.uDebug.value = o.debug;
    this.tonemapU.uExposure.value = o.exposure;
    this.tonemapU.uRaw.value = o.debug === 1 || o.debug === 3 || o.debug === 4 ? 1 : 0;
    this.lightU.uView.value = o.debug === 4 ? 1 : 0;
    const br = this.brush;
    (this.lightU.uBrush.value as THREE.Vector4).set(br.x - cam.x, br.y - cam.y, br.z - cam.z, o.debug === 0 ? br.w : 0);

    this.timer.poll();
    const first = this.frame === 0;
    const t0 = performance.now();
    if (o.direct) {
      this.pass('march', this.marchMaterial(true), this.hdr);
    } else {
      this.pass('march', this.marchMaterial(false), this.gbuffer);
      // On the very first frame the pass also runs without bodies (one degenerate instance), so its
      // shader is compiled while loading instead of when the first body appears.
      if (this.bodyCount > 0 || first) {
        const b = this.bodyU;
        (b.uViewProjJ.value as THREE.Matrix4).copy(cam.viewProjJ);
        (b.uEye.value as THREE.Vector3).set(cam.x, cam.y, cam.z);
        (b.uEyeDelta.value as THREE.Vector3).copy(cam.camDelta);
        this.bodyMesh.material = this.bodyMaterial();
        if (this.bodyCount === 0) this.bodyGeo.instanceCount = 1;
        this.renderer.setRenderTarget(this.gbuffer);
        this.timer.begin('bodies');
        this.renderer.render(this.bodyScene, this.quadCam);
        this.timer.end();
        this.bodyGeo.instanceCount = this.bodyCount;
      }
      // shadows the bodies cast: all four cascades are fitted around the camera and redrawn every frame
      const sun = this.shadeU.uSunDir.value as THREE.Vector3;
      const l = this.lightU;
      const cast = o.bodyShadows && (this.bodyCount > 0 || first) && sun.y > 0.02;
      if (cast) {
        const csm = this.csm;
        const t = this.csmTarget;
        this.timer.begin('shadow');
        t.viewport.set(0, 0, csm.atlasW, csm.atlasH);
        this.renderer.setRenderTarget(t);
        this.renderer.clear(false, true, false);
        (this.bodyU.uEye.value as THREE.Vector3).set(cam.x, cam.y, cam.z);
        this.bodyMesh.material = this.csmMat;
        if (this.bodyCount === 0) this.bodyGeo.instanceCount = 1;
        for (let c = 0; c < csm.count; c++) {
          csm.fit(c, cam, sun, this.sunAxis);
          (this.csmU.uShadowMat.value as THREE.Matrix4).copy(csm.renderMat[c]);
          csm.viewport(c, t.viewport);
          this.renderer.setRenderTarget(t);
          this.renderer.render(this.bodyScene, this.quadCam);
        }
        this.bodyGeo.instanceCount = this.bodyCount;
        csm.refresh(cam);
        this.timer.end();
      }
      l.uCsmOn.value = cast && this.bodyCount > 0 ? 1 : 0;
      l.uGAlbedo.value = this.gbuffer.textures[0];
      l.uGNormal.value = this.gbuffer.textures[1];
      l.uGMisc.value = this.gbuffer.textures[2];
      l.uGDepth.value = this.gbuffer.depthTexture;
      this.pass('light', this.light, this.hdr);
    }
    this.tonemapU.uHdr.value = this.hdr.texture;
    this.pass('tonemap', this.tonemap, null);
    if (this.wireCount > 0 && !o.direct) {
      (this.bodyU.uEye.value as THREE.Vector3).set(cam.x, cam.y, cam.z);
      this.wireU.uGDepth.value = this.gbuffer.depthTexture;
      this.renderer.setRenderTarget(null);
      this.timer.begin('wire');
      this.renderer.render(this.wireScene, this.quadCam);
      this.timer.end();
    }
    if (first) {
      this.sync();
      this.compileMs = performance.now() - t0;
    }
    this.frame++;
  }

  /** Blocks until the GPU has finished everything submitted so far (gl.finish does not in Chrome). */
  sync(): void {
    const gl = this.gl;
    this.renderer.setRenderTarget(null);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.syncBuf);
  }
  private syncBuf = new Uint8Array(4);

  /** Pixels of the canvas (bottom-up rows) right after render(). */
  readPixels(x: number, y: number, w: number, h: number): Uint8Array {
    const gl = this.gl;
    const out = new Uint8Array(w * h * 4);
    this.renderer.setRenderTarget(null);
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  }

  gpuName(): string {
    const ext = this.gl.getExtension('WEBGL_debug_renderer_info');
    return ext ? String(this.gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : 'unknown';
  }
}

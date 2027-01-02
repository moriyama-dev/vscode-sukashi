// The page inside the preview: one WebGL scene that is updated in place
// whenever the extension reports a new build. The camera and the hidden /
// translucent state of each part survive every update.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import {
  type Boot,
  type CutAxis,
  describeMark,
  type FileEntry,
  fill,
  formatNumber,
  type HostMessage,
  type MarkInfo,
  type ModelInfo,
  type PartInfo,
  type PrintJob,
  type PrintList,
  type Progress,
  type SavedView,
  type Snapshot,
  type UiPrefs,
  type ViewerMessage,
} from '../shared/protocol';
import { type Bed, bedOf, CUSTOM, PRINTERS, type PrintSettings } from '../shared/printers';
import { estimate } from '../shared/progress';
import type { StringKey } from '../shared/strings';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const send = (message: ViewerMessage): void => vscode.postMessage(message);

const boot = JSON.parse(document.body.dataset.boot || '{}') as Boot;
/** The viewer of one file: there is no other file to switch to. */
const fixed = boot.fixed === true;
document.body.classList.toggle('fixed', fixed);

/** The text for a key, in the user's language, with {0}, {1}, ... filled in. */
function t(key: StringKey, ...args: (string | number)[]): string {
  return fill(boot.strings[key] ?? key, args);
}

function $<T extends HTMLElement = HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) {
    throw new Error(`Missing element ${selector}`);
  }
  return found;
}

// Fill in the text of the page. Line breaks in a text are kept (see style.css).
for (const el of document.querySelectorAll<HTMLElement>('[data-l]')) {
  el.textContent = t(el.dataset.l as StringKey);
}
for (const el of document.querySelectorAll<HTMLElement>('[data-l-title]')) {
  el.title = t(el.dataset.lTitle as StringKey);
}
for (const el of document.querySelectorAll<HTMLElement>('[data-l-aria]')) {
  el.setAttribute('aria-label', t(el.dataset.lAria as StringKey));
}
$('#error-title').textContent = t('error.title');

// Outside the editor there are no theme classes on <body>; follow the system instead.
const inEditor = /\bvscode-/.test(document.body.className);
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function applySystemTheme(): void {
  if (!inEditor) {
    document.body.classList.toggle('theme-dark', darkQuery.matches);
  }
}
applySystemTheme();

THREE.Object3D.DEFAULT_UP.set(0, 0, 1); // OpenSCAD is Z-up

const canvas = $<HTMLCanvasElement>('#view');

const PALETTE = ['#6b9bd1', '#e8a44a', '#7fbf7b', '#d9736a', '#a58bd4', '#5fbfbf', '#d4c45a', '#c98bb9'];
const GLASS_OPACITY = 0.16;
const EDGE_LIMIT = 300000; // triangles; above this the outline pass is skipped
const ISO = new THREE.Vector3(1, -1.25, 0.85);
const VIEWS: Record<string, THREE.Vector3> = {
  1: new THREE.Vector3(0, -1, 0),
  2: new THREE.Vector3(1, 0, 0),
  3: new THREE.Vector3(0, -0.0001, 1),
  4: new THREE.Vector3(0, 1, 0),
  5: new THREE.Vector3(-1, 0, 0),
  6: new THREE.Vector3(0, -0.0001, -1),
  0: ISO,
};
const AXES: Record<CutAxis, THREE.Vector3> = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 1, 0),
  z: new THREE.Vector3(0, 0, 1),
};

// ---- scene -------------------------------------------------------------------

let renderer: THREE.WebGLRenderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
} catch (err) {
  $('#error-title').textContent = t('error.webgl');
  $('#error').hidden = false;
  send({ type: 'ready', webgl: false });
  throw err;
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.localClippingEnabled = true;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
camera.position.copy(ISO).multiplyScalar(200);
scene.add(camera);

const hemi = new THREE.HemisphereLight(0xffffff, 0x7c828d, 1.5);
hemi.position.set(0, 0, 1);
scene.add(hemi);
const headlight = new THREE.DirectionalLight(0xffffff, 1.9);
headlight.position.set(0.4, 0.7, 1); // rides with the camera, so no side is ever dark
camera.add(headlight);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = false;
controls.zoomToCursor = true;
// The left button is handled below (see "orbit"), so that the view turns around the grabbed point.
controls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
controls.addEventListener('change', requestRender);

const partGroup = new THREE.Group();
scene.add(partGroup);
let grid: THREE.GridHelper | null = null;
let gridCell = 10;

let frameQueued = false;
function requestRender(): void {
  if (frameQueued) {
    return;
  }
  frameQueued = true;
  requestAnimationFrame(() => {
    frameQueued = false;
    renderer.render(scene, camera);
    placePin();
    placeTags();
    rememberCamera();
  });
}

// A colour from the style sheet, whatever notation it is written in there.
const probe = document.createElement('span');
probe.hidden = true;
document.body.append(probe);
function cssColor(name: string): THREE.Color {
  probe.style.color = `var(${name})`;
  const text = getComputedStyle(probe).color;
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(text);
  if (rgb) {
    return new THREE.Color().setRGB(
      Number(rgb[1]) / 255,
      Number(rgb[2]) / 255,
      Number(rgb[3]) / 255,
      THREE.SRGBColorSpace,
    );
  }
  const srgb = /^color\(srgb\s+([\d.e+-]+)\s+([\d.e+-]+)\s+([\d.e+-]+)/.exec(text);
  if (srgb) {
    return new THREE.Color().setRGB(Number(srgb[1]), Number(srgb[2]), Number(srgb[3]), THREE.SRGBColorSpace);
  }
  return new THREE.Color(0x808080);
}

function applyTheme(): void {
  scene.background = cssColor('--bg');
  rebuildGrid();
  for (const mark of markViews.values()) {
    mark.overlay?.material.color.copy(cssColor('--mark'));
  }
  applyVisuals();
}

function resize(): void {
  const width = window.innerWidth;
  const height = window.innerHeight;
  renderer.setSize(width, height, false);
  camera.aspect = width / Math.max(height, 1);
  camera.updateProjectionMatrix();
  requestRender();
}

// ---- model state -------------------------------------------------------------

interface Part {
  name: string;
  id: string;
  hash: string;
  triangles: number;
  color: THREE.Color;
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  edges: THREE.LineSegments<THREE.EdgesGeometry, THREE.LineBasicMaterial> | null;
  box: THREE.Box3;
}

interface View {
  hidden: Set<string>;
  glass: Set<string>;
  xray: boolean;
  cut: { axis: CutAxis | null; t: number; flip: boolean };
}

const parts = new Map<string, Part>();
let order: string[] = [];
let currentPath: string | null = null;
let modelBox = new THREE.Box3();
let modelVersion = 0;
let loadToken = 0;

const selection = new Set<string>();
const view: View = { hidden: new Set(), glass: new Set(), xray: false, cut: { axis: null, t: 0.5, flip: false } };
let undoStack: SavedView[] = [];
const cutPlane = new THREE.Plane();
let cutApplied = false;

function snapshotView(): SavedView {
  return { hidden: [...view.hidden], glass: [...view.glass], xray: view.xray, cut: { ...view.cut } };
}

function restoreView(saved: Partial<SavedView> | null): void {
  view.hidden = new Set(saved?.hidden ?? []);
  view.glass = new Set(saved?.glass ?? []);
  view.xray = Boolean(saved?.xray);
  view.cut = { axis: null, t: 0.5, flip: false, ...(saved?.cut ?? {}) };
}

function remember(): void {
  undoStack.push(snapshotView());
  if (undoStack.length > 60) {
    undoStack.shift();
  }
}

// The view of each model is kept by the extension. Dragging the cut slider
// changes it many times a second, so it is sent when things have settled.
let saveViewTimer: number | undefined;
function saveView(): void {
  if (!currentPath) {
    return;
  }
  window.clearTimeout(saveViewTimer);
  saveViewTimer = window.setTimeout(() => {
    if (currentPath) {
      send({ type: 'saveView', path: currentPath, view: snapshotView() });
    }
  }, 250);
}

// The camera is kept by the page itself, so that it is back after the preview
// tab was hidden or the window was reloaded.
interface PageState {
  path: string;
  position: number[];
  target: number[];
  pinned: number[] | null;
}
let rememberTimer: number | undefined;
function rememberCamera(): void {
  if (!currentPath || rememberTimer !== undefined) {
    return;
  }
  rememberTimer = window.setTimeout(() => {
    rememberTimer = undefined;
    if (currentPath) {
      const state: PageState = {
        path: currentPath,
        position: camera.position.toArray(),
        target: controls.target.toArray(),
        pinned: pinned ? pinned.toArray() : null,
      };
      vscode.setState(state);
    }
  }, 300);
}

function isGlass(name: string): boolean {
  return view.glass.has(name) || (view.xray && !selection.has(name));
}

function parseColor(text: string, index: number): THREE.Color {
  const value = (text || '').trim();
  const color = new THREE.Color(PALETTE[index % PALETTE.length]);
  if (!value) {
    return color;
  }
  const vector = /^\[\s*([\d.eE+-]+)\s*,\s*([\d.eE+-]+)\s*,\s*([\d.eE+-]+)/.exec(value);
  if (vector) {
    return color.setRGB(Number(vector[1]), Number(vector[2]), Number(vector[3]), THREE.SRGBColorSpace);
  }
  if (/^#[0-9a-f]{3,8}$/i.test(value)) {
    return color.set(value.slice(0, 7));
  }
  if (value.toLowerCase() in THREE.Color.NAMES) {
    return color.set(value.toLowerCase());
  }
  return color;
}

function parseStl(data: Uint8Array): Float32Array {
  const bytes = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = bytes.getUint32(80, true);
  const positions = new Float32Array(count * 9);
  let offset = 84;
  for (let i = 0; i < count; i++) {
    offset += 12; // facet normal; flat shading derives it on the GPU
    for (let k = 0; k < 9; k++) {
      positions[i * 9 + k] = bytes.getFloat32(offset, true);
      offset += 4;
    }
    offset += 2;
  }
  return positions;
}

function createPart(info: PartInfo, data: Uint8Array): Part {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(parseStl(data), 3));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  const material = new THREE.MeshStandardMaterial({
    roughness: 0.62,
    metalness: 0,
    flatShading: true,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData.name = info.name;
  partGroup.add(mesh);
  let edges: Part['edges'] = null;
  if (info.triangles <= EDGE_LIMIT) {
    edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry, 28),
      new THREE.LineBasicMaterial({ color: cssColor('--edge'), transparent: true, opacity: 0.4 }),
    );
    partGroup.add(edges);
  }
  return {
    name: info.name,
    id: info.id || '',
    hash: info.hash,
    triangles: info.triangles,
    color: new THREE.Color(),
    mesh,
    edges,
    box: geometry.boundingBox ?? new THREE.Box3(),
  };
}

function disposePart(part: Part): void {
  partGroup.remove(part.mesh);
  part.mesh.geometry.dispose();
  part.mesh.material.dispose();
  if (part.edges) {
    partGroup.remove(part.edges);
    part.edges.geometry.dispose();
    part.edges.material.dispose();
  }
}

function rebuildGrid(): void {
  if (grid) {
    scene.remove(grid);
    grid.geometry.dispose();
    grid.material.dispose();
  }
  let reach = 100;
  if (!modelBox.isEmpty()) {
    reach = Math.max(
      Math.abs(modelBox.min.x),
      Math.abs(modelBox.max.x),
      Math.abs(modelBox.min.y),
      Math.abs(modelBox.max.y),
      50,
    );
  }
  // Keep the squares readable on large assemblies: 10 mm squares up to a 800 mm bed, then 50 or 100 mm.
  gridCell = reach * 1.3 <= 400 ? 10 : reach * 1.3 <= 2000 ? 50 : 100;
  const half = Math.ceil((reach * 1.3) / (gridCell * 5)) * gridCell * 5;
  grid = new THREE.GridHelper(half * 2, (half * 2) / gridCell, cssColor('--grid-strong'), cssColor('--grid'));
  grid.rotation.x = Math.PI / 2; // GridHelper lies in XZ; the print bed is XY
  grid.position.z = -0.02;
  grid.material.transparent = true;
  grid.material.opacity = 0.7;
  grid.material.depthWrite = false;
  scene.add(grid);
}

// Meshes are asked for by name; the extension answers with the bytes.
const waitingMeshes = new Map<string, { resolve: (data: Uint8Array) => void; reject: (err: Error) => void }[]>();
function fetchMesh(hash: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const waiting = waitingMeshes.get(hash);
    if (waiting) {
      waiting.push({ resolve, reject });
    } else {
      waitingMeshes.set(hash, [{ resolve, reject }]);
      send({ type: 'getMesh', hash });
    }
  });
}

async function loadModel(model: ModelInfo, savedView: SavedView | null): Promise<void> {
  const token = ++loadToken;
  const fileChanged = model.path !== currentPath;
  const needed = model.parts.filter((info) => fileChanged || parts.get(info.name)?.hash !== info.hash);
  let buffers: Uint8Array[];
  try {
    buffers = await Promise.all(needed.map((info) => fetchMesh(info.hash)));
  } catch {
    return; // a newer build replaced these meshes; its state is on the way
  }
  if (token !== loadToken) {
    return;
  }

  const first = currentPath === null;
  if (fileChanged) {
    for (const part of parts.values()) {
      disposePart(part);
    }
    parts.clear();
    selection.clear();
    undoStack = [];
    pinned = null; // a point of the previous model means nothing in this one
    renderPin();
    currentPath = model.path;
    restoreView(savedView);
  }
  const names = new Set(model.parts.map((info) => info.name));
  for (const [name, part] of parts) {
    if (!names.has(name)) {
      disposePart(part);
      parts.delete(name);
      selection.delete(name);
    }
  }
  needed.forEach((info, i) => {
    const old = parts.get(info.name);
    if (old) {
      disposePart(old);
    }
    parts.set(info.name, createPart(info, buffers[i]));
  });
  order = model.parts.map((info) => info.name);
  model.parts.forEach((info, index) => {
    const part = parts.get(info.name);
    if (part) {
      part.id = info.id || '';
      part.color.copy(parseColor(info.color, index));
    }
  });

  modelBox = new THREE.Box3();
  for (const part of parts.values()) {
    modelBox.union(part.box);
  }
  rebuildGrid();
  syncMarks();
  applyVisuals();
  if (fileChanged || first) {
    fit(ISO);
    if (first) {
      restoreCamera(model.path);
    }
  }
  modelVersion += 1;
  renderPrint(); // an open print list may be out of date now
}

/** Puts the camera back where it was before the page was reloaded, if it was showing this model. */
function restoreCamera(modelPath: string): void {
  const saved = vscode.getState() as Partial<PageState> | null;
  if (!saved || saved.path !== modelPath || !Array.isArray(saved.position) || !Array.isArray(saved.target)) {
    return;
  }
  camera.position.fromArray(saved.position);
  controls.target.fromArray(saved.target);
  controls.update();
  if (Array.isArray(saved.pinned)) {
    pinned = new THREE.Vector3().fromArray(saved.pinned);
    renderPin();
  }
  requestRender();
}

// ---- visuals -----------------------------------------------------------------

function applyVisuals(): void {
  const cut = Boolean(view.cut.axis) && !modelBox.isEmpty();
  if (cut && view.cut.axis) {
    const axis = view.cut.axis;
    const position = modelBox.min[axis] + view.cut.t * (modelBox.max[axis] - modelBox.min[axis]);
    // Keeps the side below the position; "flip" keeps the other side.
    cutPlane.normal.copy(AXES[axis]).multiplyScalar(view.cut.flip ? 1 : -1);
    cutPlane.constant = view.cut.flip ? -position : position;
  }
  const planes = cut ? [cutPlane] : null;
  const planesChanged = cut !== cutApplied;
  cutApplied = cut;
  const edgeColor = cssColor('--edge');
  const accent = cssColor('--accent');

  for (const part of parts.values()) {
    const hidden = view.hidden.has(part.name);
    const glass = isGlass(part.name);
    const selected = selection.has(part.name);
    const material = part.mesh.material;
    part.mesh.visible = !hidden;
    material.color.copy(part.color);
    if (material.transparent !== glass) {
      material.transparent = glass;
      material.needsUpdate = true;
    }
    material.opacity = glass ? GLASS_OPACITY : 1;
    material.depthWrite = !glass;
    part.mesh.renderOrder = glass ? 2 : 0;
    material.emissive.set(selected ? 0x1d6fe0 : 0x000000);
    material.emissiveIntensity = selected ? 0.4 : 0;
    material.clippingPlanes = planes;
    if (planesChanged) {
      material.needsUpdate = true;
    }
    if (part.edges) {
      part.edges.visible = !hidden;
      part.edges.renderOrder = glass ? 3 : 1;
      part.edges.material.opacity = selected ? 1 : glass ? 0.22 : 0.4;
      part.edges.material.color.copy(selected ? accent : edgeColor);
      part.edges.material.clippingPlanes = planes;
      if (planesChanged) {
        part.edges.material.needsUpdate = true;
      }
    }
  }
  for (const mark of markViews.values()) {
    if (mark.overlay) {
      mark.overlay.visible = !view.hidden.has(mark.info.part);
      mark.overlay.material.clippingPlanes = planes;
      if (planesChanged) {
        mark.overlay.material.needsUpdate = true;
      }
    }
  }
  renderList();
  renderTools();
  renderCutBar();
  renderFooter();
  saveView();
  requestRender();
}

function visibleBox(): THREE.Box3 {
  const box = new THREE.Box3();
  for (const part of parts.values()) {
    if (!view.hidden.has(part.name)) {
      box.union(part.box);
    }
  }
  return box.isEmpty() ? modelBox : box;
}

function fit(direction: THREE.Vector3 | null): void {
  const box = visibleBox();
  if (box.isEmpty()) {
    return;
  }
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(sphere.radius, 0.001);
  const vertical = THREE.MathUtils.degToRad(camera.fov) / 2;
  const half = Math.min(vertical, Math.atan(Math.tan(vertical) * camera.aspect));
  const distance = (radius / Math.sin(half)) * 1.08;
  const dir = (direction ? direction.clone() : camera.position.clone().sub(controls.target)).normalize();
  controls.target.copy(sphere.center);
  camera.position.copy(sphere.center).addScaledVector(dir, distance);
  camera.near = Math.max(distance / 2000, 0.01);
  camera.far = distance * 60;
  camera.updateProjectionMatrix();
  controls.update();
  requestRender();
}

// ---- picking -----------------------------------------------------------------

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
type Hit = THREE.Intersection<THREE.Mesh>;

function pick(clientX: number, clientY: number): Hit | null {
  const rect = canvas.getBoundingClientRect();
  pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  camera.updateMatrixWorld(); // the camera may have moved since the last painted frame
  raycaster.setFromCamera(pointer, camera);
  const meshes: THREE.Mesh[] = [];
  for (const part of parts.values()) {
    if (part.mesh.visible) {
      meshes.push(part.mesh);
    }
  }
  const hits = raycaster
    .intersectObjects<THREE.Mesh>(meshes, false)
    .filter((hit) => !cutApplied || cutPlane.distanceToPoint(hit.point) >= 0);
  // A translucent part lets the click through to whatever is behind it.
  return hits.find((hit) => !isGlass(hit.object.userData.name as string)) ?? hits[0] ?? null;
}

// ---- orbit -------------------------------------------------------------------

// Dragging with the left button turns the view around the point that was
// grabbed, which stays under the cursor. A drag that starts on empty space
// turns the view around the middle of the visible parts.
// A double click on a part pins the centre there: every drag then turns the
// view around that point, wherever it starts, until the pin is released.
const UP = new THREE.Vector3(0, 0, 1);
const MIN_POLAR = 1e-4;
const DRAG_START = 4; // pixels the pointer must travel before a press becomes a drag
let orbit: { id: number; x: number; y: number; pivot: THREE.Vector3 | null } | null = null;
let pinned: THREE.Vector3 | null = null; // the pinned centre of rotation

function orbitAround(pivot: THREE.Vector3, dx: number, dy: number): void {
  const turn = (2 * Math.PI) / Math.max(canvas.clientHeight, 1);
  const offset = camera.position.clone().sub(controls.target);
  const polar = offset.angleTo(UP);
  const pitch = THREE.MathUtils.clamp(polar - dy * turn, MIN_POLAR, Math.PI - MIN_POLAR) - polar;
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  const rotation = new THREE.Quaternion()
    .setFromAxisAngle(UP, -dx * turn)
    .multiply(new THREE.Quaternion().setFromAxisAngle(right, pitch));
  // The camera and the point it looks at swing together, so the view does not jump.
  for (const point of [camera.position, controls.target]) {
    point.sub(pivot).applyQuaternion(rotation).add(pivot);
  }
  controls.update();
  requestRender();
}

/** Moves an element of the page onto a point of the model. Returns false when the point is out of sight. */
function placeMarker(marker: HTMLElement, point: THREE.Vector3): boolean {
  const rect = canvas.getBoundingClientRect();
  camera.updateMatrixWorld();
  const at = point.clone().project(camera);
  marker.style.left = `${rect.left + ((at.x + 1) / 2) * rect.width}px`;
  marker.style.top = `${rect.top + ((1 - at.y) / 2) * rect.height}px`;
  return at.z >= -1 && at.z <= 1;
}

function showPivot(pivot: THREE.Vector3): void {
  $('#pivot').hidden = !placeMarker($('#pivot'), pivot);
}

// Runs after every painted frame, so the mark follows the pinned point as the view moves.
function placePin(): void {
  $('#pin').hidden = !pinned || !placeMarker($('#pin'), pinned);
}

function renderPin(): void {
  $('#hint-turn').textContent = t(pinned ? 'mouse.turn.pin' : 'mouse.turn.grab');
  $('#btn-unpin').hidden = !pinned;
  requestRender();
}

function pinAt(point: THREE.Vector3): void {
  pinned = point.clone();
  // Slide the view so that the pinned point sits in the middle of the screen.
  camera.position.add(point).sub(controls.target);
  controls.target.copy(point);
  controls.update();
  renderPin();
  hint(t('hint.pinned'));
}

function unpin(): void {
  if (!pinned) {
    return;
  }
  pinned = null;
  renderPin();
  hint(t('hint.unpinned'));
}

function endOrbit(): void {
  orbit = null;
  $('#pivot').hidden = true;
}

let downAt: { x: number; y: number; time: number } | null = null;
canvas.addEventListener('pointerdown', (event) => {
  canvas.focus();
  downAt = event.button === 0 ? { x: event.clientX, y: event.clientY, time: performance.now() } : null;
  endOrbit();
  if (event.button === 0 && event.pointerType !== 'touch') {
    orbit = { id: event.pointerId, x: event.clientX, y: event.clientY, pivot: null };
  }
});
canvas.addEventListener('pointermove', (event) => {
  if (!orbit || event.pointerId !== orbit.id) {
    return;
  }
  if (!(event.buttons & 1)) {
    endOrbit();
    return;
  }
  const dx = event.clientX - orbit.x;
  const dy = event.clientY - orbit.y;
  if (!orbit.pivot) {
    if (Math.hypot(dx, dy) < DRAG_START) {
      return;
    }
    if (pinned) {
      orbit.pivot = pinned.clone();
    } else {
      const hit = pick(orbit.x, orbit.y);
      orbit.pivot = hit ? hit.point.clone() : visibleBox().getCenter(new THREE.Vector3());
      showPivot(orbit.pivot);
    }
  }
  orbit.x = event.clientX;
  orbit.y = event.clientY;
  orbitAround(orbit.pivot, dx, dy);
});
canvas.addEventListener('pointercancel', endOrbit);
canvas.addEventListener('pointerup', (event) => {
  endOrbit();
  if (!downAt || event.button !== 0) {
    return;
  }
  const moved = Math.hypot(event.clientX - downAt.x, event.clientY - downAt.y);
  const quick = performance.now() - downAt.time < 600;
  downAt = null;
  if (moved > 5 || !quick) {
    return; // that was a drag
  }
  const hit = pick(event.clientX, event.clientY);
  if (markMode || event.altKey) {
    markAt(hit);
  } else {
    select(hit ? (hit.object.userData.name as string) : null, event.shiftKey);
  }
});
// Double click on a part: pin the centre of rotation there. On empty space: release it.
canvas.addEventListener('dblclick', (event) => {
  if (markMode || event.altKey) {
    return;
  }
  const hit = pick(event.clientX, event.clientY);
  if (hit) {
    pinAt(hit.point);
  } else {
    unpin();
  }
});
canvas.addEventListener('contextmenu', (event) => event.preventDefault());

function select(name: string | null, additive: boolean): void {
  if (!name) {
    if (!additive) {
      selection.clear();
    }
  } else if (additive) {
    if (selection.has(name)) {
      selection.delete(name);
    } else {
      selection.add(name);
    }
  } else if (selection.size === 1 && selection.has(name)) {
    selection.clear();
  } else {
    selection.clear();
    selection.add(name);
  }
  applyVisuals();
}

// ---- marks -------------------------------------------------------------------

// A mark names one face of a part ("P9-1"), so that somebody can point at a
// spot and say which one they mean. The extension works out which triangles
// belong to the face; this page colours them and hangs a tag on the spot.

interface MarkView {
  info: MarkInfo;
  /** The mesh the overlay was built for. A rebuilt part needs a new overlay. */
  hash: string | null;
  overlay: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> | null;
  tag: HTMLButtonElement;
  point: THREE.Vector3;
}

const markViews = new Map<string, MarkView>(); // by "part\nnumber"
let marks: MarkInfo[] = [];
let markMode = false;
let announceNewMark = false;

const markKey = (part: string, n: number): string => `${part}\n${n}`;

function markText(info: MarkInfo): string {
  return describeMark(info, {
    flat: boot.strings['describe.flat'],
    curved: boot.strings['describe.curved'],
    lost: boot.strings['describe.lost'],
  });
}

function disposeOverlay(mark: MarkView): void {
  if (mark.overlay) {
    partGroup.remove(mark.overlay);
    mark.overlay.geometry.dispose();
    mark.overlay.material.dispose();
    mark.overlay = null;
  }
  mark.hash = null;
}

/** Brings the coloured faces and the tags in line with the marks of the current state. */
function syncMarks(): void {
  const wanted = new Set(marks.map((info) => markKey(info.part, info.n)));
  for (const [key, mark] of markViews) {
    if (!wanted.has(key)) {
      disposeOverlay(mark);
      mark.tag.remove();
      markViews.delete(key);
    }
  }
  for (const info of marks) {
    const key = markKey(info.part, info.n);
    let mark = markViews.get(key);
    if (!mark) {
      const tag = document.createElement('button');
      tag.className = 'tag';
      tag.addEventListener('click', () => send({ type: 'copy', text: markText(markViews.get(key)?.info ?? info) }));
      $('#tags').append(tag);
      mark = { info, hash: null, overlay: null, tag, point: new THREE.Vector3() };
      markViews.set(key, mark);
      if (announceNewMark) {
        announceNewMark = false;
        hint(t('hint.marked', info.id));
      }
    }
    mark.info = info;
    mark.point.fromArray(info.point);
    mark.tag.textContent = info.id;
    mark.tag.title = t('mark.id.title');
    const part = parts.get(info.part);
    if (!info.face || !part) {
      disposeOverlay(mark);
    } else if (mark.hash !== part.hash) {
      disposeOverlay(mark);
      mark.hash = part.hash;
      send({ type: 'getFace', part: info.part, hash: part.hash, n: info.n });
    }
  }
  requestRender();
}

function showFace(partName: string, hash: string, n: number, triangles: Uint32Array | null): void {
  const mark = markViews.get(markKey(partName, n));
  const part = parts.get(partName);
  if (!mark || !part || part.hash !== hash || mark.hash !== hash || !triangles) {
    return;
  }
  const source = part.mesh.geometry.getAttribute('position').array as Float32Array;
  const positions = new Float32Array(triangles.length * 9);
  triangles.forEach((triangle, i) => {
    positions.set(source.subarray(triangle * 9, triangle * 9 + 9), i * 9);
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const material = new THREE.MeshBasicMaterial({
    color: cssColor('--mark'),
    transparent: true,
    opacity: 0.62,
    depthWrite: false,
    side: THREE.DoubleSide,
    // Drawn a hair in front of the part, so the two do not flicker.
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  if (mark.overlay) {
    disposeOverlay(mark);
    mark.hash = hash;
  }
  mark.overlay = new THREE.Mesh(geometry, material);
  mark.overlay.renderOrder = 4;
  mark.overlay.visible = !view.hidden.has(partName);
  mark.overlay.material.clippingPlanes = cutApplied ? [cutPlane] : null;
  partGroup.add(mark.overlay);
  requestRender();
}

// Runs after every painted frame, like placePin.
function placeTags(): void {
  for (const mark of markViews.values()) {
    const shown =
      Boolean(mark.info.face) &&
      parts.has(mark.info.part) &&
      !view.hidden.has(mark.info.part) &&
      (!cutApplied || cutPlane.distanceToPoint(mark.point) >= 0) &&
      placeMarker(mark.tag, mark.point);
    mark.tag.hidden = !shown;
  }
}

function markAt(hit: Hit | null): void {
  const name = hit?.object.userData.name as string | undefined;
  const part = name ? parts.get(name) : undefined;
  if (!hit || !part || hit.faceIndex === null || hit.faceIndex === undefined) {
    hint(t('hint.mark.miss'));
    return;
  }
  announceNewMark = true;
  send({
    type: 'addMark',
    part: part.name,
    hash: part.hash,
    triangle: hit.faceIndex,
    point: hit.point.toArray(),
  });
}

function setMarkMode(on: boolean): void {
  markMode = on;
  canvas.classList.toggle('marking', on);
  renderTools();
  renderFooter();
}

// ---- actions -----------------------------------------------------------------

function hideSelected(): void {
  if (!selection.size) {
    hint(t('hint.select.first'));
    return;
  }
  remember();
  for (const name of selection) {
    view.hidden.add(name);
  }
  selection.clear();
  applyVisuals();
}

function toggleGlassSelected(): void {
  if (!selection.size) {
    hint(t('hint.select.first'));
    return;
  }
  remember();
  const allGlass = [...selection].every((name) => view.glass.has(name));
  for (const name of selection) {
    if (allGlass) {
      view.glass.delete(name);
    } else {
      view.glass.add(name);
    }
  }
  applyVisuals();
}

function isolateSelected(): void {
  const others = order.filter((name) => !selection.has(name));
  const isolated = selection.size > 0 && others.every((name) => view.hidden.has(name));
  if (!selection.size && !view.hidden.size) {
    hint(t('hint.select.first'));
    return;
  }
  remember();
  if (isolated || !selection.size) {
    view.hidden.clear();
  } else {
    view.hidden = new Set(others);
  }
  applyVisuals();
}

function toggleXray(): void {
  remember();
  view.xray = !view.xray;
  applyVisuals();
}

// Removes the half that is nearer to the camera, so the cut face looks at the viewer.
function flipFacingCamera(axis: CutAxis): boolean {
  return camera.position[axis] < controls.target[axis];
}

function cycleCut(): void {
  remember();
  const steps: (CutAxis | null)[] = [null, 'x', 'y', 'z'];
  const axis = steps[(steps.indexOf(view.cut.axis) + 1) % steps.length];
  view.cut.axis = axis;
  if (axis) {
    view.cut.flip = flipFacingCamera(axis);
  }
  applyVisuals();
}

function setCut(change: Partial<View['cut']>): void {
  Object.assign(view.cut, change);
  view.cut.t = Math.min(1, Math.max(0, view.cut.t));
  applyVisuals();
}

function undo(): void {
  const saved = undoStack.pop();
  if (!saved) {
    hint(t('hint.undo.none'));
    return;
  }
  restoreView(saved);
  applyVisuals();
}

function resetView(): void {
  if (!view.hidden.size && !view.glass.size && !view.xray && !view.cut.axis && !selection.size) {
    return;
  }
  remember();
  restoreView(null);
  selection.clear();
  applyVisuals();
}

function setHidden(name: string, hidden: boolean): void {
  remember();
  if (hidden) {
    view.hidden.add(name);
  } else {
    view.hidden.delete(name);
  }
  applyVisuals();
}

function setGlass(name: string, glass: boolean): void {
  remember();
  if (glass) {
    view.glass.add(name);
  } else {
    view.glass.delete(name);
  }
  applyVisuals();
}

window.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  if (!$('#settings').hidden) {
    if (event.key === 'Escape') {
      closeSettings();
    }
    return; // the checkboxes keep Space and Tab; the viewer's keys wait until the panel is closed
  }
  if (!$('#print').hidden) {
    if (event.key === 'Escape') {
      closePrint();
    }
    return;
  }
  const target = event.target as HTMLElement | null;
  const tag = target?.tagName;
  if (tag === 'SELECT' || tag === 'TEXTAREA') {
    return;
  }
  const arrow = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
  if (tag === 'INPUT' && ((target as HTMLInputElement).type !== 'range' || arrow)) {
    return;
  }
  if (!$('#help').hidden && event.key !== '?') {
    $('#help').hidden = true;
    if (event.key === 'Escape') {
      return;
    }
  }
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (arrow) {
    if (!view.cut.axis) {
      return;
    }
    const step = (event.shiftKey ? 0.05 : 0.01) * (event.key === 'ArrowLeft' ? -1 : 1);
    setCut({ t: view.cut.t + step });
  } else if (key === 'Escape' && markMode) {
    setMarkMode(false);
  } else if (key === 'h') {
    hideSelected();
  } else if (key === 't') {
    toggleGlassSelected();
  } else if (key === 'i') {
    isolateSelected();
  } else if (key === 'x') {
    toggleXray();
  } else if (key === 'c') {
    cycleCut();
  } else if (key === 'm') {
    setMarkMode(!markMode);
  } else if (key === 'z') {
    undo();
  } else if (key === 'f') {
    fit(null);
  } else if (key === 'Escape') {
    resetView();
  } else if (key === '?') {
    $('#help').hidden = !$('#help').hidden;
  } else if (key in VIEWS) {
    fit(VIEWS[key]);
  } else {
    return;
  }
  event.preventDefault();
});

// ---- panels ------------------------------------------------------------------

function renderList(): void {
  const list = $('#parts');
  list.replaceChildren();
  for (const name of order) {
    const part = parts.get(name);
    if (!part) {
      continue;
    }
    const hidden = view.hidden.has(name);
    const item = document.createElement('li');
    item.dataset.name = name;
    item.dataset.id = part.id;
    item.classList.toggle('selected', selection.has(name));
    item.classList.toggle('off', hidden);

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = !hidden;
    box.title = t('part.show.title');
    box.addEventListener('click', (event) => event.stopPropagation());
    box.addEventListener('change', () => setHidden(name, !box.checked));

    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.background = `#${part.color.getHexString()}`;

    const id = document.createElement('button');
    id.className = 'pid';
    id.textContent = part.id;
    id.hidden = !part.id;
    id.title = t('part.id.title', `${part.id} ${name}`);
    id.addEventListener('click', (event) => {
      event.stopPropagation();
      send({ type: 'copy', text: `${part.id} ${name}` });
    });

    const label = document.createElement('span');
    label.className = 'name';
    label.textContent = name;
    label.title = t('part.name.title', `${part.id} ${name}`, part.triangles.toLocaleString());

    const glass = document.createElement('button');
    glass.className = 'glass';
    glass.textContent = t('part.glass');
    glass.title = t('part.glass.title');
    glass.setAttribute('aria-pressed', String(view.glass.has(name)));
    glass.addEventListener('click', (event) => {
      event.stopPropagation();
      setGlass(name, !view.glass.has(name));
    });

    item.append(box, swatch, id, label, glass);
    item.addEventListener('click', (event) => select(name, event.shiftKey));
    list.append(item);

    for (const info of marks) {
      if (info.part === name) {
        list.append(markRow(info));
      }
    }
  }
  $<HTMLButtonElement>('#btn-stl').disabled = selection.size !== 1;
}

function markRow(info: MarkInfo): HTMLLIElement {
  const row = document.createElement('li');
  row.className = 'mark';
  row.dataset.mark = info.id;
  row.classList.toggle('lost', !info.face);

  const id = document.createElement('button');
  id.className = 'pid';
  id.textContent = info.id;
  id.title = t('mark.id.title');
  id.addEventListener('click', () => send({ type: 'copy', text: markText(info) }));

  const label = document.createElement('span');
  label.className = 'name';
  label.textContent = info.face
    ? t('mark.row', t(info.face.kind === 'flat' ? 'mark.flat' : 'mark.curved'), formatNumber(info.face.area))
    : t('mark.lost');
  label.title = markText(info);

  const remove = document.createElement('button');
  remove.className = 'remove';
  remove.textContent = '×';
  remove.title = t('mark.remove.title');
  remove.addEventListener('click', () => send({ type: 'removeMark', part: info.part, n: info.n }));

  row.append(id, label, remove);
  return row;
}

function renderCutBar(): void {
  const bar = $('#cutbar');
  bar.hidden = !view.cut.axis;
  if (!view.cut.axis || modelBox.isEmpty()) {
    return;
  }
  const axis = view.cut.axis;
  for (const button of bar.querySelectorAll<HTMLButtonElement>('#cut-axis button')) {
    button.classList.toggle('on', button.dataset.axis === axis);
  }
  $<HTMLInputElement>('#cut-pos').value = String(Math.round(view.cut.t * 1000));
  const position = modelBox.min[axis] + view.cut.t * (modelBox.max[axis] - modelBox.min[axis]);
  $('#cut-value').textContent = t('cut.value', axis.toUpperCase(), formatNumber(position));
}

function formatBox(box: THREE.Box3): string {
  const size = box.getSize(new THREE.Vector3());
  return t('footer.box', formatNumber(size.x), formatNumber(size.y), formatNumber(size.z));
}

function renderFooter(): void {
  let text = modelBox.isEmpty() ? '' : t('footer.total', formatBox(modelBox), gridCell);
  if (selection.size) {
    const box = new THREE.Box3();
    for (const name of selection) {
      const part = parts.get(name);
      if (part) {
        box.union(part.box);
      }
    }
    const labels = [...selection].map((name) => `${parts.get(name)?.id ?? ''} ${name}`.trim());
    if (!box.isEmpty()) {
      text += t('footer.sep') + t('footer.selected', labels.join(t('footer.join')), formatBox(box));
    }
  }
  $('#dims').textContent = text;

  const modes: string[] = [];
  if (markMode) {
    modes.push(t('mode.mark'));
  }
  const hiddenCount = order.filter((name) => view.hidden.has(name)).length;
  if (hiddenCount) {
    modes.push(t('mode.hidden', hiddenCount));
  }
  if (view.xray) {
    modes.push(t('mode.xray'));
  }
  if (view.cut.axis) {
    modes.push(t('act.cut.axis', view.cut.axis.toUpperCase()));
  }
  modes.push(t('mode.help'));
  $('#modes').textContent = modes.join(t('mode.join'));
}

let hintTimer: number | undefined;
function hint(text: string, ms = 2500): void {
  $('#modes').textContent = text;
  window.clearTimeout(hintTimer);
  hintTimer = window.setTimeout(renderFooter, ms);
}

// ---- toolbar and settings ----------------------------------------------------

// Every button here does what its key does. The buttons are a reminder, so
// each of the three groups can be switched off in the settings.
const ACTIONS: Record<string, () => void> = {
  hide: hideSelected,
  glass: toggleGlassSelected,
  isolate: isolateSelected,
  xray: toggleXray,
  cut: cycleCut,
  mark: () => setMarkMode(!markMode),
  undo,
  reset: resetView,
};

function renderTools(): void {
  const tool = (name: string): HTMLButtonElement => $<HTMLButtonElement>(`#tools-parts [data-act="${name}"]`);
  const hiddenCount = order.filter((name) => view.hidden.has(name)).length;
  tool('hide').disabled = selection.size === 0;
  tool('glass').disabled = selection.size === 0;
  tool('isolate').disabled = selection.size === 0 && hiddenCount === 0;
  tool('undo').disabled = undoStack.length === 0;
  tool('xray').setAttribute('aria-pressed', String(view.xray));
  tool('cut').setAttribute('aria-pressed', String(Boolean(view.cut.axis)));
  tool('mark').setAttribute('aria-pressed', String(markMode));
  const cutLabel = tool('cut').querySelector('span');
  if (cutLabel) {
    cutLabel.textContent = view.cut.axis ? t('act.cut.axis', view.cut.axis.toUpperCase()) : t('act.cut');
  }
}

$('#tools-view').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-view]');
  if (!button) {
    return;
  }
  const wanted = button.dataset.view ?? '';
  fit(wanted === 'fit' ? null : VIEWS[wanted]);
  canvas.focus();
});
$('#btn-unpin').addEventListener('click', () => {
  unpin();
  canvas.focus();
});
$('#tools-parts').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
  if (!button) {
    return;
  }
  ACTIONS[button.dataset.act ?? '']?.();
  canvas.focus();
});

const ui: UiPrefs = {
  views: boot.ui?.views !== false,
  actions: boot.ui?.actions !== false,
  mouse: boot.ui?.mouse !== false,
};

function applyUi(): void {
  $('#tools-view').hidden = !ui.views;
  $('#tools-parts').hidden = !ui.actions;
  $('#toolbar').hidden = !ui.views && !ui.actions;
  $('#mouse-hints').hidden = !ui.mouse;
  $<HTMLInputElement>('#show-views').checked = ui.views;
  $<HTMLInputElement>('#show-actions').checked = ui.actions;
  $<HTMLInputElement>('#show-mouse').checked = ui.mouse;
}

const UI_BOXES: [string, keyof UiPrefs][] = [
  ['#show-views', 'views'],
  ['#show-actions', 'actions'],
  ['#show-mouse', 'mouse'],
];
for (const [id, key] of UI_BOXES) {
  $(id).addEventListener('change', () => {
    ui[key] = $<HTMLInputElement>(id).checked;
    send({ type: 'saveUi', ui: { ...ui } });
    applyUi();
  });
}

function closeSettings(): void {
  $('#settings').hidden = true;
  $('#btn-settings').focus();
}

$('#btn-settings').addEventListener('click', () => {
  $('#help').hidden = true;
  $('#settings').hidden = false;
  $('#settings-close').focus();
});
$('#settings-close').addEventListener('click', closeSettings);
$('#settings').addEventListener('click', (event) => {
  if (event.target === $('#settings')) {
    closeSettings();
  }
});

$('#btn-reset').addEventListener('click', resetView);
$('#btn-help').addEventListener('click', () => {
  $('#help').hidden = !$('#help').hidden;
});
$('#help-close').addEventListener('click', () => {
  $('#help').hidden = true;
});
$('#help').addEventListener('click', (event) => {
  if (event.target === $('#help')) {
    $('#help').hidden = true;
  }
});
$('#cut-axis').addEventListener('click', (event) => {
  const axis = (event.target as HTMLElement).dataset.axis as CutAxis | undefined;
  if (axis) {
    remember();
    setCut({ axis, flip: flipFacingCamera(axis) });
  }
});
$('#cut-pos').addEventListener('input', () => setCut({ t: Number($<HTMLInputElement>('#cut-pos').value) / 1000 }));
$('#cut-flip').addEventListener('click', () => {
  remember();
  setCut({ flip: !view.cut.flip });
});
$('#cut-off').addEventListener('click', () => {
  remember();
  setCut({ axis: null });
});

$('#btn-stl').addEventListener('click', () => {
  const [name] = selection;
  const part = parts.get(name);
  if (part) {
    send({ type: 'saveStl', hash: part.hash, name });
  }
});

$('#btn-export').addEventListener('click', () => {
  $<HTMLButtonElement>('#btn-export').disabled = true; // until the extension answers
  send({ type: 'export3mf' });
});

// The window button: into a window of the page's own, or back among the other editors.
let floating = false;
function showFloating(value: boolean): void {
  floating = value;
  document.body.classList.toggle('floating', floating);
  const label = floating ? t('window.main') : t('window.new');
  $('#btn-window').title = label;
  $('#btn-window').setAttribute('aria-label', label);
}
showFloating(false);
$('#btn-window').addEventListener('click', () => {
  send({ type: 'move', to: floating ? 'mainWindow' : 'newWindow' });
});

// ---- print jobs --------------------------------------------------------------

// What is on screen is divided into jobs of one plate each. The extension works
// them out and keeps them; the page shows them and says which one goes next.
let printSettings: PrintSettings = boot.print;
let printList: PrintList | null = null;
/** What the page is waiting for, as a text, or null. */
let printWait: string | null = null;
let printPath = '';
/** Requests without an answer yet. Only the last answer counts: an earlier one knows nothing of what was typed since. */
let printAsked = 0;

function askPrint(message: ViewerMessage): void {
  printAsked += 1;
  send(message);
}

/** What is on screen is what goes: hidden parts stay behind. */
function shownParts(): string[] {
  return order.filter((name) => !view.hidden.has(name));
}

function choosePrint(change: Partial<PrintSettings>): void {
  printSettings = { ...printSettings, ...change };
  const open = !$('#print').hidden;
  if (open && bedOf(printSettings)) {
    printWait = t('print.working');
  }
  // Outside the list this only changes the setting, so no part is named.
  askPrint({ type: 'setPrint', settings: printSettings, only: open ? shownParts() : [] });
  renderPrint();
}

// The printer can be chosen in two places: in the settings, and above the print jobs.
const printerBoxes = [...document.querySelectorAll<HTMLElement>('.printer-box')].map((box) => {
  const select = document.createElement('select');
  select.setAttribute('aria-label', t('print.printer'));
  select.append(
    new Option(t('print.printer.none'), ''),
    ...PRINTERS.map((printer) => new Option(printer.name, printer.id)),
    new Option(t('print.printer.custom'), CUSTOM),
  );
  select.addEventListener('change', () => choosePrint({ printer: select.value }));
  const room = document.createElement('span');
  room.className = 'room';
  const sizes = document.createElement('div');
  sizes.className = 'sizes';
  const inputs = (
    [
      ['width', t('print.width')],
      ['depth', t('print.depth')],
      ['height', t('print.height')],
    ] as const
  ).map(([key, text]) => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '20';
    input.max = '3000';
    input.addEventListener('change', () => {
      if (input.value && input.checkValidity()) {
        choosePrint({ size: { ...printSettings.size, [key]: input.valueAsNumber } });
      } else {
        input.value = String(printSettings.size[key]);
      }
    });
    label.append(text, input, 'mm');
    sizes.append(label);
    return { key, input };
  });
  box.append(select, room, sizes);
  return { select, room, sizes, inputs };
});

const SVG = 'http://www.w3.org/2000/svg';
function svg<K extends keyof SVGElementTagNameMap>(
  name: K,
  attributes: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const element = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) {
    element.setAttribute(key, String(value));
  }
  return element;
}

/** A plate seen from above, with the front at the bottom. */
function plateView(job: PrintJob, bed: Bed, label: string): SVGSVGElement {
  const picture = svg('svg', { viewBox: `-2 -2 ${bed.width + 4} ${bed.depth + 4}`, role: 'img', 'aria-label': label });
  picture.append(svg('rect', { class: 'bed', width: bed.width, height: bed.depth, rx: 4 }));
  for (const rect of bed.excluded) {
    picture.append(
      svg('rect', {
        class: 'keep-out',
        x: rect.x0,
        y: bed.depth - rect.y1,
        width: rect.x1 - rect.x0,
        height: rect.y1 - rect.y0,
      }),
    );
  }
  for (const piece of job.pieces) {
    const part = parts.get(piece.part);
    const loops = piece.shape.map((loop) => `M${loop.map(([x, y]) => `${x},${bed.depth - y}`).join('L')}Z`);
    const shape = svg('path', { d: loops.join(''), 'fill-rule': 'evenodd' });
    shape.style.fill = part ? `#${part.color.getHexString()}` : 'var(--muted)';
    const title = svg('title', {});
    title.textContent = pieceText(piece);
    shape.append(title);
    picture.append(shape);
  }
  // The IDs go on top of every shape, where there is room to read them.
  for (const piece of job.pieces) {
    const id = parts.get(piece.part)?.id ?? '';
    const middle = [0, 1].map((k) => {
      const values = piece.outline.map((point) => point[k]);
      return (Math.min(...values) + Math.max(...values)) / 2;
    });
    const height = Math.min(bed.width / 14, piece.size.width / (id.length * 0.62), piece.size.depth * 0.8);
    if (id && height > bed.width / 40) {
      const text = svg('text', { x: middle[0], y: bed.depth - middle[1], 'font-size': height });
      text.textContent = id;
      picture.append(text);
    }
  }
  return picture;
}

function pieceText({ part, name, size }: PrintJob['pieces'][number]): string {
  const label = `${parts.get(part)?.id ?? ''} ${name}`.trim();
  return t('print.piece', label, ...[size.width, size.depth, size.height].map((value) => Math.round(value * 10) / 10));
}

function jobRow(job: PrintJob, index: number, next: boolean, bed: Bed): HTMLLIElement {
  const row = document.createElement('li');
  row.dataset.job = String(index + 1);
  row.classList.toggle('sent', Boolean(job.sentAt));
  row.classList.toggle('next', next);

  const text = document.createElement('div');
  text.className = 'job-text';
  const head = document.createElement('div');
  head.className = 'job-head';
  const title = document.createElement('b');
  title.textContent = t('print.job', index + 1);
  const state = document.createElement('span');
  state.className = 'job-state';
  state.textContent = job.sentAt
    ? t(
        'print.sent',
        new Date(job.sentAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short', hour12: false }),
      )
    : next
      ? t('print.next')
      : '';
  head.append(title, state);
  const list = document.createElement('ul');
  for (const piece of job.pieces) {
    const item = document.createElement('li');
    item.textContent = `${parts.get(piece.part)?.id ?? ''} ${piece.name}`.trim();
    item.title = pieceText(piece);
    list.append(item);
  }
  const tall = document.createElement('small');
  tall.textContent = t('print.tall', Math.round(job.height * 10) / 10);
  text.append(head, list, tall);
  if (job.nudge) {
    const nudge = document.createElement('p');
    nudge.className = 'nudge';
    nudge.textContent = t('print.nudge');
    text.append(nudge);
  }
  const open = document.createElement('button');
  open.className = 'job-open';
  open.classList.toggle('primary', next);
  open.textContent = job.sentAt ? t('print.again') : t('print.open');
  open.disabled = printWait !== null;
  open.addEventListener('click', () => {
    printWait = t('print.sending');
    askPrint({ type: 'sendJob', job: job.id });
    renderPrint();
  });
  text.append(open);
  row.append(plateView(job, bed, t('print.plate', index + 1)), text);
  return row;
}

/** Whether the list was made of something else than what is on screen now. */
function printIsStale(list: PrintList): boolean {
  const shown = shownParts().map((name) => `${parts.get(name)?.hash ?? ''} ${name}`);
  return list.parts.map(({ name, hash }) => `${hash} ${name}`).join('\n') !== shown.join('\n');
}

function renderPrint(): void {
  const bed = bedOf(printSettings);
  for (const { select, room, sizes, inputs } of printerBoxes) {
    select.value = printSettings.printer;
    room.textContent = bed ? t('print.room', bed.middle.width, bed.middle.depth, bed.middle.height) : '';
    sizes.hidden = printSettings.printer !== CUSTOM;
    for (const { key, input } of inputs) {
      if (input !== document.activeElement) {
        input.value = String(printSettings.size[key]); // what is being typed is left alone
      }
    }
  }
  $<HTMLInputElement>('#print-flat').checked = printSettings.layFlat;
  $<HTMLInputElement>('#print-split').checked = printSettings.split;
  if ($('#print').hidden) {
    return;
  }
  const list = bed ? printList : null;
  const jobs = list?.jobs ?? [];
  const waiting = printWait !== null;
  const sent = jobs.filter((job) => job.sentAt).length;
  $('#print-options').hidden = !bed;
  $('#print-summary').textContent =
    printWait ??
    (!bed
      ? t('print.choose')
      : !list
        ? shownParts().length
          ? ''
          : t('print.none')
        : jobs.length && sent === jobs.length
          ? t('print.alldone', jobs.length)
          : t(
              'print.summary',
              jobs.length,
              jobs.reduce((sum, job) => sum + job.pieces.length, 0),
              sent,
            ));
  $('#print-stale').hidden = waiting || !list || !shownParts().length || !printIsStale(list);
  const next = jobs.findIndex((job) => !job.sentAt);
  $('#print-jobs').replaceChildren(...(bed ? jobs.map((job, i) => jobRow(job, i, i === next, bed)) : []));
  $('#print-jobs').classList.toggle('waiting', waiting);
  $('#print-toobig').hidden = !list?.tooBig.length;
  $('#print-toobig ul').replaceChildren(
    ...(list?.tooBig ?? []).map(({ name, size }) => {
      const item = document.createElement('li');
      const sides = [size.width, size.depth, size.height].map((value) => Math.round(value * 10) / 10);
      item.textContent = t('print.piece', name, ...sides);
      return item;
    }),
  );
  $<HTMLButtonElement>('#print-clear').disabled = waiting || !list;
  $<HTMLInputElement>('#print-flat').disabled = waiting;
  $<HTMLInputElement>('#print-split').disabled = waiting;
  for (const { select } of printerBoxes) {
    select.disabled = waiting;
  }
}

function openPrint(): void {
  $('#help').hidden = true;
  $('#print').hidden = false;
  $('#print-error').hidden = true;
  printPath = shownPath;
  printList = null;
  printWait = bedOf(printSettings) ? t('print.working') : null;
  askPrint({ type: 'openPrint', only: shownParts() });
  renderPrint();
  $('#print-close').focus();
}

function closePrint(): void {
  $('#print').hidden = true;
  $('#btn-print').focus();
}

function showPrint(settings: PrintSettings, list: PrintList | null, error: string | null): void {
  printAsked = Math.max(0, printAsked - 1);
  if (printAsked) {
    return;
  }
  printSettings = settings;
  printList = list;
  printWait = null;
  $('#print-error').hidden = !error;
  $('#print-error').textContent = error ? t('error.bambu', error) : '';
  renderPrint();
}

$('#btn-print').addEventListener('click', openPrint);
$('#btn-bambu').addEventListener('click', () => {
  // What is on screen is what goes, as it stands in the model: hidden parts stay behind.
  const shown = shownParts();
  if (!shown.length) {
    hint(t('hint.bambu.none'));
    return;
  }
  $<HTMLButtonElement>('#btn-bambu').disabled = true; // until the extension answers
  send({ type: 'openInBambuStudio', only: shown });
});
$('#print-close').addEventListener('click', closePrint);
$('#print').addEventListener('click', (event) => {
  if (event.target === $('#print')) {
    closePrint();
  }
});
$('#print-flat').addEventListener('change', () => choosePrint({ layFlat: $<HTMLInputElement>('#print-flat').checked }));
$('#print-split').addEventListener('change', () => choosePrint({ split: $<HTMLInputElement>('#print-split').checked }));
$('#print-remake').addEventListener('click', () => {
  printWait = t('print.working');
  askPrint({ type: 'makePrint', only: shownParts() });
  renderPrint();
});
$('#print-clear').addEventListener('click', () => {
  askPrint({ type: 'clearPrint' });
  closePrint();
});

// ---- file picker -------------------------------------------------------------

// A plain <select> cuts a long file name short, so the picker is a button that
// wraps its text and a list that opens under it.
let shownPath = '';
let shownFiles = '';

function fileLabel(label: string): HTMLElement[] {
  const cut = Math.max(label.lastIndexOf('/'), label.lastIndexOf('\\')) + 1;
  const dir = document.createElement('span');
  dir.className = 'file-dir';
  dir.textContent = label.slice(0, cut);
  const base = document.createElement('span');
  base.className = 'file-base';
  base.textContent = label.slice(cut);
  return [dir, base];
}

function setFileList(open: boolean): void {
  const list = $('#file-list');
  list.hidden = !open;
  $('#file-button').setAttribute('aria-expanded', String(open));
  if (!open) {
    return;
  }
  const current =
    list.querySelector<HTMLElement>('[aria-selected="true"]') ?? list.querySelector<HTMLElement>('button');
  if (current) {
    current.focus();
    current.scrollIntoView({ block: 'nearest' });
  }
}

function renderFiles(files: FileEntry[], current: FileEntry | null): void {
  const key = `${current?.path ?? ''}\n${files.map((file) => file.path).join('\n')}`;
  if (key === shownFiles) {
    return;
  }
  shownFiles = key;
  $('#file-name').replaceChildren(...(current ? fileLabel(current.label) : []));
  $('#file-list').replaceChildren(
    ...files.map((file) => {
      const option = document.createElement('button');
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(file.path === current?.path));
      option.dataset.file = file.label;
      option.dataset.path = file.path;
      option.append(...fileLabel(file.label));
      return option;
    }),
  );
}

$('#file-button').addEventListener('click', () => setFileList($('#file-list').hidden));
$('#file-list').addEventListener('click', (event) => {
  const option = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-path]');
  if (!option) {
    return;
  }
  setFileList(false);
  $('#file-button').focus();
  if (option.dataset.path && option.dataset.path !== shownPath) {
    send({ type: 'select', path: option.dataset.path });
  }
});
$('#filebox').addEventListener('keydown', (event) => {
  if ($('#file-list').hidden) {
    return;
  }
  event.stopPropagation(); // the viewer's one-key shortcuts stay quiet while the list is open
  if (event.key === 'Escape') {
    setFileList(false);
    $('#file-button').focus();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const options = [...$('#file-list').querySelectorAll<HTMLElement>('button')];
    const next = options.indexOf(document.activeElement as HTMLElement) + (event.key === 'ArrowDown' ? 1 : -1);
    options[Math.min(options.length - 1, Math.max(0, next))]?.focus();
    event.preventDefault();
  }
});
document.addEventListener('pointerdown', (event) => {
  if (!$('#file-list').hidden && !$('#filebox').contains(event.target as Node)) {
    setFileList(false);
  }
});
$('#btn-path').addEventListener('click', () => {
  if (shownPath) {
    send({ type: 'copy', text: shownPath });
  }
});
$('#follow').addEventListener('change', () =>
  send({ type: 'setFollow', follow: $<HTMLInputElement>('#follow').checked }),
);
$('#btn-follow-again').addEventListener('click', (event) => {
  event.preventDefault(); // it sits inside the label of the checkbox
  send({ type: 'unpin' });
});

function showError(text: string): void {
  $('#error-text').textContent = text;
  $('#error').hidden = false;
}

// ---- while a model is calculated ------------------------------------------------

// A quick build is over before anybody could read this, so it waits a moment.
const BUSY_AFTER = 300;
let busy: { progress: Progress | null; since: number; path: string; seen: number; shownAt: number } | null = null;
let busyTimer: number | undefined;

/** `progress` is null while OpenSCAD itself is still starting. */
function showBusy(progress: Progress | null, path: string): void {
  const now = performance.now();
  const since = now - (progress?.elapsed ?? 0);
  // A build that began later than the one on the card is a new one: its bar starts from the left.
  const fresh = !busy || busy.path !== path || since > busy.since + 200;
  busy = { progress, since, path, seen: fresh ? 0 : (busy?.seen ?? 0), shownAt: busy?.shownAt ?? now };
  renderBusy();
  busyTimer ??= window.setInterval(renderBusy, 200);
}

function hideBusy(): void {
  busy = null;
  window.clearInterval(busyTimer);
  busyTimer = undefined;
  $('#busy').hidden = true;
}

function renderBusy(): void {
  if (!busy) {
    return;
  }
  const now = performance.now();
  $('#busy').hidden = now - busy.shownAt < BUSY_AFTER;
  const { progress } = busy;
  const elapsed = now - busy.since;
  const { fraction, left, late } = progress ? estimate(progress, elapsed) : { fraction: null, left: null, late: false };
  $('#busy-title').textContent = progress ? t('status.building') : t('busy.starting');
  const bar = $('#busy-bar');
  bar.classList.toggle('unknown', fraction === null);
  if (fraction === null) {
    bar.removeAttribute('aria-valuenow');
    $('#busy-bar > div').style.width = '';
  } else {
    busy.seen = Math.max(busy.seen, fraction); // it never runs backwards
    bar.setAttribute('aria-valuenow', String(Math.round(busy.seen * 100)));
    $('#busy-bar > div').style.width = `${busy.seen * 100}%`;
  }
  $('#busy-parts').textContent = progress && progress.total > 1 ? t('busy.parts', progress.done, progress.total) : '';
  $('#busy-left').textContent =
    late || (left !== null && left < 1000)
      ? t('busy.soon')
      : left === null
        ? t('busy.elapsed', Math.floor(elapsed / 1000))
        : left < 60000
          ? t('busy.seconds', Math.ceil(left / 1000))
          : t('busy.minutes', Math.ceil(left / 60000));
}

// ---- state from the extension --------------------------------------------------

let shownModelKey = '';

function applyState(state: Snapshot, savedView: SavedView | null): void {
  shownPath = state.path ?? '';
  const current = state.path ? { path: state.path, label: state.file ?? state.path } : null;
  // The file on screen is in the list even when it lies outside the opened folder.
  const files =
    current && !state.files.some((file) => file.path === current.path) ? [current, ...state.files] : state.files;
  renderFiles(files, current);
  if (!$('#print').hidden && shownPath !== printPath) {
    closePrint(); // its list belongs to the model that was on screen before
  }
  $('#filebox').hidden = !current || fixed;
  $('#btn-path').hidden = !shownPath;
  $('#btn-path').title = t('path.copy.title', shownPath);
  $<HTMLInputElement>('#follow').checked = state.follow;
  $<HTMLInputElement>('#follow').disabled = state.pinned;
  $('#follow-pinned').hidden = !state.pinned;

  const status = $('#status');
  status.className = '';
  if (state.status === 'building') {
    status.className = 'busy';
    status.textContent = t('status.building');
  } else if (state.status === 'error') {
    status.className = 'bad';
    status.textContent = t('status.error');
  } else if (state.status === 'ok' && state.model) {
    const time = state.updatedAt ? new Date(state.updatedAt).toLocaleTimeString(undefined, { hour12: false }) : '';
    const seconds = (state.ms / 1000).toFixed(1);
    // Following is the normal state and its switch sits in the settings, so only the exception is spelled out.
    const stays = fixed ? '' : state.pinned ? t('status.pinned') : state.follow ? '' : t('status.nofollow');
    status.textContent = t('status.ok', time, seconds, state.model.parts.length, stays);
  } else {
    status.textContent = t('status.waiting');
  }
  if (state.status === 'building') {
    showBusy(state.progress, shownPath);
  } else {
    hideBusy();
  }

  if (state.status === 'error') {
    showError(state.error ?? '');
  } else if (state.status === 'ok') {
    $('#error').hidden = true;
  }

  const lines: string[] = [];
  if (state.status === 'ok') {
    if (state.stray) {
      lines.push(t('notice.stray'));
    }
    lines.push(...state.notes.map((note) => t(note.kind === 'flat' ? 'note.flat' : 'note.empty', note.part)));
    lines.push(...state.messages.filter((line) => /^(WARNING|DEPRECATED|ERROR)/.test(line)).slice(0, 8));
  }
  $('#notice').textContent = lines.join('\n');
  $('#notice').hidden = lines.length === 0;

  marks = state.marks;
  if (state.model) {
    const model = state.model;
    const key = `${model.path}\n${model.parts.map((p) => `${p.id}|${p.name}|${p.hash}|${p.color}`).join('\n')}`;
    if (key !== shownModelKey) {
      shownModelKey = key;
      void loadModel(model, savedView);
      return;
    }
  }
  syncMarks();
  renderList();
}

function asBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  return null;
}

function asTriangles(data: unknown): Uint32Array | null {
  if (data instanceof Uint32Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint32Array(data);
  }
  return Array.isArray(data) ? Uint32Array.from(data as number[]) : null;
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  switch (message.type) {
    case 'state':
      applyState(message.state, message.view);
      break;
    case 'progress':
      if (busy) {
        showBusy(message.progress, busy.path);
      }
      break;
    case 'mesh': {
      const waiting = waitingMeshes.get(message.hash) ?? [];
      waitingMeshes.delete(message.hash);
      const data = asBytes(message.data);
      for (const { resolve, reject } of waiting) {
        if (data) {
          resolve(data);
        } else {
          reject(new Error(`mesh ${message.hash} is gone`));
        }
      }
      break;
    }
    case 'face':
      showFace(message.part, message.hash, message.n, asTriangles(message.triangles));
      break;
    case 'copied':
      hint(t(message.ok ? 'hint.copied' : 'hint.copy.failed', message.text));
      break;
    case 'saved':
      if (message.what === '3mf') {
        $<HTMLButtonElement>('#btn-export').disabled = false;
      }
      if (message.error) {
        showError(t(message.what === '3mf' ? 'error.3mf' : 'error.stl', message.error));
      } else if (message.path) {
        hint(t('hint.saved', message.path));
      }
      break;
    case 'print':
      showPrint(message.settings, message.list, message.error);
      break;
    case 'floating':
      showFloating(message.floating);
      break;
    case 'opened':
      $<HTMLButtonElement>('#btn-bambu').disabled = false;
      if (message.error) {
        showError(t('error.bambu', message.error));
      } else if (message.left) {
        hint(t('hint.opened.some', message.sent ?? 0, message.left), 6000);
      } else {
        hint(t('hint.opened'));
      }
      break;
  }
});

// ---- start -------------------------------------------------------------------

// Both bars grow when their text wraps; everything placed next to them follows.
const bars = new ResizeObserver(() => {
  document.documentElement.style.setProperty('--top', `${$('#topbar').offsetHeight}px`);
  document.documentElement.style.setProperty('--bottom', `${$('#bottombar').offsetHeight}px`);
});
bars.observe($('#topbar'));
bars.observe($('#bottombar'));

window.addEventListener('resize', resize);
darkQuery.addEventListener('change', () => {
  applySystemTheme();
  applyTheme();
});
// The editor swaps the classes on <body> when the colour theme changes.
new MutationObserver(applyTheme).observe(document.body, { attributes: true, attributeFilter: ['class'] });

showBusy(null, ''); // until the extension has answered: OpenSCAD is being started
resize();
applyUi();
renderPrint();
renderPin();
applyTheme();
send({ type: 'ready', webgl: true });

// Used by the end-to-end test to drive the viewer like a person would.
const testHooks = {
  get modelVersion(): number {
    return modelVersion;
  },
  parts: () =>
    order.map((name) => ({
      name,
      id: parts.get(name)?.id ?? '',
      hidden: view.hidden.has(name),
      glass: isGlass(name),
      selected: selection.has(name),
    })),
  view: snapshotView,
  camera: () => ({ position: camera.position.toArray(), target: controls.target.toArray() }),
  pin: () => (pinned ? pinned.toArray() : null),
  marks: () =>
    marks.map((info) => ({
      id: info.id,
      part: info.part,
      face: info.face,
      point: info.point,
      colored: Boolean(markViews.get(markKey(info.part, info.n))?.overlay),
      text: markText(info),
    })),
  markMode: () => markMode,
  // Where a point of the model is on the screen, and the model point under a screen position.
  toScreen(point: number[]) {
    const rect = canvas.getBoundingClientRect();
    camera.updateMatrixWorld();
    const at = new THREE.Vector3().fromArray(point).project(camera);
    return { x: rect.left + ((at.x + 1) / 2) * rect.width, y: rect.top + ((1 - at.y) / 2) * rect.height };
  },
  pointAt(x: number, y: number) {
    const hit = pick(x, y);
    return hit ? hit.point.toArray() : null;
  },
  visibleCenter: () => visibleBox().getCenter(new THREE.Vector3()).toArray(),
  findPickPoint(name: string) {
    const rect = canvas.getBoundingClientRect();
    for (let row = 1; row < 40; row++) {
      for (let col = 1; col < 60; col++) {
        // Whole pixels, because click and double click events carry whole pixels.
        const x = Math.round(rect.left + (rect.width * col) / 60);
        const y = Math.round(rect.top + (rect.height * row) / 40);
        if (document.elementFromPoint(x, y) !== canvas) {
          continue;
        }
        const hit = pick(x, y);
        if (hit && hit.object.userData.name === name) {
          return { x, y };
        }
      }
    }
    return null;
  },
};
(window as unknown as { __sukashi: typeof testHooks }).__sukashi = testHooks;

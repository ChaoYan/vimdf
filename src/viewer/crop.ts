/**
 * View-only margin cropping ("trim margins").
 *
 * Cropping a page means narrowing the view box PDF.js reports for it:
 * `PDFPageProxy.getViewport()` reads `this._pageInfo.view`, so everything
 * downstream — canvas, text layer, links, find, caret mode, finder previews —
 * lays the page out at the cropped size with no changes of its own. The
 * `page-fit` / `page-width` zoom presets then enlarge the text to fill the
 * window. The PDF file itself is never modified; Download still returns the
 * original bytes, and Print asks for `originalView()` so it prints unscropped.
 *
 * User highlights are stored as fractions of the ORIGINAL (uncropped) page;
 * `rectStoredToVisible` / `rectVisibleToStored` move them between that space
 * and the page as currently displayed, so toggling crop never shifts them.
 */
import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from "pdfjs-dist";
import type { CropMode, Settings } from "../common/settings";
import type { HighlightRect } from "./highlights";

/** PDF user-space view box: [xMin, yMin, xMax, yMax]. */
export type Box = [number, number, number, number];

const CACHE_VERSION = 1;
/** Long side of the low-res probe render used for margin detection, in px. */
const PROBE_LONG_SIDE = 160;
/**
 * ...but never probe coarser than 2.5 PDF points per pixel, so big pages
 * (posters, plans) still get a tight box without a huge canvas.
 */
const MAX_PROBE_PT_PER_PX = 2.5;
/** |Δr|+|Δg|+|Δb| above which a pixel counts as content rather than background. */
const INK_DELTA = 72;
/** Share of a row / column that must be ink for it to count as occupied. */
const OCCUPANCY = 0.004;
/** Skip the crop when both dimensions would keep more than this much of the page. */
const KEEP_RATIO = 0.92;
/** Reject implausibly small boxes (detector noise) and leave the page alone. */
const MIN_RATIO = 0.2;
const PT_PER_MM = 72 / 25.4;

interface PageState {
  proxy: PDFPageProxy;
  /** The file's own view box (page.view before we touched anything). */
  orig: Box;
  rotate: number;
  /** View box currently advertised to PDF.js (cropped, or `orig`). */
  active: Box;
  /** Raw ink box found by auto-detection; undefined = not computed, null = none. */
  contentBox: Box | null | undefined;
}

interface CachedDetection {
  v: number;
  numPages: number;
  boxes: Array<Box | null>;
}

export class CropController {
  private pages: PageState[] = [];
  private mode: CropMode = "off";
  private settings: Settings | null = null;
  private cacheKey = "";
  // Bumped by every prepare(); async detection checks it so a superseded
  // load can't write stale boxes or a stale cache entry.
  private gen = 0;

  get currentMode(): CropMode {
    return this.mode;
  }

  /**
   * Record every page's original view box and apply `mode`.
   *
   * Must run before the getPage hook is installed — while `page.view` still
   * reflects the file's own boxes rather than a previous crop.
   */
  async prepare(
    doc: PDFDocumentProxy,
    cacheKey: string,
    mode: CropMode,
    settings: Settings,
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    const gen = ++this.gen;
    this.cacheKey = cacheKey;
    this.settings = settings;
    this.mode = mode;
    const pages: PageState[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const proxy = await doc.getPage(i);
      const orig = copyBox(proxy.view);
      pages.push({
        proxy,
        orig,
        rotate: proxy.rotate,
        active: orig,
        contentBox: undefined,
      });
    }
    if (gen !== this.gen) return;
    this.pages = pages;
    await this.setMode(mode, { onProgress });
  }

  /**
   * Make every page proxy resolve with its current (possibly cropped) view
   * box installed. Wrapping `getPage` — rather than patching pages up front —
   * means a later `PDFViewer.setDocument()` re-run picks up the new boxes.
   */
  install(doc: PDFDocumentProxy): void {
    const original = doc.getPage.bind(doc);
    const self = this;
    doc.getPage = function (pageNumber: number): Promise<PDFPageProxy> {
      return original(pageNumber).then((page) => {
        const state = self.pages[pageNumber - 1];
        if (state) {
          state.proxy = page;
          page._pageInfo.view = [...state.active];
        }
        return page;
      });
    } as typeof doc.getPage;
  }

  /** Apply `mode`; resolves true when any page's view box changed. */
  async setMode(
    mode: CropMode,
    opts: { onProgress?: (done: number, total: number) => void } = {},
  ): Promise<boolean> {
    this.mode = mode;
    if (!this.pages.length) return false;
    const gen = this.gen;
    const settings = this.settings;
    if (!settings) return false;

    let targets: Box[];
    if (mode === "off") {
      targets = this.pages.map((p) => p.orig);
    } else if (mode === "manual") {
      targets = this.pages.map((p) => manualBox(p, settings) ?? p.orig);
    } else {
      await this.ensureContentBoxes(gen, opts.onProgress);
      // Bail if a newer load or another mode switch superseded us while
      // detection was running — otherwise a stale "auto" would stomp it.
      if (gen !== this.gen || this.mode !== mode) return false;
      const pad = safePadding(settings.cropPaddingMm) * PT_PER_MM;
      targets = this.pages.map(
        (p) => paddedBox(p.contentBox ?? null, p.orig, pad) ?? p.orig,
      );
    }

    let changed = false;
    for (let i = 0; i < this.pages.length; i++) {
      const p = this.pages[i];
      const target = targets[i];
      if (!sameBox(p.active, target)) changed = true;
      p.active = target;
      p.proxy._pageInfo.view = [...target];
    }
    return changed;
  }

  /** The file's own view box for a page (0-based), e.g. for printing uncropped. */
  originalView(pageIndex: number): Box | null {
    const p = this.pages[pageIndex];
    return p ? copyBox(p.orig) : null;
  }

  /**
   * Highlights are stored as fractions of the page's original (uncropped)
   * box — the space the viewer has always used. These two helpers move a
   * rect between that space and the page as currently displayed, so
   * toggling crop never shifts an existing highlight.
   */
  rectStoredToVisible(r: HighlightRect): HighlightRect {
    const p = this.pages[r.pageIndex];
    if (!p || sameBox(p.active, p.orig)) return r;
    return mapRect(r, makeViewport(p.orig, p.rotate), makeViewport(p.active, p.rotate));
  }

  rectVisibleToStored(r: HighlightRect): HighlightRect {
    const p = this.pages[r.pageIndex];
    if (!p || sameBox(p.active, p.orig)) return r;
    return mapRect(r, makeViewport(p.active, p.rotate), makeViewport(p.orig, p.rotate));
  }

  /**
   * Auto-detection results are cached in chrome.storage.local under the
   * document's storage identity, so the probe render happens once per file.
   */
  private async ensureContentBoxes(
    gen: number,
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    const pages = this.pages;
    if (pages.every((p) => p.contentBox !== undefined)) return;

    const cached = await loadDetection(this.cacheKey, pages.length);
    if (gen !== this.gen) return;
    if (cached) {
      for (let i = 0; i < pages.length; i++) pages[i].contentBox = cached[i];
      onProgress?.(pages.length, pages.length);
      return;
    }

    const total = pages.length;
    let next = 0;
    let done = 0;
    const worker = async (): Promise<void> => {
      while (gen === this.gen) {
        const i = next++;
        if (i >= total) return;
        const p = pages[i];
        let box: Box | null = null;
        try {
          box = await detectContentBox(p.proxy);
        } catch (err) {
          console.warn(`VimDF: margin detection failed on page ${i + 1}:`, err);
        }
        p.contentBox = box;
        done++;
        onProgress?.(done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, total) }, () => worker()));
    if (gen !== this.gen) return;
    void saveDetection(
      this.cacheKey,
      total,
      pages.map((p) => p.contentBox ?? null),
    );
  }
}

// --- Detection -------------------------------------------------------------

/**
 * Render one page at low resolution and find the bounding box of everything
 * that differs from the page's background (sampled from the border ring, so
 * off-white scans and solid-coloured slides work too). Row / column ink
 * counts with a small occupancy threshold shrug off stray speckles.
 *
 * Returned in PDF user space, unrotated — `getViewport` handles rotation on
 * the way out via `convertToPdfPoint`.
 */
async function detectContentBox(page: PDFPageProxy): Promise<Box | null> {
  const orig = copyBox(page.view);
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height);
  if (!(longest > 0)) return null;

  const scale = Math.min(1, Math.max(PROBE_LONG_SIDE / longest, 1 / MAX_PROBE_PT_PER_PX));
  const vp = page.getViewport({ scale });
  const w = Math.max(1, Math.ceil(vp.width));
  const h = Math.max(1, Math.ceil(vp.height));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  await page.render({ canvasContext: ctx, viewport: vp, background: "#ffffff" })
    .promise;
  const { data } = ctx.getImageData(0, 0, w, h);
  const bg = estimateBackground(data, w, h);

  const rowInk = new Uint32Array(h);
  const colInk = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const d =
        Math.abs(data[i] - bg[0]) +
        Math.abs(data[i + 1] - bg[1]) +
        Math.abs(data[i + 2] - bg[2]);
      if (d > INK_DELTA) {
        rowInk[y]++;
        colInk[x]++;
      }
    }
  }

  const minRow = Math.max(2, Math.round(w * OCCUPANCY));
  const minCol = Math.max(2, Math.round(h * OCCUPANCY));
  let top = -1;
  let bottom = -1;
  let left = -1;
  let right = -1;
  for (let y = 0; y < h; y++) {
    if (rowInk[y] >= minRow) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  for (let x = 0; x < w; x++) {
    if (colInk[x] >= minCol) {
      if (left < 0) left = x;
      right = x;
    }
  }
  if (top < 0 || left < 0) return null; // blank page

  // One pixel past the last ink row/column so the box covers it fully.
  const [ax, ay] = vp.convertToPdfPoint(left, top);
  const [bx, by] = vp.convertToPdfPoint(right + 1, bottom + 1);
  const box: Box = [
    Math.min(ax, bx),
    Math.min(ay, by),
    Math.max(ax, bx),
    Math.max(ay, by),
  ];
  return clampBox(box, orig);
}

/** Median colour of a sparse sample of the page's border ring. */
function estimateBackground(
  data: Uint8ClampedArray,
  w: number,
  h: number,
): [number, number, number] {
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const push = (x: number, y: number): void => {
    const i = (y * w + x) * 4;
    rs.push(data[i]);
    gs.push(data[i + 1]);
    bs.push(data[i + 2]);
  };
  const step = Math.max(1, Math.round(Math.max(w, h) / 32));
  for (let x = 0; x < w; x += step) {
    push(x, 0);
    push(x, h - 1);
  }
  for (let y = 0; y < h; y += step) {
    push(0, y);
    push(w - 1, y);
  }
  const median = (a: number[]): number => {
    a.sort((p, q) => p - q);
    return a[a.length >> 1];
  };
  return [median(rs), median(gs), median(bs)];
}

// --- Box math --------------------------------------------------------------

/**
 * Manual margins, as percentages of the page's visible width / height
 * (applied in display orientation, so rotation is accounted for).
 */
function manualBox(p: PageState, s: Settings): Box | null {
  const pct = (v: number): number =>
    Number.isFinite(v) ? Math.max(0, Math.min(45, v)) / 100 : 0;
  const l = pct(s.cropMarginLeft);
  const r = pct(s.cropMarginRight);
  const t = pct(s.cropMarginTop);
  const b = pct(s.cropMarginBottom);
  if (l + r >= 0.9 || t + b >= 0.9) return null;
  const vp = makeViewport(p.orig, p.rotate);
  const [ax, ay] = vpToPdf(vp, vp.width * l, vp.height * t);
  const [bx, by] = vpToPdf(vp, vp.width * (1 - r), vp.height * (1 - b));
  const box: Box = [
    Math.min(ax, bx),
    Math.min(ay, by),
    Math.max(ax, bx),
    Math.max(ay, by),
  ];
  return insideBox(box, p.orig) ? box : null;
}

function safePadding(mm: number): number {
  return Number.isFinite(mm) && mm > 0 ? Math.min(mm, 30) : 0;
}

/** Add breathing room around a detected content box and screen out bad boxes. */
function paddedBox(content: Box | null, orig: Box, pad: number): Box | null {
  if (!content) return null;
  const box: Box = [
    Math.max(orig[0], content[0] - pad),
    Math.max(orig[1], content[1] - pad),
    Math.min(orig[2], content[2] + pad),
    Math.min(orig[3], content[3] + pad),
  ];
  const ow = orig[2] - orig[0];
  const oh = orig[3] - orig[1];
  const w = box[2] - box[0];
  const h = box[3] - box[1];
  if (!(ow > 0 && oh > 0 && w > 0 && h > 0)) return null;
  // A full-bleed page (or a border frame) leaves nothing worth trimming.
  if (w / ow > KEEP_RATIO && h / oh > KEEP_RATIO) return null;
  // Detector noise: an "ink" box a fifth of the page or smaller is not text.
  if (w < ow * MIN_RATIO || h < oh * MIN_RATIO) return null;
  return insideBox(box, orig) ? box : null;
}

function copyBox(v: readonly number[]): Box {
  return [v[0], v[1], v[2], v[3]];
}

function sameBox(a: Box, b: Box): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function insideBox(inner: Box, outer: Box): boolean {
  const eps = 1e-6;
  return (
    inner[2] - inner[0] > 0 &&
    inner[3] - inner[1] > 0 &&
    inner[0] >= outer[0] - eps &&
    inner[1] >= outer[1] - eps &&
    inner[2] <= outer[2] + eps &&
    inner[3] <= outer[3] + eps
  );
}

function clampBox(box: Box, outer: Box): Box | null {
  const out: Box = [
    Math.max(outer[0], box[0]),
    Math.max(outer[1], box[1]),
    Math.min(outer[2], box[2]),
    Math.min(outer[3], box[3]),
  ];
  return insideBox(out, outer) ? out : null;
}

function isBox(v: unknown): v is Box {
  return (
    Array.isArray(v) &&
    v.length === 4 &&
    v.every((n) => typeof n === "number" && Number.isFinite(n))
  );
}

// --- Viewport math ---------------------------------------------------------

/**
 * The affine transform PDF.js's `PageViewport` builds, in plain numbers.
 * (`PageViewport` is only exported as a type from the package root, and
 * highlight conversion needs it without a live page proxy.)
 */
export interface VpTransform {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
  width: number;
  height: number;
}

export function makeViewport(
  viewBox: Box,
  rotation: number,
  scale = 1,
  userUnit = 1,
  dontFlip = false,
): VpTransform {
  const [x0, y0, x1, y1] = viewBox;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const eff = scale * userUnit;
  let r = ((rotation % 360) + 360) % 360;
  if (r % 90 !== 0) r = 0;
  let A = 1;
  let B = 0;
  let C = 0;
  let D = -1;
  if (r === 90) {
    A = 0;
    B = 1;
    C = 1;
    D = 0;
  } else if (r === 180) {
    A = -1;
    B = 0;
    C = 0;
    D = 1;
  } else if (r === 270) {
    A = 0;
    B = -1;
    C = -1;
    D = 0;
  }
  if (dontFlip) {
    C = -C;
    D = -D;
  }
  let offX: number;
  let offY: number;
  let width: number;
  let height: number;
  if (A === 0) {
    offX = Math.abs(cy - y0) * eff;
    offY = Math.abs(cx - x0) * eff;
    width = (y1 - y0) * eff;
    height = (x1 - x0) * eff;
  } else {
    offX = Math.abs(cx - x0) * eff;
    offY = Math.abs(cy - y0) * eff;
    width = (x1 - x0) * eff;
    height = (y1 - y0) * eff;
  }
  return {
    a: A * eff,
    b: B * eff,
    c: C * eff,
    d: D * eff,
    e: offX - A * eff * cx - C * eff * cy,
    f: offY - B * eff * cx - D * eff * cy,
    width,
    height,
  };
}

/**
 * A PageViewport-compatible object for rendering an arbitrary view box —
 * used by Print to rasterise the original, uncropped page while the page
 * proxy itself advertises the cropped view box. Mirrors PDF.js 4.7's
 * PageViewport (`build/pdf.mjs`); only the members its render path reads
 * matter, but the public surface is kept complete for safety.
 */
export function makePdfViewport(
  viewBox: Box,
  rotation: number,
  scale: number,
  userUnit = 1,
): PageViewport {
  const r = ((rotation % 360) + 360) % 360;
  const vp = makeViewport(viewBox, r, scale, userUnit);
  const box = [...viewBox];
  return {
    viewBox: box,
    userUnit,
    scale,
    rotation: r,
    offsetX: 0,
    offsetY: 0,
    transform: [vp.a, vp.b, vp.c, vp.d, vp.e, vp.f],
    width: vp.width,
    height: vp.height,
    get rawDims() {
      const dims = box.map((x) => x * userUnit);
      return {
        pageWidth: dims[2] - dims[0],
        pageHeight: dims[3] - dims[1],
        pageX: dims[0],
        pageY: dims[1],
      };
    },
    clone(
      opts: {
        scale?: number;
        rotation?: number;
        offsetX?: number;
        offsetY?: number;
        dontFlip?: boolean;
      } = {},
    ): PageViewport {
      return makePdfViewport(
        viewBox,
        opts.rotation ?? r,
        opts.scale ?? scale,
        userUnit,
      );
    },
    convertToViewportPoint(x: number, y: number): number[] {
      return vpToViewport(vp, x, y);
    },
    convertToViewportRectangle(rect: number[]): number[] {
      const [tx, ty] = vpToViewport(vp, rect[0], rect[1]);
      const [bx, by] = vpToViewport(vp, rect[2], rect[3]);
      return [tx, ty, bx, by];
    },
    convertToPdfPoint(x: number, y: number): number[] {
      return vpToPdf(vp, x, y);
    },
  } as unknown as PageViewport;
}

function vpToViewport(vp: VpTransform, x: number, y: number): [number, number] {
  return [vp.a * x + vp.c * y + vp.e, vp.b * x + vp.d * y + vp.f];
}

function vpToPdf(vp: VpTransform, vx: number, vy: number): [number, number] {
  const det = vp.a * vp.d - vp.b * vp.c;
  const dx = vx - vp.e;
  const dy = vy - vp.f;
  return [
    (vp.d * dx - vp.c * dy) / det,
    (-vp.b * dx + vp.a * dy) / det,
  ];
}

/** Map a rect's fractions from viewport `from` into viewport `to`. */
function mapRect(
  r: HighlightRect,
  from: VpTransform,
  to: VpTransform,
): HighlightRect {
  const [x1, y1] = vpToPdf(from, r.x * from.width, r.y * from.height);
  const [x2, y2] = vpToPdf(
    from,
    (r.x + r.w) * from.width,
    (r.y + r.h) * from.height,
  );
  const [vx1, vy1] = vpToViewport(to, x1, y1);
  const [vx2, vy2] = vpToViewport(to, x2, y2);
  return {
    pageIndex: r.pageIndex,
    x: Math.min(vx1, vx2) / to.width,
    y: Math.min(vy1, vy2) / to.height,
    w: Math.abs(vx2 - vx1) / to.width,
    h: Math.abs(vy2 - vy1) / to.height,
  };
}

// --- Detection cache -------------------------------------------------------

async function loadDetection(
  cacheKey: string,
  numPages: number,
): Promise<Array<Box | null> | null> {
  if (!cacheKey) return null;
  try {
    const r = await chrome.storage.local.get(cacheKey);
    const c = r[cacheKey] as CachedDetection | undefined;
    if (
      !c ||
      c.v !== CACHE_VERSION ||
      c.numPages !== numPages ||
      !Array.isArray(c.boxes) ||
      c.boxes.length !== numPages
    ) {
      return null;
    }
    return c.boxes.map((b) => (isBox(b) ? copyBox(b) : null));
  } catch {
    return null;
  }
}

async function saveDetection(
  cacheKey: string,
  numPages: number,
  boxes: Array<Box | null>,
): Promise<void> {
  if (!cacheKey) return;
  try {
    const entry: CachedDetection = { v: CACHE_VERSION, numPages, boxes };
    await chrome.storage.local.set({ [cacheKey]: entry });
  } catch {
    // Cache is best-effort; re-detection on the next open is the fallback.
  }
}
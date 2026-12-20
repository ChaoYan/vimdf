/**
 * View-only margin cropping ("trim margins").
 *
 * Cropping a page means narrowing the view box PDF.js reports for it:
 * `PDFPageProxy.getViewport()` reads `this._pageInfo.view`, so everything
 * downstream — canvas, text layer, links, find, caret mode, finder previews —
 * lays the page out at the cropped size with no changes of its own. The
 * `page-fit` / `page-width` zoom presets then enlarge the text to fill the
 * window. Auto mode also drops small detached bands at the top / bottom page
 * edge (page numbers, short running headers / footers) from the content box,
 * unless their text layer shows real prose. The PDF file itself is never
 * modified; Download still returns the original bytes, and Print asks for
 * `originalView()` so it prints unscropped.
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

const CACHE_VERSION = 2;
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
// Page numbers, running feet and similar page furniture form a small,
// detached ink band near the top or bottom edge. These thresholds decide
// when an outer band is small and isolated enough to be dropped from the
// content box (all relative to the probe page, so resolution-independent).
/** Outer share of the page height where furniture is allowed to sit. */
const FURNITURE_EDGE_ZONE = 0.16;
/** Tallest band still considered a single line of furniture. */
const FURNITURE_MAX_HEIGHT = 0.035;
/** Widest band still considered a short line rather than body text. */
const FURNITURE_MAX_WIDTH = 0.4;
/** Minimum blank gap between furniture and the body, share of page height. */
const FURNITURE_MIN_GAP = 0.015;
/** ...and the gap must also be at least this many band heights. */
const FURNITURE_GAP_FACTOR = 1.5;
/** Probe-pixel gaps this small are merged into one ink band. */
const FURNITURE_MERGE_GAP = 2;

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
  /** The `cropTrimFurniture` setting the boxes were measured with. */
  trimFurniture: boolean;
  boxes: Array<Box | null>;
}

interface InkBand {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export class CropController {
  private pages: PageState[] = [];
  private mode: CropMode = "off";
  private settings: Settings | null = null;
  private cacheKey = "";
  /** Furniture-trimming setting the in-memory content boxes were measured with. */
  private detectedTrim: boolean | null = null;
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
    this.detectedTrim = null;
    await this.setMode(mode, { onProgress });
  }

  /** Pick up a fresh Settings object when Options change while open. */
  updateSettings(settings: Settings): void {
    this.settings = settings;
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
    const settings = this.settings;
    if (!settings) return;
    const trimFurniture = settings.cropTrimFurniture !== false;
    const pages = this.pages;
    // Flipping the "trim page numbers / footers" option changes what the
    // boxes mean, so boxes measured with the other setting are stale.
    if (this.detectedTrim !== trimFurniture) {
      for (const p of pages) p.contentBox = undefined;
      this.detectedTrim = trimFurniture;
    }
    if (pages.every((p) => p.contentBox !== undefined)) return;

    const cached = await loadDetection(
      this.cacheKey,
      pages.length,
      trimFurniture,
    );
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
          box = await detectContentBox(p.proxy, p.orig, trimFurniture);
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
    // Drop results if the setting changed while this batch was running.
    if (this.detectedTrim !== trimFurniture) return;
    void saveDetection(
      this.cacheKey,
      total,
      trimFurniture,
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
 * With `trimFurniture`, small ink bands near the top / bottom edge that are
 * detached from the body by a wide blank gap — page numbers, short running
 * feet/headers — are dropped from the box. A text-layer check vetoes the
 * trim when the band actually holds prose, so a short last line of text is
 * kept; scanned pages without text fall back to the geometry alone.
 *
 * Always measures the ORIGINAL page box (`orig`), even while the proxy is
 * advertising another crop, and returns the box in PDF user space
 * (unrotated) — `makePdfViewport` handles rotation on the way out.
 */
async function detectContentBox(
  page: PDFPageProxy,
  orig: Box,
  trimFurniture: boolean,
): Promise<Box | null> {
  const userUnit = page.userUnit ?? 1;
  const base = makeViewport(orig, page.rotate, 1, userUnit);
  const longest = Math.max(base.width, base.height);
  if (!(longest > 0)) return null;

  const scale = Math.min(1, Math.max(PROBE_LONG_SIDE / longest, 1 / MAX_PROBE_PT_PER_PX));
  const vp = makePdfViewport(orig, page.rotate, scale, userUnit);
  const w = Math.max(1, Math.ceil(vp.width));
  const h = Math.max(1, Math.ceil(vp.height));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  // Print intent renders synchronously (no requestAnimationFrame), so a
  // background tab or a hidden iframe can't stall detection.
  await page.render({
    canvasContext: ctx,
    viewport: vp,
    background: "#ffffff",
    intent: "print",
  }).promise;
  const { data } = ctx.getImageData(0, 0, w, h);
  const bg = estimateBackground(data, w, h);

  const ink = new Uint8Array(w * h);
  const rowInk = new Uint32Array(h);
  const rowMinX = new Int32Array(h).fill(w);
  const rowMaxX = new Int32Array(h).fill(-1);
  for (let y = 0; y < h; y++) {
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const d =
        Math.abs(data[i] - bg[0]) +
        Math.abs(data[i + 1] - bg[1]) +
        Math.abs(data[i + 2] - bg[2]);
      if (d > INK_DELTA) {
        ink[y * w + x] = 1;
        rowInk[y]++;
        if (x < rowMinX[y]) rowMinX[y] = x;
        if (x > rowMaxX[y]) rowMaxX[y] = x;
      }
    }
  }

  const minRow = Math.max(2, Math.round(w * OCCUPANCY));
  const minCol = Math.max(2, Math.round(h * OCCUPANCY));

  // Group occupied rows into ink bands, bridging hairline gaps so one line
  // of text stays one band.
  const bands: InkBand[] = [];
  for (let y = 0; y < h; y++) {
    if (rowInk[y] < minRow) continue;
    const prev = bands[bands.length - 1];
    if (prev && y - prev.bottom - 1 <= FURNITURE_MERGE_GAP) {
      prev.bottom = y;
      if (rowMinX[y] < prev.left) prev.left = rowMinX[y];
      if (rowMaxX[y] > prev.right) prev.right = rowMaxX[y];
    } else {
      bands.push({ top: y, bottom: y, left: rowMinX[y], right: rowMaxX[y] });
    }
  }
  if (!bands.length) return null; // blank page

  const dropped = new Uint8Array(bands.length);
  if (trimFurniture && bands.length > 1) {
    let textContent: Promise<TextContentLike | null> | null = null;
    const loadText = (): Promise<TextContentLike | null> => {
      if (!textContent) {
        textContent = page
          .getTextContent()
          .then((c) => c as unknown as TextContentLike)
          .catch(() => null);
      }
      return textContent;
    };
    const shouldDrop = async (
      band: InkBand,
      neighbor: InkBand,
      topSide: boolean,
    ): Promise<boolean> => {
      if (!isEdgeFurnitureBand(band, neighbor, topSide, w, h)) return false;
      return acceptsFurnitureText(await textInBand(band, vp, loadText));
    };
    let first = 0;
    let last = bands.length - 1;
    while (last - first >= 1) {
      if (!(await shouldDrop(bands[first], bands[first + 1], true))) break;
      dropped[first] = 1;
      first++;
    }
    while (last - first >= 1) {
      if (!(await shouldDrop(bands[last], bands[last - 1], false))) break;
      dropped[last] = 1;
      last--;
    }
  }

  const excluded = new Uint8Array(h);
  for (let b = 0; b < bands.length; b++) {
    if (!dropped[b]) continue;
    for (let y = bands[b].top; y <= bands[b].bottom; y++) excluded[y] = 1;
  }

  let top = -1;
  let bottom = -1;
  for (let y = 0; y < h; y++) {
    if (!excluded[y] && rowInk[y] >= minRow) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  if (top < 0) return null;

  const colInk = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    if (excluded[y]) continue;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (ink[row + x]) colInk[x]++;
    }
  }
  let left = -1;
  let right = -1;
  for (let x = 0; x < w; x++) {
    if (colInk[x] >= minCol) {
      if (left < 0) left = x;
      right = x;
    }
  }
  if (left < 0) return null;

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

/**
 * A small single-line band sitting inside the top/bottom edge zone with a
 * wide blank gap between it and the next band (the body).
 */
function isEdgeFurnitureBand(
  band: InkBand,
  neighbor: InkBand,
  topSide: boolean,
  w: number,
  h: number,
): boolean {
  const bandH = band.bottom - band.top + 1;
  const bandW = band.right - band.left + 1;
  if (bandH > h * FURNITURE_MAX_HEIGHT) return false;
  if (bandW > w * FURNITURE_MAX_WIDTH) return false;
  const minGap = Math.max(h * FURNITURE_MIN_GAP, bandH * FURNITURE_GAP_FACTOR);
  if (topSide) {
    if (band.bottom > h * FURNITURE_EDGE_ZONE) return false;
    return neighbor.top - band.bottom - 1 >= minGap;
  }
  if (band.top < h * (1 - FURNITURE_EDGE_ZONE)) return false;
  return band.top - neighbor.bottom - 1 >= minGap;
}

interface RawTextItem {
  str?: unknown;
  transform?: unknown;
  width?: unknown;
  height?: unknown;
}

interface TextContentLike {
  items?: unknown;
}

/** Concatenate the text-layer strings whose viewport boxes touch `band`. */
async function textInBand(
  band: InkBand,
  vp: PageViewport,
  load: () => Promise<TextContentLike | null>,
): Promise<string> {
  const content = await load();
  const items = content?.items;
  if (!Array.isArray(items)) return "";
  const parts: string[] = [];
  for (const raw of items as RawTextItem[]) {
    if (!raw || typeof raw.str !== "string" || raw.str.length === 0) continue;
    const bounds = textItemBounds(raw, vp);
    if (!bounds) continue;
    const [x0, y0, x1, y1] = bounds;
    if (x1 < band.left - 2 || x0 > band.right + 3) continue;
    if (y1 < band.top - 2 || y0 > band.bottom + 3) continue;
    parts.push(raw.str);
  }
  return parts.join(" ").trim();
}

/** Viewport-space bounding box of one PDF.js text item. */
function textItemBounds(
  item: RawTextItem,
  vp: PageViewport,
): [number, number, number, number] | null {
  const tr = item.transform;
  if (!Array.isArray(tr) || tr.length < 6) return null;
  const [a, b, c, d, e, f] = tr as number[];
  if (
    ![a, b, c, d, e, f].every(
      (n) => typeof n === "number" && Number.isFinite(n),
    )
  ) {
    return null;
  }
  const width =
    typeof item.width === "number" && Number.isFinite(item.width)
      ? item.width
      : 0;
  const height =
    typeof item.height === "number" && Number.isFinite(item.height)
      ? item.height
      : 0;
  // Baseline runs along the normalised (a, b) direction for `width` user
  // units; the glyph box extends by the (c, d) vector (length = font height).
  const adv = Math.hypot(a, b);
  const ux = adv > 1e-6 ? a / adv : 1;
  const uy = adv > 1e-6 ? b / adv : 0;
  let hx = c;
  let hy = d;
  if (Math.hypot(hx, hy) < 1e-6) {
    hx = 0;
    hy = height;
  }
  const corners: Array<[number, number]> = [
    [e, f],
    [e + ux * width, f + uy * width],
    [e + hx, f + hy],
    [e + ux * width + hx, f + uy * width + hy],
  ];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [px, py] of corners) {
    const [vx, vy] = vp.convertToViewportPoint(px, py);
    if (vx < x0) x0 = vx;
    if (vx > x1) x1 = vx;
    if (vy < y0) y0 = vy;
    if (vy > y1) y1 = vy;
  }
  if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
  return [x0, y0, x1, y1];
}

const CN_PAGE_DIGITS = "0-9零〇一二三四五六七八九十百千两";

const PAGE_NUMBER_PATTERNS: RegExp[] = [
  // 1, 1 / 12, 3 of 12, Page 4, Page 4 of 12, p. 3, 1-1, 1.2.3
  /^(?:page|p\.?)?\d{1,4}(?:(?:of|[-–—./])\d{1,4})*$/i,
  // Chapter 1-1, ch. 2
  /^(?:chapter|ch\.?)\d{1,4}(?:[-–—./]\d{1,4})*$/i,
  // 第 1 页, 第 1 页 共 12 页, 第一页 共 X 页
  new RegExp(`^第?[${CN_PAGE_DIGITS}]+页(?:[,，、\\/／]?共[${CN_PAGE_DIGITS}xX]+页)?$`),
  // 第 1 章-1
  new RegExp(`^第[${CN_PAGE_DIGITS}]+章[-–—.]?\\d+$`),
  // - 1 -, — 1 —, · 1 ·, * 1 *
  /^[-–—~·•‣◦*]+[0-9ivxlcdm]+[-–—~·•‣◦*]+$/i,
  // [1], (1), 1, 1-1
  /^[\[(（【]?[0-9]{1,4}(?:[-–—./／][0-9]{1,4})*[\])）】]?$/,
  // I, iv, I., (iii)
  /^[\[(（【]?[ivxlcdm]{1,8}[.)\]）】]?$/i,
];

/** True when `text` is just a page number in a common (esp. Word) format. */
export function looksLikePageNumber(text: string): boolean {
  const compact = text.replace(/\s+/g, "");
  if (!compact || compact.length > 24) return false;
  return PAGE_NUMBER_PATTERNS.some((re) => re.test(compact));
}

/**
 * May a candidate furniture band be dropped?
 * Empty text (scanned / outlined glyphs) and page-number-like text pass;
 * real prose or a running title vetoes the trim.
 */
function acceptsFurnitureText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (looksLikePageNumber(t)) return true;
  return !/\p{L}/u.test(t);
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
  trimFurniture: boolean,
): Promise<Array<Box | null> | null> {
  if (!cacheKey) return null;
  try {
    const r = await chrome.storage.local.get(cacheKey);
    const c = r[cacheKey] as CachedDetection | undefined;
    if (
      !c ||
      c.v !== CACHE_VERSION ||
      c.numPages !== numPages ||
      c.trimFurniture !== trimFurniture ||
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
  trimFurniture: boolean,
  boxes: Array<Box | null>,
): Promise<void> {
  if (!cacheKey) return;
  try {
    const entry: CachedDetection = {
      v: CACHE_VERSION,
      numPages,
      trimFurniture,
      boxes,
    };
    await chrome.storage.local.set({ [cacheKey]: entry });
  } catch {
    // Cache is best-effort; re-detection on the next open is the fallback.
  }
}
/**
 * User-configurable settings. Stored in chrome.storage.sync so they ride along
 * with the user's Chrome profile across devices.
 */

export type Theme = "dark" | "light" | "auto";

export type OutlineOBehavior = "toggle" | "refocus";

/** Margin cropping: off, auto-detected from page content, or fixed margins. */
export type CropMode = "off" | "auto" | "manual";

export function isCropMode(v: unknown): v is CropMode {
  return v === "off" || v === "auto" || v === "manual";
}

export interface Settings {
  theme: Theme;
  // Dark theme: invert PDF page canvases so pages match the dark UI instead
  // of glowing white. Off keeps every page in its original colours.
  pageThemeAdapt: boolean;
  scrollStep: number; // px per j/k press
  hScrollStep: number; // px per h/l press
  zoomStep: number; // multiplicative factor per +/- press
  // Initial zoom applied on `pagesinit`. Either a PDF.js preset keyword
  // ("page-width" / "page-height" / "page-fit" / "auto") or a decimal
  // scale string like "1.25" (= 125%). String form matches what PDF.js
  // expects at `pdfViewer.currentScaleValue`, so we pass it through.
  initialZoom: string;
  rememberLastPage: boolean;
  // What plain `o` does when the outline is open but not focused:
  // "toggle" closes it; "refocus" re-enters outline navigation (close with
  // another `o` while focused, release focus with Esc / Ctrl-h).
  outlineOBehavior: OutlineOBehavior;
  // J/K follow Vimium on a horizontal tab strip: J = previous (left),
  // K = next (right). With vertical tabs that reads upside down — previous
  // is above — so this flips them to J = next (down), K = previous (up).
  swapTabDirection: boolean;
  // Optional non-modifier aliases for the Ctrl-{d,u,f,b} page-scroll commands.
  // Empty string disables the alias (only the Ctrl version works). Examples:
  //   " "  -> Space triggers half-page down
  //   "d"  -> plain `d` triggers half-page down
  halfPageDownKey: string;
  halfPageUpKey: string;
  fullPageDownKey: string;
  fullPageUpKey: string;
  // Optional color overrides. Empty string = use theme default.
  // accentColor drives the caret, visual selection, status-bar mode
  // indicator, and the color of new user highlights. Empty falls back
  // to the built-in vivid red-orange default.
  accentColor: string;
  hintBg: string;
  hintFg: string;
  hintMatchedFg: string;
  statusBarBg: string;
  statusBarFg: string;
  statusBarFontSize: number; // px
  // Margin cropping (view-only; the PDF file is never modified). Documents
  // with an explicit `:crop` / `zc` choice remember it themselves; this is
  // the default for the rest.
  cropMode: CropMode;
  // Breathing room kept around auto-detected content, in millimetres.
  cropPaddingMm: number;
  // Auto mode: drop small detached bands near the top / bottom edge (page
  // numbers, short running headers / footers) when they are page furniture.
  cropTrimFurniture: boolean;
  // Manual margins, percent of the page's visible width / height (0–45).
  cropMarginTop: number;
  cropMarginRight: number;
  cropMarginBottom: number;
  cropMarginLeft: number;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "auto",
  pageThemeAdapt: true,
  scrollStep: 100,
  hScrollStep: 80,
  zoomStep: 1.1,
  initialZoom: "page-fit",
  rememberLastPage: true,
  outlineOBehavior: "toggle",
  swapTabDirection: false,
  halfPageDownKey: "d",
  halfPageUpKey: "u",
  fullPageDownKey: "",
  fullPageUpKey: "",
  accentColor: "",
  hintBg: "",
  hintFg: "",
  hintMatchedFg: "",
  statusBarBg: "",
  statusBarFg: "",
  statusBarFontSize: 12,
  cropMode: "off",
  cropPaddingMm: 3,
  cropTrimFurniture: true,
  cropMarginTop: 5,
  cropMarginRight: 5,
  cropMarginBottom: 5,
  cropMarginLeft: 5,
};

export async function loadSettings(): Promise<Settings> {
  const result = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...(result as Partial<Settings>) };
}

export async function saveSettings(patch: Partial<Settings>): Promise<void> {
  await chrome.storage.sync.set(patch);
}

export async function resetSettings(): Promise<void> {
  await chrome.storage.sync.set(DEFAULT_SETTINGS);
}

export function onSettingsChanged(cb: (s: Settings) => void): () => void {
  const listener = (
    _changes: Record<string, chrome.storage.StorageChange>,
    area: chrome.storage.AreaName,
  ): void => {
    if (area !== "sync") return;
    void loadSettings().then(cb);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

/**
 * Resolve the theme class to apply to <body>. When "auto", follows the
 * browser's color-scheme preference.
 */
export function resolveThemeClass(theme: Theme): "theme-dark" | "theme-light" {
  if (theme === "dark") return "theme-dark";
  if (theme === "light") return "theme-light";
  const prefersLight = window.matchMedia(
    "(prefers-color-scheme: light)",
  ).matches;
  return prefersLight ? "theme-light" : "theme-dark";
}

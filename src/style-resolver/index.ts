/**
 * style-resolver (Phase 4.1, styling design §2)
 *
 * Turns what the bundler saw into CSS the shell can inline, and says honestly
 * how faithful that CSS is.
 *
 * Pipeline position: after the bundler (it needs the bundled CSS and module
 * graph) and before the shell (which inlines the result). Global stylesheet
 * discovery runs *before* the bundler because those imports must be part of
 * the entry graph (see `discoverGlobalStyles`).
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

import type {
  BundleOutput,
  BundledStyleFile,
  TailwindSource,
} from "../bundler/index.js";
import { TAILWIND_MARKER_CLASS } from "../bundler/index.js";
import type {
  ComponentManifest,
  ResolvedTarget,
  StyleOutcome,
  StyleResolution,
  StyleSource,
} from "../types/index.js";

export interface ResolveStylesInput {
  target: ResolvedTarget;
  manifest: ComponentManifest;
  bundle: BundleOutput;
  globalCssFiles: string[];
}

const STYLE_SUFFIX = /\.(css|scss|sass|less|styl)$/i;
const SCRIPT_SUFFIX = /\.(tsx?|jsx?|mjs|cjs)$/i;

/**
 * Tailwind v3 directives. The v4 engine accepts the file but expands none of
 * them, so the sheet is detected and reported as approximate, never exact.
 */
const LEGACY_TAILWIND_DIRECTIVE =
  /@tailwind\s+(?:base|components|utilities|variants|screens)\b/;

/**
 * Finds the project's entry file(s) and returns the CSS they import. This is
 * what makes a stylesheet the app imports globally (e.g. `main.tsx` →
 * `index.css`) part of the preview's module graph.
 */
export function discoverGlobalStyles(target: ResolvedTarget): string[] {
  if (!target.projectRoot) return [];

  const root = target.projectRoot;
  const entries = entryCandidates(root);
  const found = new Set<string>();

  for (const entry of entries) {
    if (!existsSync(entry)) continue;
    let text: string;
    try {
      text = readFileSync(entry, "utf8");
    } catch {
      continue;
    }
    for (const specifier of cssImports(text)) {
      const absolute = resolveImport(specifier, dirname(entry), root);
      if (absolute && existsSync(absolute)) found.add(absolute);
    }
  }

  if (found.size === 0) {
    for (const candidate of fallbackStylesheets(root)) {
      if (existsSync(candidate)) found.add(candidate);
    }
  }

  return [...found];
}

function entryCandidates(root: string): string[] {
  const candidates: string[] = [];
  const pkg = readPackageJson(root);
  if (pkg) {
    for (const field of ["source", "module", "main", "browser", "style"]) {
      const value = pkg[field];
      if (typeof value !== "string") continue;
      const cleaned = value.replace(/^\.\//, "");
      if (SCRIPT_SUFFIX.test(cleaned) || field === "style") {
        candidates.push(resolve(root, cleaned));
      }
    }
  }

  const defaults = [
    "src/main.tsx",
    "src/main.ts",
    "src/main.jsx",
    "src/main.js",
    "src/index.tsx",
    "src/index.ts",
    "src/index.jsx",
    "src/index.js",
    "app/layout.tsx",
    "app/layout.jsx",
    "pages/_app.tsx",
    "pages/_app.jsx",
    "src/_app.tsx",
  ];
  for (const candidate of defaults) candidates.push(resolve(root, candidate));

  return [...new Set(candidates)];
}

function fallbackStylesheets(root: string): string[] {
  return [
    "src/index.css",
    "src/main.css",
    "src/app.css",
    "src/globals.css",
    "src/styles/globals.css",
    "src/styles/index.css",
    "app/globals.css",
    "styles/globals.css",
    "index.css",
    "globals.css",
  ].map((candidate) => resolve(root, candidate));
}

function readPackageJson(root: string): Record<string, unknown> | null {
  const file = join(root, "package.json");
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function cssImports(source: string): string[] {
  const specifiers: string[] = [];
  const pattern =
    /import\s+(?:[^'"]*?\sfrom\s+)?["']([^"']+\.(?:css|scss|sass|less|styl))["']/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    if (match[1]) specifiers.push(match[1]);
  }
  return specifiers;
}

function resolveImport(
  specifier: string,
  fromDir: string,
  projectRoot: string
): string | null {
  if (specifier.startsWith(".")) return resolve(fromDir, specifier);
  if (isAbsolute(specifier)) return specifier;
  const local = resolve(projectRoot, specifier);
  return existsSync(local) ? local : null;
}

// ─────────────────────────────────────────────────────────────────────────
// resolveStyles
// ─────────────────────────────────────────────────────────────────────────

export async function resolveStyles(
  input: ResolveStylesInput
): Promise<StyleResolution> {
  const { target, manifest, bundle, globalCssFiles } = input;
  const projectRoot = target.projectRoot;
  const fileLabel = (file: string): string =>
    projectRoot ? relative(projectRoot, file).split(sep).join("/") : file;

  const candidates = collectCandidates(target, bundle, projectRoot);
  const dynamicSites = collectDynamicSites(target, bundle, projectRoot);

  const sources: StyleSource[] = [];
  const watchFiles = new Set<string>();
  const blockedRemote: string[] = [];
  let approximate = false;
  let failed = false;

  const engine = tailwindEngineInfo();
  let css = bundle.css;

  for (const source of bundle.tailwindSources) {
    watchFiles.add(source.file);
    const mechanism = LEGACY_TAILWIND_DIRECTIVE.test(source.text)
      ? ("tailwind-v3" as const)
      : ("tailwind-v4" as const);
    const compiled = await compileTailwind(source, candidates, engine, projectRoot);
    if (compiled.error) {
      failed = true;
      sources.push({
        mechanism,
        file: fileLabel(source.file),
        fidelity: "failed",
        engine: engine?.label,
        detail: compiled.error,
        bytes: 0,
      });
      continue;
    }

    css = css.replace(
      new RegExp(`\\.${TAILWIND_MARKER_CLASS}-${source.index}\\s*\\{[^}]*\\}`, "g"),
      compiled.css
    );

    if (compiled.approximate) approximate = true;
    sources.push({
      mechanism,
      file: fileLabel(source.file),
      fidelity: compiled.approximate ? "approximate" : "exact",
      engine: engine?.label,
      detail: compiled.detail,
      bytes: byteLength(compiled.css),
    });
  }

  const tailwindFiles = new Set(bundle.tailwindSources.map((source) => source.file));
  for (const file of bundle.styleFiles) {
    if (tailwindFiles.has(file.file)) continue;
    watchFiles.add(file.file);
    if (isPreprocessor(file)) {
      approximate = true;
      sources.push({
        mechanism: file.kind as "scss" | "sass" | "less" | "stylus",
        file: fileLabel(file.file),
        fidelity: "approximate",
        detail:
          "Preprocessor syntax is not compiled yet — this stylesheet is not applied.",
        bytes: 0,
      });
      continue;
    }
    sources.push({
      mechanism: file.kind === "css-module" ? "css-module" : "plain-css",
      file: fileLabel(file.file),
      fidelity: "exact",
      bytes: cssBytesFor(file),
    });
  }

  for (const file of globalCssFiles) watchFiles.add(file);

  const neutralised = neutraliseRemoteCss(css);
  css = neutralised.css;
  blockedRemote.push(...neutralised.blocked);

  const undefinedVariables = findUndefinedVariables(css);

  const outcome = decideOutcome({
    sources,
    hasDemand:
      globalCssFiles.length > 0 ||
      manifest.imports.some((entry) => STYLE_SUFFIX.test(entry.path)),
    approximate,
    failed,
  });

  return {
    css,
    sources: sources.filter((source) => source.bytes > 0 || source.fidelity !== "exact"),
    outcome,
    watchFiles: [...watchFiles],
    unmatchedClasses: [],
    dynamicClassSites: dynamicSites,
    undefinedVariables,
    blockedRemote,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Tailwind
// ─────────────────────────────────────────────────────────────────────────

interface TailwindEngine {
  label: string;
  version: string;
  dir: string;
  indexCss: string;
  engineCss: string;
  compile: CompileFn;
}

type CompileFn = (
  css: string,
  options: {
    base?: string;
    from?: string;
    loadStylesheet?: (
      id: string,
      base: string
    ) => Promise<{ path: string; base: string; content: string }>;
    loadModule?: (id: string) => Promise<never>;
  }
) => Promise<{ build: (candidates: string[]) => string }>;

let cachedEngine: TailwindEngine | null | undefined;

function tailwindEngineInfo(): TailwindEngine | null {
  if (cachedEngine !== undefined) return cachedEngine;
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("tailwindcss/package.json");
    const dir = dirname(pkgPath);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    const engineCssPath = join(dir, "index.css");
    const engineCss = readFileSync(engineCssPath, "utf8");
    cachedEngine = {
      label: `tailwindcss ${pkg.version ?? "v4"}`,
      version: pkg.version ?? "4",
      dir,
      indexCss: engineCssPath,
      engineCss,
      compile: loadTailwindCompile(),
    };
    return cachedEngine;
  } catch {
    cachedEngine = null;
    return null;
  }
}

function loadTailwindCompile(): CompileFn {
  // The engine is loaded lazily so a project with no Tailwind never pays for it
  // (styling design §5). The dynamic specifier is resolved from Convat's own
  // installed dependencies, so the user needs no Tailwind install.
  return (async (css: string, options: Parameters<CompileFn>[1]) => {
    const mod = (await import("tailwindcss")) as unknown as {
      compile: CompileFn;
    };
    return mod.compile(css, options);
  }) as CompileFn;
}

async function compileTailwind(
  source: TailwindSource,
  candidates: string[],
  engine: TailwindEngine | null,
  projectRoot: string | null
): Promise<{ css: string; approximate: boolean; detail?: string; error?: string }> {
  if (!engine) {
    return {
      css: "",
      approximate: false,
      error: "tailwindcss engine not found in Convat's dependencies",
    };
  }

  const notes: string[] = [];
  const prepared = stripUnsupportedDirectives(source.text, notes);
  if (LEGACY_TAILWIND_DIRECTIVE.test(prepared.css)) {
    notes.push(
      "Tailwind v3 @tailwind directives are not expanded by the v4 engine; utilities from this stylesheet are missing"
    );
  }

  const cache = new Map<string, string>();
  const readCss = (file: string): string => {
    const cached = cache.get(file);
    if (cached !== undefined) return cached;
    const content = readFileSync(file, "utf8");
    cache.set(file, content);
    return content;
  };

  try {
    const compiler = await engine.compile(prepared.css, {
      base: dirname(source.file),
      from: source.file,
      loadStylesheet: async (id, base) => {
        const target = resolveStylesheet(id, base, engine, projectRoot, source.file);
        return {
          path: target,
          base: dirname(target),
          content: readCss(target),
        };
      },
      loadModule: async (id) => {
        throw new Error(
          `@plugin/@config JavaScript (${id}) is not supported by the preview engine`
        );
      },
    });

    const built = compiler.build(candidates);
    return {
      css: built,
      approximate: notes.length > 0,
      detail: notes.length > 0 ? notes.join("; ") : undefined,
    };
  } catch (error) {
    return {
      css: "",
      approximate: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function stripUnsupportedDirectives(
  css: string,
  notes: string[]
): { css: string } {
  const lines = css.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*@plugin\b/.test(line)) {
      notes.push("removed @plugin (JavaScript plugins are not supported)");
      continue;
    }
    if (/^\s*@config\b/.test(line)) {
      notes.push("removed @config (JavaScript config is not supported)");
      continue;
    }
    kept.push(line);
  }
  return { css: kept.join("\n") };
}

function resolveStylesheet(
  id: string,
  base: string,
  engine: TailwindEngine,
  projectRoot: string | null,
  from: string
): string {
  if (id === "tailwindcss") return engine.indexCss;
  if (id.startsWith("tailwindcss/")) {
    return join(engine.dir, id.slice("tailwindcss/".length));
  }

  const fromDir =
    SCRIPT_SUFFIX.test(base) || STYLE_SUFFIX.test(base) ? dirname(base) : base;
  if (id.startsWith(".") || isAbsolute(id)) {
    const direct = resolve(fromDir, id);
    if (existsSync(direct)) return direct;
    const withCss = `${direct}.css`;
    if (existsSync(withCss)) return withCss;
  }

  const roots = [projectRoot, dirname(from)].filter(
    (entry): entry is string => typeof entry === "string"
  );
  for (const root of roots) {
    const candidate = resolve(root, "node_modules", id);
    if (existsSync(candidate)) return candidate;
  }

  return resolve(fromDir, id);
}

// ─────────────────────────────────────────────────────────────────────────
// Candidate scanning
// ─────────────────────────────────────────────────────────────────────────

function collectCandidates(
  target: ResolvedTarget,
  bundle: BundleOutput,
  projectRoot: string | null
): string[] {
  const candidates = new Set<string>();
  scanClassTokens(target.code, candidates);

  for (const file of moduleInputs(bundle, projectRoot)) {
    try {
      scanClassTokens(readFileSync(file, "utf8"), candidates);
    } catch {
      // A missing/generated input simply contributes no candidates.
    }
  }

  return [...candidates].slice(0, 5000);
}

function collectDynamicSites(
  target: ResolvedTarget,
  bundle: BundleOutput,
  projectRoot: string | null
): { file: string; line: number }[] {
  const sites: { file: string; line: number }[] = [];
  const label = (file: string): string =>
    projectRoot ? relative(projectRoot, file).split(sep).join("/") : file;

  scanDynamicSites(target.code, target.filePath ?? "<stdin>", sites, label);
  for (const file of moduleInputs(bundle, projectRoot)) {
    try {
      scanDynamicSites(readFileSync(file, "utf8"), file, sites, label);
    } catch {
      // ignore unreadable inputs
    }
  }
  return sites;
}

function moduleInputs(
  bundle: BundleOutput,
  projectRoot: string | null
): string[] {
  const inputs = bundle.metafile?.inputs;
  if (!inputs) return [];
  const files: string[] = [];
  for (const key of Object.keys(inputs)) {
    if (key.startsWith("convat-")) continue;
    if (key.includes(":")) continue;
    const absolute = isAbsolute(key) ? key : resolve(process.cwd(), key);
    if (!SCRIPT_SUFFIX.test(absolute)) continue;
    if (absolute.includes(`${sep}node_modules${sep}`)) continue;
    if (projectRoot && !absolute.startsWith(projectRoot)) continue;
    files.push(absolute);
  }
  return [...new Set(files)];
}

const QUOTED = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;

function scanClassTokens(source: string, into: Set<string>): void {
  let match: RegExpExecArray | null;
  QUOTED.lastIndex = 0;
  while ((match = QUOTED.exec(source)) !== null) {
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    const literal = raw.replace(/\$\{[^}]*\}/g, " ");
    for (const token of literal.split(/\s+/)) {
      if (token.length === 0 || token.length > 200) continue;
      if (!/[A-Za-z0-9_\-:[\]().%#/!@]/.test(token)) continue;
      if (token.includes(";") || token.includes("{")) continue;
      into.add(token);
    }
  }
}

function scanDynamicSites(
  source: string,
  file: string,
  sites: { file: string; line: number }[],
  label: (file: string) => string
): void {
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!/className\s*=/.test(line)) continue;
    if (/\$\{|clsx\(|classnames\(|\bcn\(|\?/.test(line)) {
      sites.push({ file: label(file), line: index + 1 });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// CSS post-processing
// ─────────────────────────────────────────────────────────────────────────

function neutraliseRemoteCss(css: string): { css: string; blocked: string[] } {
  const blocked: string[] = [];
  const result = css.replace(
    /url\(\s*(['"]?)(?:https?:)?\/\/[^)]*\1\s*\)/gi,
    (match) => {
      blocked.push(match);
      return 'url("data:,")';
    }
  );
  const noImports = result.replace(
    /@import\s+(?:url\(\s*)?(['"]?)(?:https?:)?\/\/[^;]+;?/gi,
    (match) => {
      blocked.push(match);
      return "";
    }
  );
  return {
    css: noImports,
    blocked: [...new Set(blocked)],
  };
}

function findUndefinedVariables(css: string): string[] {
  const defined = new Set<string>();
  for (const match of css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) {
    if (match[1]) defined.add(match[1]);
  }
  const referenced = new Set<string>();
  for (const match of css.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)) {
    if (match[1]) referenced.add(match[1]);
  }
  return [...referenced].filter((name) => !defined.has(name));
}

function decideOutcome(args: {
  sources: StyleSource[];
  hasDemand: boolean;
  approximate: boolean;
  failed: boolean;
}): StyleOutcome {
  const { sources, hasDemand, approximate, failed } = args;
  const usable = sources.filter((source) => source.bytes > 0);
  const anyFailed = failed || sources.some((source) => source.fidelity === "failed");
  const anyApproximate =
    approximate ||
    sources.some(
      (source) =>
        source.fidelity === "approximate" || source.fidelity === "unresolved"
    );

  if (usable.length === 0) {
    if (anyFailed) return "failed";
    if (anyApproximate) return "approximate";
    return hasDemand ? "undetected" : "none-needed";
  }
  if (anyFailed) return "approximate";
  if (anyApproximate) return "approximate";
  return "exact";
}

function isPreprocessor(file: BundledStyleFile): boolean {
  return (
    file.kind === "scss" ||
    file.kind === "sass" ||
    file.kind === "less" ||
    file.kind === "stylus"
  );
}

function cssBytesFor(_file: BundledStyleFile): number {
  // esbuild has already merged these into the CSS output; report the file as
  // present without pretending to know its exact standalone byte count.
  return 1;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * bundler (CONV-109 / CONV-110)
 *
 * Builds a browser bundle with esbuild.
 *
 * Invariants: React packages are always externalized, and one unresolved import
 * must never fail the bundle — it is routed to its stub instead.
 *
 * Externals are provided as globals (`window.React`, `window.ReactDOM`) by the
 * shell, so the component bundle never contains a second React copy (PRD §1c).
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import { build } from "esbuild";
import type { Metafile, Plugin } from "esbuild";
import { createMatchPath, loadConfig } from "tsconfig-paths";

import { BundleError } from "../types/index.js";
import type {
  ComponentManifest,
  MockedProps,
  ResolvedTarget,
  StubContract,
  StubManifest,
} from "../types/index.js";

const RUNTIME_IMPORTS = new Set<string>([
  "react",
  "react-dom",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom/client",
  "react-dom/server",
]);

const ASSET_IMPORT =
  /\.(svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|mp4|webm)$/i;

const TARGET_NAMESPACE = "convat-target";
const STUB_NAMESPACE = "convat-stub";
const RUNTIME_NAMESPACE = "convat-runtime";
const STYLE_SHIM_NAMESPACE = "convat-style-shim";
const ASSET_NAMESPACE = "convat-asset";
const MISSING_NAMESPACE = "convat-missing";

const TARGET_SPECIFIER = "convat:target";

const ASSET_LOADERS = {
  ".svg": "dataurl",
  ".png": "dataurl",
  ".jpg": "dataurl",
  ".jpeg": "dataurl",
  ".gif": "dataurl",
  ".webp": "dataurl",
  ".avif": "dataurl",
  ".ico": "dataurl",
  ".woff": "dataurl",
  ".woff2": "dataurl",
  ".ttf": "dataurl",
  ".eot": "dataurl",
  ".mp4": "dataurl",
  ".webm": "dataurl",
} as const;

/** A stylesheet discovered while bundling that Tailwind must compile. */
export interface TailwindSource {
  /** absolute path (or virtual name for stdin targets) */
  file: string;
  text: string;
  /** stable index used in the marker rule that reserves its place in the CSS output */
  index: number;
}

export type BundledStyleKind =
  | "css"
  | "css-module"
  | "scss"
  | "sass"
  | "less"
  | "stylus";

export interface BundledStyleFile {
  file: string;
  kind: BundledStyleKind;
}

export interface BundleOutput {
  js: string;
  /** CSS emitted by esbuild, with marker rules where Tailwind sources sit */
  css: string;
  metafile: Metafile | null;
  /** Tailwind stylesheets in document order, awaiting compilation */
  tailwindSources: TailwindSource[];
  /** every stylesheet the graph referenced (preprocessed ones included) */
  styleFiles: BundledStyleFile[];
}

export interface BundleOptions {
  /** absolute CSS paths discovered from the project entry; imported before the target */
  globalCssFiles?: string[];
}

/**
 * Tailwind v4 syntax that means "this stylesheet needs the engine". A file is
 * treated as a Tailwind source if it imports the engine or uses a v4 at-rule.
 */
const TAILWIND_SOURCE =
  /@import\s+["']tailwindcss["']|@tailwind\s|@theme\s*\{|@plugin\s|@config\s|@custom-variant\s|@utility\s|@variant\s|@reference\s|@source\s|@apply\s/;

export const TAILWIND_MARKER_CLASS = "convat-tw";

export async function bundle(
  target: ResolvedTarget,
  manifest: ComponentManifest,
  mockedProps: MockedProps,
  stubs: StubManifest
): Promise<string> {
  return (await bundleWithStyles(target, manifest, mockedProps, stubs)).js;
}

export async function bundleWithStyles(
  target: ResolvedTarget,
  manifest: ComponentManifest,
  mockedProps: MockedProps,
  stubs: StubManifest,
  options: BundleOptions = {}
): Promise<BundleOutput> {
  const stubByPath = new Map(stubs.stubs.map((stub) => [stub.importPath, stub]));
  const unresolvedPaths = new Set(
    manifest.imports
      .filter((entry) => !entry.resolvesToFile && !RUNTIME_IMPORTS.has(entry.path))
      .map((entry) => entry.path)
  );

  const tsconfig = loadTsconfig(target);
  const baseDir = target.filePath
    ? dirname(target.filePath)
    : (target.projectRoot ?? process.cwd());

  const tailwindSources: TailwindSource[] = [];
  const tailwindIndexByFile = new Map<string, number>();
  const styleFiles: BundledStyleFile[] = [];
  const styleFileSet = new Set<string>();

  try {
    const result = await build({
      stdin: {
        contents: entrySource(
          manifest,
          mockedProps,
          stubs,
          options.globalCssFiles ?? []
        ),
        resolveDir: baseDir,
        loader: "ts",
      },
      bundle: true,
      write: false,
      outdir: baseDir,
      metafile: true,
      format: "iife",
      platform: "browser",
      target: "es2018",
      sourcemap: "inline",
      logLevel: "silent",
      jsx: "automatic",
      preserveSymlinks: true,
      loader: ASSET_LOADERS,
      define: {
        "process.env": JSON.stringify({
          NODE_ENV: "development",
          NEXT_PUBLIC_API_BASE: "http://localhost",
        }),
      },
      plugins: [
        targetPlugin(target),
        runtimePlugin(),
        stylePlugin(tailwindSources, tailwindIndexByFile, styleFiles, styleFileSet),
        stubPlugin(stubByPath, unresolvedPaths, tsconfig),
      ],
    });

    const js = outputOf(result, ".js");
    const css = outputOf(result, ".css") ?? "";
    if (!js) throw new BundleError("esbuild produced no output");

    return {
      js,
      css,
      metafile: result.metafile ?? null,
      tailwindSources,
      styleFiles,
    };
  } catch (error) {
    if (error instanceof BundleError) throw error;
    throw toBundleError(error, target);
  }
}

function outputOf(
  result: Awaited<ReturnType<typeof build>>,
  extension: string
): string | undefined {
  return result.outputFiles?.find((file) => file.path.endsWith(extension))?.text;
}

// ─────────────────────────────────────────────────────────────────────────
// Entry and providers
// ─────────────────────────────────────────────────────────────────────────

function entrySource(
  manifest: ComponentManifest,
  mockedProps: MockedProps,
  stubs: StubManifest,
  globalCssFiles: string[]
): string {
  const providerFunctions = stubs.providerStubs
    .filter((provider) => provider.wrapStrategy !== "passthrough")
    .map(
      (_, index) => `
        function ConvatProvider${index}({ children }) {
          const context = React.useMemo(() => React.createContext({}), []);
          return React.createElement(context.Provider, { value: {} }, children);
        }
      `
    );

  let tree = "React.createElement(ConvatComponent, ConvatProps)";
  for (let index = 0; index < providerFunctions.length; index += 1) {
    tree = `React.createElement(ConvatProvider${index}, null, ${tree})`;
  }

  const providers = providerFunctions.join("\n");

  const globalStyles = globalCssFiles
    .map((file) => `import ${JSON.stringify(file)};`)
    .join("\n");

  return `
    ${globalStyles}
    import React from "react";
    import ReactDOM from "react-dom/client";
    import * as ConvatModule from ${JSON.stringify(TARGET_SPECIFIER)};

    const ConvatComponent =
      ConvatModule.default ??
      ConvatModule[${JSON.stringify(manifest.componentName)}] ??
      Object.values(ConvatModule)[0];

    let ConvatProps = ${toLiteral(mockedProps.values)};

    function ConvatRuntimeMessage(error) {
      if (error && typeof error.message === "string") return error.message;
      return String(error);
    }

    function ConvatRuntimeStack(error) {
      if (error && typeof error.stack === "string") return error.stack;
      return ConvatRuntimeMessage(error);
    }

    function ConvatSetStatus(status) {
      const statusLine = document.querySelector("#convat-panel .convat-status");
      if (statusLine) {
        statusLine.textContent = "Preview Status: " + status;
        statusLine.setAttribute("data-status", status);
      }
      const toggleStatus = document.getElementById("convat-toggle-status");
      if (toggleStatus) {
        toggleStatus.textContent = status;
        toggleStatus.setAttribute("data-status", status);
      }
    }

    function ConvatRestoreStatus() {
      const boot = window.__CONVAT__;
      if (boot && boot.report && boot.report.status) {
        ConvatSetStatus(boot.report.status);
      }
    }

    function ConvatReportRuntimeError(error) {
      try {
        if (typeof fetch !== "function") return;
        fetch("/__convat/runtime-error", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message: ConvatRuntimeMessage(error),
            stack: ConvatRuntimeStack(error)
          })
        }).catch(function () {});
      } catch (_) {}
    }

    function ConvatShowRuntimeError(error) {
      const host = document.getElementById("convat-error");
      if (host) {
        host.hidden = false;
        host.style.display = "block";
        host.textContent = "";

        const title = document.createElement("h2");
        title.textContent = "Runtime error";

        const copy = document.createElement("p");
        copy.textContent =
          "The bundle loaded, but the component threw during render. " +
          "The coverage panel stays visible so you can see what was mocked or stubbed.";

        const stack = document.createElement("pre");
        stack.textContent = ConvatRuntimeStack(error);

        host.appendChild(title);
        host.appendChild(copy);
        host.appendChild(stack);
      }

      // EHS §3.5: a runtime failure makes the preview PARTIAL at best, even
      // when dependency analysis alone produced a FULL report.
      ConvatSetStatus("PARTIAL");
      // Surface the receipt instead of leaving it collapsed.
      if (
        window.__CONVAT_PANEL__ &&
        typeof window.__CONVAT_PANEL__.open === "function"
      ) {
        window.__CONVAT_PANEL__.open();
      }
      ConvatReportRuntimeError(error);
    }

    function ConvatClearRuntimeError() {
      const host = document.getElementById("convat-error");
      if (host) {
        host.textContent = "";
        host.style.display = "none";
        host.hidden = true;
      }
      ConvatRestoreStatus();
    }

    class ConvatErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null, version: props.version };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      static getDerivedStateFromProps(props, state) {
        // A new prop update is a fresh chance to render: without this, the
        // first runtime error would permanently hide the component and make
        // the fallback JSON editors look broken (CONV-303).
        if (props.version !== state.version) {
          return { error: null, version: props.version };
        }
        return null;
      }
      componentDidCatch(error) {
        ConvatShowRuntimeError(error);
      }
      render() {
        return this.state.error ? null : this.props.children;
      }
    }

    ${providers}

    if (typeof ConvatComponent !== "function") {
      throw new Error("Convat could not resolve an exported component.");
    }

    const ConvatRoot = ReactDOM.createRoot(document.getElementById("convat-root"));
    let ConvatVersion = 0;

    function ConvatRender() {
      ConvatVersion += 1;
      ConvatRoot.render(
        React.createElement(
          ConvatErrorBoundary,
          { version: ConvatVersion },
          ${tree}
        )
      );
    }

    // CONV-302: the one and only state channel. The sidebar posts partial prop
    // updates; nothing else mutates ConvatProps after launch.
    window.addEventListener("message", (event) => {
      // jsdom reports a null source for same-window messages; browsers report
      // the window itself. Reject only a known foreign source.
      if (event.source !== null && event.source !== window) return;
      const data = event.data;
      if (!data || data.type !== "convat:set-props") return;
      if (!data.values || typeof data.values !== "object") return;
      ConvatProps = Object.assign({}, ConvatProps, data.values);
      ConvatClearRuntimeError();
      ConvatRender();
    });

    ConvatRender();
  `;
}

/** Emits a JS literal, keeping function props as real no-ops. */
function toLiteral(value: unknown): string {
  if (typeof value === "function") return "function () {}";

  if (Array.isArray(value)) {
    return `[${value.map(toLiteral).join(", ")}]`;
  }

  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, entry]) => `${JSON.stringify(key)}: ${toLiteral(entry)}`
    );
    return `{ ${entries.join(", ")} }`;
  }

  return JSON.stringify(value) ?? "null";
}

// ─────────────────────────────────────────────────────────────────────────
// Plugins
// ─────────────────────────────────────────────────────────────────────────

function targetPlugin(target: ResolvedTarget): Plugin {
  return {
    name: "convat-target",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^convat:target$/ }, () => ({
        path: "target",
        namespace: TARGET_NAMESPACE,
      }));

      pluginBuild.onLoad(
        { filter: /.*/, namespace: TARGET_NAMESPACE },
        () => ({
          contents: target.code,
          loader: loaderFor(target.filePath),
          resolveDir: target.filePath
            ? dirname(target.filePath)
            : (target.projectRoot ?? process.cwd()),
        })
      );
    },
  };
}

function runtimePlugin(): Plugin {
  return {
    name: "convat-runtime",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) => {
        if (!RUNTIME_IMPORTS.has(args.path)) return undefined;
        return { path: args.path, namespace: RUNTIME_NAMESPACE };
      });

      pluginBuild.onLoad(
        { filter: /.*/, namespace: RUNTIME_NAMESPACE },
        (args) => ({
          contents: runtimeShim(args.path),
          loader: "js",
        })
      );
    },
  };
}

function stylePlugin(
  tailwindSources: TailwindSource[],
  indexByFile: Map<string, number>,
  styleFiles: BundledStyleFile[],
  styleFileSet: Set<string>
): Plugin {
  const record = (file: string, kind: BundledStyleKind): void => {
    if (styleFileSet.has(file)) return;
    styleFileSet.add(file);
    styleFiles.push({ file, kind });
  };

  return {
    name: "convat-style",
    setup(pluginBuild) {
      // Preprocessor syntax (Sass/Less/Stylus) cannot be evaluated by esbuild.
      // Keep the JS shim so the import never breaks the bundle; the
      // style-resolver reports it honestly.
      pluginBuild.onResolve({ filter: /\.(scss|sass|less|styl)$/i }, (args) => {
        const resolved = resolve(args.resolveDir, args.path);
        record(resolved, preprocessorKind(resolved));
        return { path: args.path, namespace: STYLE_SHIM_NAMESPACE };
      });

      // A relative CSS import that does not exist must not fail the bundle
      // (hard rule 5). Bare specifiers fall through so the stub plugin can
      // route a classified missing package.
      pluginBuild.onResolve({ filter: /\.css$/i }, (args) => {
        if (!args.path.startsWith(".") && !isAbsolute(args.path)) {
          return undefined;
        }
        const resolved = isAbsolute(args.path)
          ? args.path
          : resolve(args.resolveDir, args.path);
        if (existsSync(resolved)) return undefined;
        return { path: args.path, namespace: STYLE_SHIM_NAMESPACE };
      });

      pluginBuild.onResolve({ filter: ASSET_IMPORT }, (args) => {
        // Inside CSS, let esbuild's dataurl loader inline the asset; only JS
        // imports are replaced with an inert string.
        if (args.kind === "url-token") return undefined;
        return { path: args.path, namespace: ASSET_NAMESPACE };
      });

      // Plain CSS and CSS Modules are handled by esbuild. Tailwind sources are
      // recorded and replaced with a marker rule in document order. The
      // explicit `file` namespace keeps this off the JS shim namespace.
      pluginBuild.onLoad(
        { filter: /\.css$/i, namespace: "file" },
        (args) => {
          if (!existsSync(args.path)) {
            return { contents: "", loader: "css" as const };
          }
          record(
            args.path,
            args.path.endsWith(".module.css") ? "css-module" : "css"
          );
          return loadStylesheet(args.path, tailwindSources, indexByFile);
        }
      );

      pluginBuild.onLoad(
        { filter: /.*/, namespace: STYLE_SHIM_NAMESPACE },
        () => ({ contents: styleShim(), loader: "js" })
      );
      pluginBuild.onLoad(
        { filter: /.*/, namespace: ASSET_NAMESPACE },
        () => ({ contents: 'module.exports = "";', loader: "js" })
      );
    },
  };
}

function preprocessorKind(file: string): BundledStyleKind {
  if (file.endsWith(".scss")) return "scss";
  if (file.endsWith(".sass")) return "sass";
  if (file.endsWith(".less")) return "less";
  return "stylus";
}

function loadStylesheet(
  file: string,
  tailwindSources: TailwindSource[],
  indexByFile: Map<string, number>
): { contents: string; loader: "css" | "local-css" } {
  const text = readFileSync(file, "utf8");

  if (!TAILWIND_SOURCE.test(text)) {
    return {
      contents: text,
      loader: file.endsWith(".module.css") ? "local-css" : "css",
    };
  }

  let index = indexByFile.get(file);
  if (index === undefined) {
    index = tailwindSources.length;
    indexByFile.set(file, index);
    tailwindSources.push({ file, text, index });
  }

  // One-rule placeholder reserving this stylesheet's position in the bundled
  // CSS. style-resolver swaps it for the compiled Tailwind output.
  return {
    contents: `.${TAILWIND_MARKER_CLASS}-${index}{--${TAILWIND_MARKER_CLASS}:${index}}`,
    loader: "css",
  };
}

function stubPlugin(
  stubByPath: Map<string, StubContract>,
  unresolvedPaths: Set<string>,
  tsconfig: TsconfigMapping | undefined
): Plugin {
  return {
    name: "convat-stubs",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) => {
        const stub = stubByPath.get(args.path);
        if (stub) return { path: args.path, namespace: STUB_NAMESPACE };

        if (unresolvedPaths.has(args.path)) {
          return { path: args.path, namespace: MISSING_NAMESPACE };
        }

        if (tsconfig && isBareSpecifier(args.path)) {
          const matched = tsconfig.match(args.path);
          if (matched) return { path: matched };
        }

        return undefined;
      });

      pluginBuild.onLoad(
        { filter: /.*/, namespace: STUB_NAMESPACE },
        (args) => ({ contents: stubSource(stubByPath.get(args.path)), loader: "js" })
      );
      pluginBuild.onLoad(
        { filter: /.*/, namespace: MISSING_NAMESPACE },
        () => ({ contents: genericFallbackSource(), loader: "js" })
      );
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Module sources
// ─────────────────────────────────────────────────────────────────────────

function runtimeShim(specifier: string): string {
  switch (specifier) {
    case "react":
      return "module.exports = window.React;";
    case "react-dom":
    case "react-dom/client":
      return "module.exports = window.ReactDOM;";
    case "react-dom/server":
      return "module.exports = window.ReactDOMServer || {};";
    case "react/jsx-runtime":
    case "react/jsx-dev-runtime":
      return `
        const React = window.React;
        function convatCreateElement(type, props, key) {
          const { children, ...rest } = props || {};
          if (key !== undefined) rest.key = key;
          return children === undefined
            ? React.createElement(type, rest)
            : React.createElement(type, rest, children);
        }
        module.exports = {
          Fragment: React.Fragment,
          jsx: convatCreateElement,
          jsxs: convatCreateElement,
          jsxDEV: convatCreateElement,
        };
      `;
    default:
      return "module.exports = {};";
  }
}

function styleShim(): string {
  return `
    const styles = new Proxy({}, {
      get(_target, key) {
        if (key === "__esModule") return false;
        return String(key);
      },
    });
    module.exports = styles;
  `;
}

function stubSource(stub: StubContract | undefined): string {
  if (!stub) return genericFallbackSource();

  const names = stub.exportNames.filter((name) => name !== "default");

  switch (stub.mockStrategy) {
    case "render-children-passthrough":
      return `
        const React = window.React;
        function ConvatStub(props) {
          return React.createElement(React.Fragment, null, props ? props.children : null);
        }
        module.exports = ConvatStub;
        ${names.map((name) => `module.exports[${JSON.stringify(name)}] = ConvatStub;`).join("\n")}
      `;
    case "noop-function":
      return `
        function ConvatNoop() { return []; }
        module.exports = ConvatNoop;
        ${names.map((name) => `module.exports[${JSON.stringify(name)}] = ConvatNoop;`).join("\n")}
      `;
    case "empty-object":
      return `
        const ConvatValue = {};
        module.exports = ConvatValue;
        ${names.map((name) => `module.exports[${JSON.stringify(name)}] = ConvatValue;`).join("\n")}
      `;
    case "placeholder-asset":
      return "module.exports = \"\";";
    case "generic-fallback":
    default:
      return genericFallbackSource(names);
  }
}

function genericFallbackSource(names: string[] = []): string {
  return `
    const generic = new Proxy(function () {}, {
      get(_target, key) {
        if (key === "__esModule") return false;
        if (key === Symbol.toPrimitive) return () => "";
        if (key === "toString") return () => "";
        return generic;
      },
      apply() { return null; },
      construct() { return {}; },
    });
    module.exports = generic;
    ${names.map((name) => `module.exports[${JSON.stringify(name)}] = generic;`).join("\n")}
  `;
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

interface TsconfigMapping {
  match: (specifier: string) => string | undefined;
}

function loadTsconfig(target: ResolvedTarget): TsconfigMapping | undefined {
  if (!target.tsconfigPath) return undefined;

  const loaded = loadConfig(dirname(target.tsconfigPath));
  if (loaded.resultType !== "success") return undefined;

  return {
    match: createMatchPath(loaded.absoluteBaseUrl, loaded.paths),
  };
}

function isBareSpecifier(specifier: string): boolean {
  return !specifier.startsWith(".") && !isAbsolute(specifier);
}

function loaderFor(filePath: string | null): "tsx" | "ts" | "jsx" | "js" {
  if (!filePath) return "tsx";
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (filePath.endsWith(".js")) return "js";
  return "ts";
}

function toBundleError(error: unknown, target: ResolvedTarget): BundleError {
  const failure = error as {
    errors?: Array<{ text?: string; location?: { file?: string; line?: number } | null }>;
    message?: string;
  };

  const first = failure.errors?.[0];
  if (first) {
    return new BundleError(
      first.text ?? "Bundle failed",
      sourceFile(first.location?.file, target),
      first.location?.line ?? undefined
    );
  }

  return new BundleError(failure.message ?? String(error));
}

/**
 * esbuild reports errors from the virtual `convat:target` module, e.g.
 * `convat-target:target`, which is meaningless to the user. Map it back to the
 * real file (or `<stdin>`) so both the browser panel and stderr name the source
 * they can actually edit (CONV-401).
 */
function sourceFile(
  reported: string | undefined,
  target: ResolvedTarget
): string | undefined {
  if (reported !== undefined && !reported.startsWith(`${TARGET_NAMESPACE}:`)) {
    return reported;
  }
  if (target.filePath !== null) {
    return target.filePath;
  }
  return target.source === "stdin" ? "<stdin>" : undefined;
}

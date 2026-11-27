/**
 * shell-generator (CONV-111 / CONV-301 / CONV-305)
 *
 * Builds the HTML shell: one React runtime, then the component bundle, then the
 * coverage panel and sidebar. Styles are local; no CDN.
 *
 * The runtime comes from the packaged React dependency (D1), loaded exactly
 * once per page and before the component bundle. The sidebar is plain browser
 * code (D21) and communicates with the component bundle only through the
 * `convat:set-props` postMessage channel (CONV-302).
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import type {
  CapabilityReport,
  MockedProps,
  PropDescriptor,
  StubContract,
  StubManifest,
  StyleFidelity,
  StyleSource,
} from "../types/index.js";

const require = createRequire(import.meta.url);

let reactRuntime: string | undefined;
let reactDomRuntime: string | undefined;

export interface ShellOptions {
  /** Prop descriptors, so the sidebar can pick a control per PropCategory. */
  props: PropDescriptor[];
  /** Prebuilt sidebar bundle from `src/sidebar/index.ts`. */
  sidebarScript: string;
  /** Absolute path to the `--css` stylesheet, already validated by the CLI. */
  cssPath?: string;
  /** Resolved project CSS from the style-resolver (Tailwind, CSS Modules, …). */
  styleCss?: string;
  /** Style mechanisms actually applied, for the panel's Styles section. */
  styleSources?: StyleSource[];
  /** Only file targets with watching enabled open the HMR socket. */
  hmr?: boolean;
}

export function generateShell(
  bundleCode: string,
  mockedProps: MockedProps,
  capability: CapabilityReport,
  stubs: StubManifest,
  options: ShellOptions
): string {
  const cliCss = options.cssPath ? readFileSync(options.cssPath, "utf8") : "";
  const styles = composeStyles(options.styleCss ?? "", cliCss);
  const bootstrap = JSON.stringify({
    report: capability,
    stubs,
    mockedProps: {
      values: mockedProps.values,
      fallbackFields: mockedProps.fallbackFields,
    },
    props: options.props,
    hmr: options.hmr === true,
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />
  <title>Convat preview</title>
  <style>${styles}</style>
</head>
<body>
  <button
    id="convat-panel-toggle"
    type="button"
    aria-controls="convat-panel"
    aria-expanded="false"
    aria-label="Show coverage panel"
    title="Coverage panel"
  >
    <span id="convat-toggle-status" class="convat-status" data-status="${capability.status}">${capability.status}</span>
    <span class="convat-toggle-label">Status</span>
    <svg class="convat-toggle-chevron" aria-hidden="true" viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5 5 6.5l3-3" /></svg>
  </button>
  <aside id="convat-panel" aria-label="Coverage and prop controls" hidden>
    ${coveragePanel(mockedProps, capability, stubs, options.styleSources ?? [])}
    <div id="convat-controls"></div>
  </aside>
  <main id="convat-stage">
    <div id="convat-root"></div>
    <section id="convat-error" role="alert" hidden></section>
  </main>
  <div id="convat-toasts" role="status" aria-live="polite"></div>
  <script>${scriptSafe(runtimeScript("react"))}</script>
  <script>${scriptSafe(runtimeScript("react-dom"))}</script>
  <script>window.__CONVAT__ = ${scriptSafe(bootstrap)};</script>
  <script>${scriptSafe(bundleCode)}</script>
  <script>${scriptSafe(options.sidebarScript)}</script>
  <script>${scriptSafe(panelToggleScript())}</script>
</body>
</html>
`;
}

/**
 * Collapsed by default; the floating panel overlays the preview instead of
 * shrinking it. Esc and the close button both collapse it.
 */
function panelToggleScript(): string {
  return `
    (function () {
      var panel = document.getElementById("convat-panel");
      var toggle = document.getElementById("convat-panel-toggle");
      if (!panel || !toggle) return;

      function setOpen(open) {
        panel.hidden = !open;
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
        toggle.setAttribute("aria-label", open ? "Hide coverage panel" : "Show coverage panel");
      }

      // The bundle calls this on a runtime error so the receipt is visible.
      window.__CONVAT_PANEL__ = {
        open: function () { setOpen(true); },
        close: function () { setOpen(false); },
        toggle: function () { setOpen(panel.hidden); }
      };

      toggle.addEventListener("click", function () { setOpen(panel.hidden); });

      var close = panel.querySelector(".convat-panel-close");
      if (close) close.addEventListener("click", function () { setOpen(false); });

      document.addEventListener("keydown", function (event) {
        if (event.key === "Escape" && !panel.hidden) setOpen(false);
      });
    })();
  `;
}

/**
 * CSP: no remote origins, ever. Inline scripts/styles are unavoidable for a
 * single-file shell; the component's own CSS assets are inlined as data URLs.
 * WebSocket is limited to loopback for HMR (security note §share).
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "media-src data:",
  "connect-src 'self' ws://localhost:* ws://127.0.0.1:*",
].join("; ");

/**
 * Layer order is declared once, first, so it governs every stylesheet:
 * Tailwind's layers sit above the browser default, and Convat's own panel
 * chrome sits above them so preflight can never restyle the panel.
 * `--css` stays unlayered, so it wins over everything, as the user expects.
 */
const LAYER_ORDER =
  "@layer properties, theme, base, components, utilities, convat-compat;";

function composeStyles(projectCss: string, cliCss: string): string {
  return [
    LAYER_ORDER,
    `@layer convat-compat {${compatibilityStyles()}}`,
    projectCss,
    cliCss,
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

// ─────────────────────────────────────────────────────────────────────────
// Runtime assets (D1)
// ─────────────────────────────────────────────────────────────────────────

function runtimeScript(pkg: "react" | "react-dom"): string {
  if (pkg === "react") {
    reactRuntime ??= readUmd("react", "react.production.min.js");
    return reactRuntime;
  }

  reactDomRuntime ??= readUmd("react-dom", "react-dom.production.min.js");
  return reactDomRuntime;
}

function readUmd(pkg: string, file: string): string {
  const packageJson = require.resolve(`${pkg}/package.json`);
  return readFileSync(join(dirname(packageJson), "umd", file), "utf8");
}

// ─────────────────────────────────────────────────────────────────────────
// Coverage panel (Error Handling Spec §4)
// ─────────────────────────────────────────────────────────────────────────

function coveragePanel(
  mockedProps: MockedProps,
  capability: CapabilityReport,
  stubs: StubManifest,
  styleSources: StyleSource[]
): string {
  const totalProps = Object.keys(mockedProps.values).length;
  const cleanProps = totalProps - mockedProps.fallbackFields.length;

  const fallbackLine =
    mockedProps.fallbackFields.length > 0
      ? `<li>⚠ ${mockedProps.fallbackFields.length} need JSON input: ${mockedProps.fallbackFields
          .map(
            (name) =>
              `<button type="button" class="convat-scroll" data-scroll-prop="${escapeHtml(name)}">${escapeHtml(name)}</button>`
          )
          .join(", ")}</li>`
      : "";

  const stubLines = stubs.stubs
    .map(
      (stub) =>
        `<li><details class="convat-stub"><summary>⚠ ${escapeHtml(stub.importPath)} → ${kindLabel(stub)} stub (${confidenceCopy(stub.confidence)})</summary>${
          stub.reason ? `<p>${escapeHtml(stub.reason)}</p>` : ""
        }</details></li>`
    )
    .join("");

  const providerLines = stubs.providerStubs
    .map(
      (provider) =>
        `<li>⚠ ${escapeHtml(provider.providerName)} → ${provider.wrapStrategy}</li>`
    )
    .join("");

  const styleLine = styleSummary(capability, styleSources);

  const dependencyLines =
    stubs.stubs.length > 0
      ? `<li>⚠ ${stubs.stubs.length} stubbed</li>${stubLines}`
      : `<li>✓ none stubbed</li>`;

  const providerSection =
    stubs.providerStubs.length === 0
      ? "<li>✓ none mocked</li>"
      : `<li>⚠ ${stubs.providerStubs.length} mocked</li>${providerLines}`;

  return `<div class="convat-panel-head">
    <h1 class="convat-status" data-status="${capability.status}">Preview Status: ${capability.status}</h1>
    <button type="button" class="convat-panel-close" aria-label="Close coverage panel" title="Close"><svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"><path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" /></svg></button>
  </div>
  <section>
    <h2>Props</h2>
    <ul>
      <li>✓ ${cleanProps}/${totalProps} generated</li>
      ${fallbackLine}
    </ul>
  </section>
  <section>
    <h2>Dependencies</h2>
    <ul>
      <li>✓ ${capability.resolvedImports.length} resolved</li>
      ${dependencyLines}
    </ul>
  </section>
  <section>
    <h2>Providers</h2>
    <ul>${providerSection}</ul>
  </section>
  <section>
    <h2>Styles</h2>
    <ul>${styleLine}</ul>
  </section>`;
}

function styleSummary(
  capability: CapabilityReport,
  sources: StyleSource[]
): string {
  const outcome = capability.styleOutcome ?? "none-needed";
  const headline: Record<typeof outcome, string> = {
    "none-needed": "✓ compatibility styles",
    exact: "✓ project styles applied",
    approximate: "⚠ project styles approximated",
    undetected: "⚠ styles not detected",
    failed: "✗ project styling failed",
  };

  const detail = sources
    .map((source) => {
      const where = source.file ? ` · ${escapeHtml(source.file)}` : "";
      const engine = source.engine ? ` (${escapeHtml(source.engine)})` : "";
      const note = source.detail ? ` — ${escapeHtml(source.detail)}` : "";
      return `<li class="convat-style-source">${fidelityIcon(source.fidelity)} ${escapeHtml(
        source.mechanism
      )}${where}${engine}${note}</li>`;
    })
    .join("");

  return `<li>${headline[outcome]}</li>${detail}`;
}

function fidelityIcon(fidelity: StyleFidelity): string {
  switch (fidelity) {
    case "exact":
      return "✓";
    case "approximate":
      return "⚠";
    case "unresolved":
      return "⚠";
    case "failed":
      return "✗";
  }
}


function kindLabel(stub: StubContract): string {
  switch (stub.kind) {
    case "ui-component":
      return "ui-component";
    case "hook":
      return "hook";
    case "utility":
      return "utility";
    case "asset":
      return "asset";
    case "context":
      return "context";
    case "unknown":
      return "generic";
  }
}

function confidenceCopy(confidence: StubContract["confidence"]): string {
  return `${confidence} confidence — inferred from usage pattern`;
}

// ─────────────────────────────────────────────────────────────────────────
// Styles and escaping
// ─────────────────────────────────────────────────────────────────────────

function compatibilityStyles(): string {
  return `
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; }
    #convat-stage { min-height: 100vh; padding: 24px; }
    #convat-panel-toggle {
      position: fixed;
      left: 16px;
      bottom: 16px;
      z-index: 2147483001;
      display: inline-flex;
      align-items: center;
      gap: 9px;
      padding: 9px 14px;
      border: 1px solid rgba(128, 128, 128, 0.3);
      border-radius: 999px;
      background: Canvas;
      background: color-mix(in srgb, Canvas 86%, transparent);
      backdrop-filter: blur(14px) saturate(150%);
      -webkit-backdrop-filter: blur(14px) saturate(150%);
      color: CanvasText;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.01em;
      line-height: 1;
      cursor: pointer;
      box-shadow:
        0 1px 2px rgba(0, 0, 0, 0.12),
        0 10px 28px -10px rgba(0, 0, 0, 0.45);
      transition: transform 160ms ease, box-shadow 200ms ease, border-color 200ms ease;
    }
    #convat-panel-toggle:hover {
      border-color: rgba(128, 128, 128, 0.5);
      box-shadow:
        0 2px 4px rgba(0, 0, 0, 0.14),
        0 16px 36px -12px rgba(0, 0, 0, 0.5);
      transform: translateY(-1px);
    }
    #convat-panel-toggle:active { transform: translateY(0) scale(0.98); }
    #convat-panel-toggle:focus-visible {
      outline: 2px solid rgba(96, 165, 250, 0.85);
      outline-offset: 3px;
    }
    #convat-toggle-status { display: inline-flex; align-items: center; gap: 7px; }
    #convat-toggle-status::before {
      content: "";
      width: 7px;
      height: 7px;
      flex: 0 0 auto;
      border-radius: 50%;
      background: currentColor;
      box-shadow: 0 0 0 3px rgba(128, 128, 128, 0.2);
    }
    .convat-toggle-label { opacity: 0.5; font-weight: 500; }
    .convat-toggle-chevron {
      width: 10px;
      height: 10px;
      flex: 0 0 auto;
      display: block;
      opacity: 0.55;
      transform: rotate(180deg);
      transform-origin: center;
      transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    #convat-panel-toggle[aria-expanded="true"] .convat-toggle-chevron {
      transform: rotate(0deg);
    }
    #convat-panel {
      position: fixed;
      left: 16px;
      bottom: 64px;
      z-index: 2147483000;
      width: min(380px, calc(100vw - 32px));
      max-height: calc(100vh - 96px);
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 18px;
      border: 1px solid rgba(128, 128, 128, 0.28);
      border-radius: 18px;
      background: Canvas;
      background: color-mix(in srgb, Canvas 88%, transparent);
      backdrop-filter: blur(20px) saturate(150%);
      -webkit-backdrop-filter: blur(20px) saturate(150%);
      color: CanvasText;
      box-shadow:
        0 1px 2px rgba(0, 0, 0, 0.1),
        0 28px 72px -20px rgba(0, 0, 0, 0.55);
      transform-origin: bottom left;
      scrollbar-width: thin;
      transition:
        opacity 170ms ease,
        transform 240ms cubic-bezier(0.22, 1, 0.36, 1),
        display 240ms allow-discrete;
    }
    #convat-panel[hidden] {
      display: none;
      opacity: 0;
      transform: translateY(10px) scale(0.98);
    }
    @starting-style {
      #convat-panel { opacity: 0; transform: translateY(10px) scale(0.98); }
    }
    @media (prefers-reduced-motion: reduce) {
      #convat-panel,
      #convat-panel-toggle,
      .convat-toggle-chevron { transition: none; }
    }
    .convat-panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-bottom: 12px;
      margin-bottom: 14px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.2);
    }
    #convat-panel h1 {
      display: flex;
      align-items: center;
      gap: 8px;
      margin: 0;
      font-size: 15px;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    #convat-panel h1::before {
      content: "";
      width: 8px;
      height: 8px;
      flex: 0 0 auto;
      border-radius: 50%;
      background: currentColor;
      box-shadow: 0 0 0 3px rgba(128, 128, 128, 0.22);
    }
    .convat-panel-close {
      flex: 0 0 auto;
      width: 34px;
      height: 34px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 10px;
      background: transparent;
      color: inherit;
      opacity: 0.65;
      cursor: pointer;
      transition: background-color 160ms ease, border-color 160ms ease, opacity 160ms ease;
    }
    .convat-panel-close svg { display: block; }
    .convat-panel-close:hover {
      opacity: 1;
      border-color: rgba(128, 128, 128, 0.2);
      background: rgba(128, 128, 128, 0.16);
    }
    .convat-panel-close:focus-visible {
      outline: 2px solid rgba(96, 165, 250, 0.85);
      outline-offset: 2px;
    }
    #convat-panel h2 {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      opacity: 0.55;
      margin: 0 0 8px;
    }
    #convat-panel ul { list-style: none; padding-left: 0; margin: 0; }
    #convat-panel li { margin: 5px 0; font-size: 12.5px; line-height: 1.5; }
    #convat-panel section {
      margin-bottom: 14px;
      padding-bottom: 14px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.16);
    }
    #convat-panel section:last-child { margin-bottom: 0; padding-bottom: 0; border-bottom: 0; }
    .convat-status[data-status="FULL"] { color: #1a7f37; }
    .convat-status[data-status="PARTIAL"] { color: #9a6700; }
    .convat-status[data-status="FAILED"] { color: #b00020; }
    .convat-controls-section { padding-top: 0; }
    .convat-control { display: grid; gap: 4px; margin-bottom: 12px; }
    .convat-control label { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
    .convat-required { font-weight: 400; opacity: 0.65; }
    .convat-control input[type="text"],
    .convat-control input[type="number"],
    .convat-control select,
    .convat-control textarea {
      width: 100%;
      padding: 8px 10px;
      border: 1px solid rgba(128, 128, 128, 0.32);
      border-radius: 9px;
      background: transparent;
      color: inherit;
      font: inherit;
      transition: border-color 160ms ease, box-shadow 160ms ease;
    }
    .convat-control input[type="text"]:focus-visible,
    .convat-control input[type="number"]:focus-visible,
    .convat-control select:focus-visible,
    .convat-control textarea:focus-visible {
      outline: none;
      border-color: rgba(96, 165, 250, 0.8);
      box-shadow: 0 0 0 3px rgba(96, 165, 250, 0.2);
    }
    .convat-control input[type="checkbox"] { width: 18px; height: 18px; }
    .convat-control textarea { min-height: 72px; font-family: ui-monospace, monospace; font-size: 12px; resize: vertical; }
    .convat-control input[aria-invalid="true"],
    .convat-control textarea[aria-invalid="true"] { border-color: #b00020; }
    .convat-field-error { color: #b00020; font-size: 12px; margin: 0; }
    .convat-muted { font-size: 12px; opacity: 0.7; margin: 4px 0; }
    .convat-function-prop { display: grid; gap: 4px; }
    .convat-scroll { background: none; border: 0; padding: 0; color: inherit; text-align: left; cursor: pointer; font: inherit; }
    .convat-scroll:hover { text-decoration: underline; }
    .convat-stub summary { cursor: pointer; overflow-wrap: anywhere; }
    .convat-stub p { margin: 4px 0 0 16px; font-size: 12px; opacity: 0.8; }
    #convat-event-log { max-height: 180px; overflow-y: auto; font-size: 12px; }
    #convat-event-log li { border-bottom: 1px solid #8883; padding: 4px 0; overflow-wrap: anywhere; }
    #convat-event-log time { opacity: 0.6; }
    #convat-error {
      margin-top: 24px;
      padding: 16px;
      border: 1px solid #b00020;
      border-radius: 8px;
      background: #b0002010;
    }
    #convat-error h2 { margin: 0 0 6px; font-size: 16px; color: #b00020; }
    #convat-error p { margin: 0 0 12px; font-size: 13px; opacity: 0.85; }
    #convat-error pre {
      margin: 0;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-family: ui-monospace, monospace;
      font-size: 12px;
      color: inherit;
    }
    #convat-toasts { position: fixed; right: 16px; bottom: 16px; display: grid; gap: 8px; z-index: 10; max-width: 360px; }
    .convat-toast { padding: 10px 12px; border: 1px solid #8886; border-radius: 6px; background: Canvas; color: CanvasText; box-shadow: 0 4px 16px #0003; font-size: 13px; overflow-wrap: anywhere; }
    .convat-toast strong { display: block; margin-bottom: 2px; }
    .convat-button, button { font: inherit; padding: 6px 12px; }
    input, textarea, select { font: inherit; }
  `;
}

function scriptSafe(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

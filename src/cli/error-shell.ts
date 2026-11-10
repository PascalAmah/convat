/**
 * In-browser presentation for a `BundleError` (EHS §3.5).
 *
 * A bundle failure is a full-page Error Boundary state: there is no component
 * to render and no live coverage panel to preserve. `RuntimeError` is handled
 * by the in-bundle boundary instead, which keeps the coverage panel visible.
 */

import type {
  BundleError,
  CapabilityReport,
  MockedProps,
  StubManifest,
} from "../types/index.js";

export function generateBundleErrorShell(
  error: BundleError,
  capability: CapabilityReport,
  mockedProps: MockedProps,
  stubs: StubManifest
): string {
  const location =
    error.file !== undefined
      ? `<p class="location">${escapeHtml(error.file)}${
          error.line !== undefined ? `:${error.line}` : ""
        }</p>`
      : "";

  const stack =
    error.stack !== undefined && error.stack !== error.message
      ? `<details><summary>Stack trace</summary><pre class="stack">${escapeHtml(error.stack)}</pre></details>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Convat preview — bundle error</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { margin: 0; padding: 24px; }
    main { max-width: 960px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    h2 { font-size: 16px; margin: 0 0 6px; color: #b00020; }
    .panel { margin-top: 24px; padding: 16px; border: 1px solid #b00020; border-radius: 8px; background: #b0002010; }
    .location { font-family: ui-monospace, monospace; opacity: 0.8; margin: 0 0 12px; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: 12px; border: 1px solid #8886; border-radius: 6px; }
    pre.stack { font-size: 12px; }
    summary { cursor: pointer; }
    .summary { margin-top: 8px; opacity: 0.8; }
    .note { margin-top: 16px; opacity: 0.8; }
  </style>
</head>
<body>
  <main>
    <h1>Preview Status: FAILED — bundle error</h1>
    <p class="note">Convat could not build a browser bundle for this file. The preview server is still running so you can fix the source and let HMR reload it.</p>
    <section class="panel" role="alert">
      <h2>Error Boundary — Bundle error</h2>
      ${location}
      <pre>${escapeHtml(error.message)}</pre>
      ${stack}
    </section>
    <p class="summary">${escapeHtml(summaryLine(capability, mockedProps, stubs))}</p>
  </main>
</body>
</html>
`;
}

function summaryLine(
  capability: CapabilityReport,
  mockedProps: MockedProps,
  stubs: StubManifest
): string {
  const total = Object.keys(mockedProps.values).length;
  return (
    `Capability ${capability.status} · ${total - mockedProps.fallbackFields.length}/${total} props generated · ` +
    `${capability.resolvedImports.length} imports resolved · ${stubs.stubs.length} stubbed · ` +
    `${stubs.providerStubs.length} providers mocked`
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

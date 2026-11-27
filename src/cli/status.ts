/**
 * Status output (CONV-204, CLI Spec §4).
 *
 * Everything here is derived from `CapabilityReport` + `StubManifest` +
 * `MockedProps`. The CLI never recomputes status — a second author of status is
 * exactly the drift the spec forbids.
 */

import type {
  CapabilityReport,
  MockedProps,
  StubContract,
  StubManifest,
  StyleFidelity,
  StyleOutcome,
  StyleSource,
} from "../types/index.js";

/** Single-line form printed by default (CLI Spec §4). */
export function formatStatusLine(
  report: CapabilityReport,
  stubs: StubManifest,
  mockedProps: MockedProps,
  styles: StyleSource[] = []
): string {
  const icon = report.status === "FULL" ? "✓" : "⚠";
  const details = detailSegments(report, stubs, mockedProps, styles);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `${icon} Preview ready — ${report.status}${suffix}`;
}

/** Preview-level status when esbuild could not produce a bundle (EHS §3.5). */
export function formatBundleErrorStatus(): string {
  return "✗ Preview ready — FAILED (bundle error)";
}

/** Full breakdown printed with `--verbose-status` (CLI Spec §4). */
export function formatVerboseStatus(
  report: CapabilityReport,
  stubs: StubManifest,
  mockedProps: MockedProps,
  url: string,
  styles: StyleSource[] = []
): string {
  const totalProps = Object.keys(mockedProps.values).length;
  const cleanProps = totalProps - mockedProps.fallbackFields.length;

  const propsLines = [`✓ ${cleanProps}/${totalProps} generated`];
  if (mockedProps.fallbackFields.length > 0) {
    propsLines.push(
      `⚠ ${mockedProps.fallbackFields.length} need JSON input: ${mockedProps.fallbackFields.join(", ")}`
    );
  }

  const dependencyLines = [`✓ ${report.resolvedImports.length} resolved`];
  if (stubs.stubs.length > 0) {
    dependencyLines.push(`⚠ ${stubs.stubs.length} stubbed`);
    for (const stub of stubs.stubs) {
      dependencyLines.push(`   ⚠ ${stubLabel(stub)}`);
    }
  }

  const providers =
    stubs.providerStubs.length === 0
      ? ["✓ none"]
      : [
          `⚠ ${stubs.providerStubs.length} mocked (${stubs.providerStubs
            .map((provider) => provider.providerName)
            .join(", ")})`,
        ];

  return [
    `Preview Status: ${report.status}`,
    "",
    "Props",
    ...propsLines,
    "",
    "Dependencies",
    ...dependencyLines,
    "",
    "Providers",
    ...providers,
    "",
    "Styles",
    ...styleLines(report, styles),
    "",
    `Preview running at ${url}`,
  ].join("\n");
}

/** Same headline and per-source fidelity the browser panel shows (styling design §6). */
const STYLE_HEADLINES: Record<StyleOutcome, string> = {
  "none-needed": "✓ compatibility styles",
  exact: "✓ project styles applied",
  approximate: "⚠ project styles approximated",
  undetected: "⚠ styles not detected",
  failed: "✗ project styling failed",
};

function styleLines(
  report: CapabilityReport,
  sources: StyleSource[]
): string[] {
  if (report.styleOutcome === undefined) {
    // Fidelity is unknown until the style-resolver runs; never claim it.
    return report.styleRequirements.length > 0
      ? ["⚠ compatibility mode"]
      : ["✓ compatibility styles"];
  }

  const lines = [STYLE_HEADLINES[report.styleOutcome]];
  for (const source of sources) {
    const where = source.file !== undefined ? ` · ${source.file}` : "";
    const engine = source.engine !== undefined ? ` (${source.engine})` : "";
    const note = source.detail !== undefined ? ` — ${source.detail}` : "";
    lines.push(
      `   ${fidelityIcon(source.fidelity)} ${source.mechanism}${where}${engine}${note}`
    );
  }
  return lines;
}

function fidelityIcon(fidelity: StyleFidelity): string {
  return fidelity === "exact" ? "✓" : fidelity === "failed" ? "✗" : "⚠";
}

function detailSegments(
  report: CapabilityReport,
  stubs: StubManifest,
  mockedProps: MockedProps,
  styles: StyleSource[]
): string[] {
  const segments: string[] = [];
  const stubCount = stubs.stubs.length;
  const providerCount = stubs.providerStubs.length;
  const fallbackCount = mockedProps.fallbackFields.length;
  const styleCount = approximatedStyleCount(report, styles);

  if (stubCount > 0) {
    segments.push(`${stubCount} ${plural(stubCount, "dependency", "dependencies")} stubbed`);
  }
  if (providerCount > 0) {
    segments.push(`${providerCount} ${plural(providerCount, "provider")} mocked`);
  }
  if (fallbackCount > 0) {
    segments.push(`${fallbackCount} ${plural(fallbackCount, "prop")} need JSON input`);
  }
  if (styleCount > 0) {
    segments.push(`${styleCount} ${plural(styleCount, "style requirement")} approximated`);
  }

  return segments;
}

/** Counts only styles that were not reproduced exactly, so an exact sheet adds no caveat. */
function approximatedStyleCount(
  report: CapabilityReport,
  styles: StyleSource[]
): number {
  if (styles.length > 0) {
    return styles.filter((source) => source.fidelity !== "exact").length;
  }
  if (report.styleOutcome === "exact" || report.styleOutcome === "none-needed") {
    return 0;
  }
  return report.styleRequirements.length;
}

function stubLabel(stub: StubContract): string {
  const confidence = `${stub.confidence} confidence — inferred from usage pattern`;
  return `${stub.importPath} → ${kindLabel(stub.kind)} stub (${confidence})`;
}

function kindLabel(kind: StubContract["kind"]): string {
  switch (kind) {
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

function plural(count: number, singular: string, pluralForm?: string): string {
  return count === 1 ? singular : (pluralForm ?? `${singular}s`);
}

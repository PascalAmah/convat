/**
 * Integration tests for automatic component styling (Phase 4.1).
 *
 * Each test builds a throwaway project on disk so discovery, bundling and
 * Tailwind compilation all run exactly as they do for a real user.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { extractComponent } from "../../src/ast-extractor/index.js";
import { bundleWithStyles } from "../../src/bundler/index.js";
import { applyStyleOutcome, assessCapability } from "../../src/capability-engine/index.js";
import { classifyDependencies } from "../../src/dependency-classifier/index.js";
import { generateStubs } from "../../src/dependency-stubber/index.js";
import { mockProps } from "../../src/prop-mocker/index.js";
import { resolveTarget } from "../../src/resolver/index.js";
import {
  discoverGlobalStyles,
  resolveStyles,
} from "../../src/style-resolver/index.js";
import type { ResolvedTarget, StyleResolution } from "../../src/types/index.js";

const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "convat-styling-"));
  temporary.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const file = join(root, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  }
  return root;
}

interface Run {
  target: ResolvedTarget;
  status: string;
  styles: StyleResolution;
  shell: string;
  themeCss: string;
}

async function run(root: string, relative: string): Promise<Run> {
  const { generateShell } = await import("../../src/shell-generator/index.js");
  const { generateSidebarScript } = await import("../../src/sidebar/index.js");

  const target = resolveTarget({ target: join(root, relative) });
  const manifest = extractComponent(target);
  const report = assessCapability(manifest);
  const mockedProps = mockProps(manifest.props);
  const classifications = classifyDependencies(report.unresolvedImports, {
    code: target.code,
    hookCalls: manifest.hookCalls,
  });
  const stubs = generateStubs(classifications, report.providerRequirements);

  const globalCssFiles = discoverGlobalStyles(target);
  const bundle = await bundleWithStyles(target, manifest, mockedProps, stubs, {
    globalCssFiles,
  });
  const styles = await resolveStyles({
    target,
    manifest,
    bundle,
    globalCssFiles,
  });
  applyStyleOutcome(report, styles.outcome);

  const shell = generateShell(bundle.js, mockedProps, report, stubs, {
    props: manifest.props,
    sidebarScript: await generateSidebarScript(),
    styleCss: styles.css,
    styleSources: styles.sources,
  });

  return {
    target,
    status: report.status,
    styles,
    shell,
    themeCss: bundle.css,
  };
}

const COMPONENT = `export function Features() {
  return (
    <section className="bg-ink-900 text-paper-50 panel sm:py-28">
      <h2 className="eyebrow text-[0.98rem] hover:underline">Features</h2>
    </section>
  );
}
`;

describe("style-resolver — Tailwind v4", () => {
  it("discovers the global stylesheet, compiles utilities, and keeps FULL", async () => {
    const root = project({
      "package.json": JSON.stringify({ name: "tailwind-app" }),
      "src/main.tsx": `import "./index.css";\nexport function App() { return null; }\n`,
      "src/index.css": `@import "tailwindcss";
@theme { --color-ink-900: #101319; --color-paper-50: #f6f5f1; }
@layer components { .panel { border: 1px solid #333; } .eyebrow { text-transform: uppercase; } }
`,
      "src/Features.tsx": COMPONENT,
    });

    const result = await run(root, "src/Features.tsx");

    expect(result.styles.outcome).toBe("exact");
    expect(result.status).toBe("FULL");
    expect(result.styles.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mechanism: "tailwind-v4",
          file: "src/index.css",
          fidelity: "exact",
        }),
      ])
    );

    const css = result.styles.css;
    expect(css).toContain("--color-ink-900");
    expect(css).toContain(".bg-ink-900");
    expect(css).toContain(".text-paper-50");
    expect(css).toContain(".panel");
    expect(css).toContain(".eyebrow");
    expect(css).toMatch(/@media[^{]*(min-width|width\s*>=)/);
    expect(css).toContain("0.98rem");
    expect(css).toContain(":hover");

    // No marker rules leaked into the browser CSS.
    expect(css).not.toContain("convat-tw");

    // The shell declares layer order first and locks the page down with CSP.
    expect(result.shell.indexOf("@layer theme, base, components, utilities")).toBeGreaterThanOrEqual(0);
    expect(result.shell).toContain("Content-Security-Policy");
    expect(result.shell).toContain("connect-src 'self' ws://localhost:* ws://127.0.0.1:*");
    expect(result.shell).toContain("project styles applied");
  });
});

describe("style-resolver — plain CSS and CSS Modules", () => {
  it("bundles both exactly", async () => {
    const root = project({
      "src/Features.tsx": `import "./global.css";
import styles from "./Panel.module.css";
export function Features() {
  return <section className={styles.panel}>Hi</section>;
}
`,
      "src/global.css": `body { background: #fff; }\n`,
      "src/Panel.module.css": `.panel { color: #123456; }\n`,
    });

    const result = await run(root, "src/Features.tsx");

    expect(result.styles.outcome).toBe("exact");
    expect(result.status).toBe("FULL");
    expect(result.styles.css).toContain("background");
    expect(result.styles.css).toContain("#123456");
    expect(result.styles.css).not.toContain("convat-tw");
  });
});

describe("style-resolver — honesty", () => {
  it("reports a Tailwind v3 stylesheet as approximate, never exact", async () => {
    const root = project({
      "package.json": JSON.stringify({ name: "tailwind-v3-app" }),
      "src/main.tsx": `import "./index.css";\nexport function App() { return null; }\n`,
      "src/index.css": `@tailwind base;\n@tailwind components;\n@tailwind utilities;\n`,
      "src/Features.tsx": `export function Features() {\n  return <h1 className="text-xl font-bold">Hi</h1>;\n}\n`,
    });

    const result = await run(root, "src/Features.tsx");

    // The v4 engine drops `@tailwind` directives, so claiming exact styling
    // would be a false FULL.
    expect(result.styles.outcome).toBe("approximate");
    expect(result.status).toBe("PARTIAL");
    expect(result.styles.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mechanism: "tailwind-v3",
          fidelity: "approximate",
          detail: expect.stringContaining("v3"),
        }),
      ])
    );
  });

  it("marks an uncompiled Sass import approximate and PARTIAL", async () => {
    const root = project({
      "src/Features.tsx": `import "./Panel.module.scss";
export function Features() { return <div className="panel">Hi</div>; }
`,
      "src/Panel.module.scss": `.panel { color: red; }\n`,
    });

    const result = await run(root, "src/Features.tsx");

    expect(result.styles.outcome).toBe("approximate");
    expect(result.status).toBe("PARTIAL");
    expect(result.styles.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mechanism: "scss", fidelity: "approximate" }),
      ])
    );
    expect(result.shell).toContain("project styles approximated");
  });

  it("neutralises remote url() targets instead of fetching them", async () => {
    const root = project({
      "src/Features.tsx": `import "./theme.css";
export function Features() { return <div className="hero">Hi</div>; }
`,
      "src/theme.css": `.hero { background: url("https://example.com/bg.png"); }\n`,
    });

    const result = await run(root, "src/Features.tsx");

    expect(result.styles.outcome).toBe("exact");
    expect(result.styles.blockedRemote.length).toBeGreaterThan(0);
    expect(result.styles.css).not.toContain("example.com");
    expect(result.styles.css).toContain("data:,");
  });
});

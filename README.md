# Convat

**Instant, zero-config component previews — even for code that isn't a project yet.**

Convat previews a single React component in your browser without installing its dependencies,
booting a dev server, or writing Storybook config. Point it at a `.tsx`/`.jsx` file — even one with
no `package.json` around it — and Convat builds the smallest runtime it can, mocks the props, stubs
what it cannot resolve, and tells you exactly how real the preview is.

```bash
convat ./Component.tsx
```

---

## Why Convat

Seeing one component usually means `npm install`, fighting peer dependencies, booting a full app,
and hoping an unrelated broken import in the repo doesn't take the whole preview down.

Convat skips that. It runs locally, serves on `127.0.0.1`, and reports which parts of the preview
are exact and which are approximated.

---

## Install

Requires **Node.js 18 or newer**.

```bash
npm install -g @convat/cli
convat --version
```

Or run it without a global install:

```bash
npm exec --package @convat/cli -- convat ./Component.tsx
```

A normal preview makes **no outbound network requests**. See
[Privacy and network behavior](#privacy-and-network-behavior).

---

## Usage

### Preview a component in a project

```bash
convat src/components/UserProfileCard.tsx --port 3005
```

Imports resolve using the nearest project's `node_modules` and `tsconfig.json` paths.

### Preview a file with no project around it

```bash
convat ./pasted-component.tsx
```

No `package.json`? No `node_modules`? No problem. Convat detects zero-repo mode automatically and
stubs missing dependencies instead of failing.

### Preview code from stdin

```bash
cat Component.tsx | convat -
```

stdin targets never use file watching.

### Useful flags

```bash
convat ./Dashboard.tsx --verbose-status
convat ./Dashboard.tsx --props '{"title":"Hello"}'
convat ./Dashboard.tsx --css ./styles.css --port 0 --no-open
convat ./Dashboard.tsx --no-watch
```

| Flag | Meaning |
|---|---|
| `--port <number>` | Local port. Default `3000`; use `0` for an available port. |
| `--css <path>` | Inline an additional local stylesheet. |
| `--props <json>` | Override or add mocked props at launch. |
| `--no-open` | Do not launch the browser; the URL is still printed. |
| `--watch` / `--no-watch` | Toggle live reload. On for file targets, off for stdin. |
| `--verbose-status` | Print the full status breakdown. |
| `--help` | Show options and the network statement. |
| `--version` | Print the installed version. |

`--diff` and `--share` are planned for later releases. They are rejected today with an explicit
"not available yet" message rather than being silently accepted.

---

## Preview status: FULL, PARTIAL, FAILED

Every preview reports how much of it is real:

- **FULL** — all imports resolved, all props mocked cleanly, no provider or styling approximation.
- **PARTIAL** — the component renders, but something was stubbed, mocked, or needs JSON input.
  This is the normal outcome in zero-repo mode; it is not a process failure.
- **FAILED** — nothing meaningful could be rendered (no component export, or a bundle error).

```text
Preview Status: PARTIAL
Props
✓ 8/8 generated
Dependencies
✓ 5 resolved
⚠ 2 stubbed
Providers
⚠ 1 mocked
Styles
✓ compatibility styles
Preview running at http://localhost:3000
```

Status comes from the same `CapabilityReport` used by the in-browser coverage panel, so the
terminal and browser never disagree. Confidence labels are deliberately phrased as heuristics —
for example `medium confidence — inferred from usage pattern` — never as authoritative
percentages.

### Bundle errors vs. runtime errors

- A **bundle error** means esbuild could not build the file. The server still starts, the browser
  shows an Error Boundary with file/line details, and the process exits `0` so you can fix the file
  and let live reload take over.
- A **runtime error** means the bundle loaded but the component threw during render. The browser
  shows the stack trace and keeps the coverage panel visible, because a stub or mocked provider is
  often the cause. The preview is `PARTIAL` at best.

Both error kinds are mirrored to terminal stderr as well as shown in the browser.

---

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Preview served. Includes `FULL`, `PARTIAL`, and a bundle error that still produced a preview. |
| `1` | Usage error, unreadable target, or a deferred flag such as `--diff` / `--share`. |
| `2` | No React component export was found. |
| `3` | The requested port is already in use. |
| `4` | Reserved for a failed `--share`; not reachable in v1.0. |

---

## What you get

- **Canvas** — the component rendered with a single React runtime.
- **Coverage panel** — status plus every resolved/stubbed dependency, mocked provider, fallback
  prop, and every style mechanism that was applied with its fidelity.
- **Prop controls** — text/number inputs, booleans, enums, JSON editors for arrays and complex
  values, and safe read-only no-ops for functions.
- **Event log** — clicks, double-clicks, submits, changes, and Enter/Escape key presses inside the
  component, with a short toast.
- **Live reload** — saving a file re-runs the pipeline and reloads the page. A failed rebuild keeps
  the last good preview up and reports the error.
- **Local only** — no CDN scripts, telemetry, or remote fetches.

---

## How Convat handles missing dependencies

Convat classifies each unresolved import instead of applying one generic fake:

- UI components render their children.
- Hooks return a safe no-op value.
- Contexts/providers get a generic wrapper.
- Utilities return safe placeholders.
- Assets render a placeholder.
- Ambiguous imports fall back to a generic stub with `low` confidence.

Every stub is listed by name, kind, and confidence in the coverage panel. Nothing is silently
faked, and `FULL` is never reported when an approximation occurred.

---

## Styling

Convat follows the stylesheets your project already uses instead of only applying its own reset, and
reports how faithfully each one was reproduced.

Global stylesheets are found from the project entry (`src/main.tsx`, `src/index.tsx`,
`app/layout.tsx`, `pages/_app.tsx`, or the `source`/`module`/`main`/`style` field in
`package.json`). When no entry imports any CSS, the usual files are picked up instead:
`src/index.css`, `src/globals.css`, `app/globals.css`, `styles/globals.css`, and similar. Styles the
component imports itself are always honoured.

| Mechanism | What Convat does | Fidelity |
|---|---|---|
| Plain CSS (`import "./theme.css"`) | bundled with the component and inlined into the shell | exact |
| CSS Modules (`*.module.css`) | class names scoped by the bundler, as your build does | exact |
| Tailwind v4 (`@import "tailwindcss"`, `@theme`, `@utility`, `@apply`) | compiled in-process by the Tailwind engine shipped with Convat, scanning the component and every module in its graph for class names | exact; `approximate` when `@plugin`/`@config` JavaScript has to be stripped |
| Images, fonts, and media imported from JS or CSS | inlined as data URLs | exact |
| Sass, SCSS, Less, Stylus | detected and reported, but not compiled | `approximate` |
| Tailwind v3 config setups (`@tailwind base` plus `tailwind.config.js`) | detected, but the v4 engine does not expand `@tailwind` directives, so their utilities are missing | `approximate` |
| Nothing found | Convat's own compatibility styles | not needed |

What keeps that report honest:

- `FULL` requires `exact` styling. If styling is `approximate`, `undetected`, or `failed`, the preview
  is `PARTIAL` no matter how clean the dependency analysis was.
- Class names built at runtime — `clsx(...)`, template literals, ternaries — cannot be discovered, so
  utilities used only that way are missing from the compiled CSS.
- Remote `url(...)` and `@import url(...)` targets are rewritten to inert values and never fetched.
- The shell carries a `Content-Security-Policy` that allows no remote origins, so a stylesheet cannot
  phone home even if it tries.
- `--css` is added last and outside Tailwind's layers, so it overrides everything else.
- The browser panel and the terminal's `--verbose-status` report the same thing: each applied
  mechanism with ✓ / ⚠ / ✗, its source file, and the engine version. The single-line status is
  stricter than the panel: it never adds a style caveat unless a mechanism fell short of `exact`.

---

## Known limitations (v1.0)

- **Monorepo/workspace aliases** such as `@myapp/ui` are not resolved yet. They remain a documented
  gap rather than a silent failure.
- **Sass, Less, and Stylus are detected but not compiled.** Their import never breaks the bundle,
  and the preview is marked `PARTIAL` because the stylesheet is not applied.
- **Tailwind v3 config-driven setups are not reproduced.** Tailwind v4 sources (`@import
  "tailwindcss"`, `@theme`, `@utility`) compile; a `tailwind.config.js` pipeline does not.
- **Runtime-built class names are invisible** to the scanner, so `clsx(...)`-only utilities are
  missing from the compiled CSS.
- HMR is a full-page reload, not module hot-swap, so component state resets.
- `--diff` and `--share` are not available yet.
- Windows is the primary tested platform. macOS and Linux are covered by the CI matrix but have not
  had a full browser smoke pass.
- There is no automatic repair of broken syntax or types. Convat stubs around problems; it does not
  fix your code.

---

## Troubleshooting

### `convat` is not recognised

Open a new terminal after a global install, or run it without one:

```bash
npm exec --package @convat/cli -- convat ./src/Component.tsx
```

### The preview is PARTIAL

That is expected when imports are missing, props need JSON, or styling was approximated. The
coverage panel names the exact reason. It is not a process failure.

### Port already in use

Pick another port, or let the OS choose one:

```bash
convat ./src/Component.tsx --port 0
```

### Exit code 2

The file has no detected component export. Add a default or named React component export.

### The panel shows a runtime error

The coverage panel stays visible on purpose. Check the prop JSON editors, especially fallback fields
that start at `null`, and supply valid values.

### Styles look wrong

Read the Styles section of the panel. `⚠ approximate` means the stylesheet was detected but not
compiled (Sass/SCSS/Less/Stylus, or a Tailwind v3 config setup); `⚠ not detected` means a style
import exists but nothing could be applied; `✗ failed` means the Tailwind engine errored. Utilities
inside `clsx(...)` or template literals are never detected.

### HMR does not reload

Use a file target with watch enabled. stdin and `--no-watch` do not open the reload socket.

---

## Privacy and network behavior

**A normal preview requires no network access.** Parsing, mocking, stubbing, bundling, and serving
all happen on your machine. The server binds to `127.0.0.1`, and the generated shell contains no
remote scripts or stylesheets.

The only planned exception is `--share`, which is **not implemented in v1.0**. When it ships it will
be explicit and opt-in, and this is the disclosure it must carry:

- Only the bundled, compiled preview and mock prop values are sent through the tunnel — never your
  original source file or real environment variables.
- Links expire automatically (planned default: 15 minutes) and go dead when the local `convat`
  process stops.
- Links are unauthenticated: anyone with the URL can view the preview while it is live. Do not
  share anything you would not post publicly.

Until `--share` exists, there is no code path that sends preview data anywhere.

---

## Supported files

- `.tsx` / `.jsx` React components — supported now
- `.vue`, `.svelte`, Angular component files — planned, not supported

A component must export a React component, preferably as the default export. Typed props get richer
controls; untyped or complex props fall back to JSON editors. Function props are mocked as safe
no-ops and cannot be edited. Run from the project directory when the component imports local files
or installed packages.

---

## Development

From `convat-cli/`:

```bash
pnpm install
pnpm run typecheck   # tsc across src + tests
pnpm test            # vitest
pnpm run build       # tsc -> dist/
pnpm verify          # typecheck + test + build
pnpm run dev -- ./fixtures/components/01-basic.tsx
```

Package manager is **pnpm**; `pnpm-lock.yaml` is the only lockfile. The CLI entry point is
`dist/cli/index.js` and the public pipeline API is `dist/index.js`.

### Sharing a tarball

For handing a build to someone else without a registry:

```bash
pnpm verify
npm pack
```

Share the generated `convat-cli-1.0.0.tgz`. The recipient only needs Node.js and npm:

```bash
npm install -g ./convat-cli-1.0.0.tgz
convat --version
```

On Windows PowerShell the same install works as `npm install -g .\convat-cli-1.0.0.tgz`.

---

## License

MIT

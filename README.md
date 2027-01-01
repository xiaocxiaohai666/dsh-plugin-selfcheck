# dsh-plugin-selfcheck

Terminal-first self-check for a [DeepSeek Harness](https://github.com/deepseek-ai) install.

At every boot it prints, **in the console window dsh was started from**, every plugin row in the loader tree — mounted, disabled, or **failed with the exception text** — followed by six install-level checks. Then it gets out of the way.

Since 0.2 the loader tree is not the whole picture: a plugin whose `peerDependencies` reject the running host is refused **before mounting**, so it appears in no row at all and a missing plugin looks exactly like a healthy install. The `deps.peer-gate` check closes that gap by re-evaluating the same rule from the manifests.

> The plugin's own version is independent of the host's. `0.2.0` here means "second feature release of this plugin", not "for dsh 0.2".

English | [中文](README.zh.md)

## Changes in 0.2.2

Adds DSH 0.4.0-rc.1 support. Dependency checks use the loader's package resolution so an older profile copy of a bundled plugin no longer causes a false rejection. The source check ignores `_bak-*` backup directories. Tool discovery supports both the current and legacy registries.

## Why this exists

cordis already ships this feature. `Loader.showLog()` prints `apply plugin <name>` on every mount. Two things defeat it:

1. **It is off by default.** It is gated behind `entry.parent.tree.enableLogs`, and `dsh web --help` has no flag for it.
2. **Its output channel is invisible.** It writes through `ctx.root.logger`, which under the dsh CLI reaches neither the console window nor the `dsh-run.log` that window is redirected into.

So enabling the flag only moves the silence. A roster a human can actually see has to be written to `console` from inside the host process — which is all this plugin does.

## What it prints

```
[selfcheck] plugin self-check
[selfcheck]  ok   <plugin-a>                                  include:a
[selfcheck]  skip <plugin-b>                      <hash>      (disabled)
[selfcheck]  ok   <plugin-c>                                  include:c
[selfcheck]  ---- plugins: <N> mounted, <M> disabled, 0 failed
[selfcheck]  ---- install checks:
[selfcheck]  ok   deps.version-drift    all <K> plugins declaring dsh.engines.dsh accept <host-version>
[selfcheck]  ok   deps.peer-gate        no plugin rejects <host-version> (<C> candidate(s) scanned, 0 incompatible)
[selfcheck]  ok   config.files          <profile-dir> (<F> files checked)
[selfcheck]  ok   plugins.source-drift  disabled (no local source root configured)
[selfcheck]  ok   http.port             http://127.0.0.1:<port>/ answered 200 in <ms>ms
[selfcheck]  ok   tools.registered      <T> model-facing tools registered
[selfcheck]  ---- selfcheck OK - <N> mounted, 0 failed, checks 6 ok / 0 warn / 0 fail (<ms>ms)
```

A refused plugin reads like this instead — note it is named even though no roster row mentions it:

```
[selfcheck]  fail deps.peer-gate        1 plugin(s) dsh 0.2.0-rc.2 refuses to mount - they are absent from the roster, not healthy
[selfcheck]                               ! some-plugin@0.1.2-rc.1 (declared bundle) rejects @deepseek-ai/dsh-tools
[selfcheck]                               -> remove them, upgrade them, or grant the exemption per plugin: dsh plugin --profile <profile> allow-version <pkg>@<version> --dsh-version 0.2.0-rc.2 --accept-risk
```

Row states are three, and `skip` is **not** a failure — a row you disabled is working as intended:

| State | Meaning |
| --- | --- |
| `ok` | mounted |
| `skip` | disabled (shown with `(disabled)`) |
| `FAIL` | never mounted — and it goes to stderr |

The row count is much larger than your bundle count because the tree is enumerated recursively: a single bundle package can expand into twenty-odd rows.

### When something breaks

```
[selfcheck]  ---- plugins: <N> mounted, <M> disabled, 1 failed
[selfcheck]  ---- problems:
[selfcheck]  FAIL <failed-plugin>  include:<failed-plugin>
[selfcheck]  ---- error details:
[selfcheck]  ! loader fibers failed
[selfcheck]    failed to apply loader entry include:<failed-plugin> (<failed-plugin>): Cannot find module 'x'
```

Wrapped errors are unwrapped all the way down (`AggregateError` → `cause` chain), so you get the innermost cause rather than a useless top-level message.

## The six install checks

| Check | Question it answers | How |
| --- | --- | --- |
| `deps.version-drift` | Do my plugins still *declare* support for this dsh version? | Reads each row's `package.json` → `dsh.engines.dsh` and evaluates it against the installed `@deepseek-ai/dsh` version. The range evaluator supports `>=`, `>`, `<=`, `<`, `=`, `^`, `~`, `\|\|` and prereleases. A range it cannot parse is reported as **undecidable**, never as a pass. `dsh.engines.dsh` is a **declaration, not a gate** — the host never reads it — so a stale value only **fails** when the host's peer gate would refuse the plugin too; otherwise it is a warning. |
| `deps.peer-gate` | Which plugins will dsh **refuse to mount**? | Re-evaluates the host's own rule from every candidate manifest: only `@deepseek-ai/dsh` and `@deepseek-ai/dsh-*` peers count, `workspace:^`/`~`/`*` mean "the running runtime", and ranges are evaluated with `includePrerelease` so a prerelease host still satisfies an open lower bound. Candidates come from the profile's declared bundles **as well as** the loader rows, because a refused bundle never reaches the tree. Plugins covered by an exact-version exemption in `compatibility.json` are reported separately as **mounted on purpose**. |
| `config.files` | Are my profile config files valid? | Parses `cordis.yml`, `cordis.patch.yml` and `package.json`, and asserts the shapes the loader requires (top-level array, `dsh.profile.bundles` present). Degrades to a structural check when no YAML parser is reachable. |
| `plugins.source-drift` | Do my locally-developed plugins still match their source? | Disabled by default in the public build — no machine-specific source path is hard-coded. When a caller supplies a local source root, checks that each plugin's installed copy is a junction to its source or a byte-identical copy. |
| `http.port` | Is the host actually serving? | Loopback `GET /` against the port `webServer` reports. A bound port that refuses connections is the signature of a stale process still holding the socket. |
| `tools.registered` | Which tools are registered? | Counts names and detects duplicates using `ctx.tools.getAll()`, with `schemas()` for older hosts. |

## Everything is derived at runtime

Nothing is hard-coded to the author's machine:

- plugin rows come from `ctx.loader.entries()`, so it reports **whatever you have installed**;
- the profile directory comes from the loader context's `baseUrl`, not from a guessed `~/.dsh/profiles/<name>`;
- package manifests are found by walking up from the running process entry, so a relocated dsh install still works.

Install a plugin, restart, and it appears in the list. No configuration, no allow-list, no registration step.

## Install

```sh
dsh plugin --profile web add dsh-plugin-selfcheck
```

From a local checkout:

```sh
dsh plugin --profile web add link:/path/to/dsh-plugin-selfcheck
```

> **Cross-drive note.** When the profile lives on `C:` and the source on another drive, pnpm cannot create a symlink and installs an empty directory, after which dsh reports `declares no dsh.bundle — installed as a plain dependency`. Create the junction by hand and reconcile:
>
> ```sh
> node -e "require('fs').symlinkSync('<abs source>','<profile>/node_modules/dsh-plugin-selfcheck','junction')"
> dsh plugin --profile web install
> ```

**Restart dsh afterwards** — bundle rows are loaded at startup.

## Where the output lands

| Where | What |
| --- | --- |
| The console window | live, at boot |
| `$DSH_HOME/dsh-plugin-selfcheck.log` | the same report as text (defaults to `~/.dsh`) |
| `$DSH_HOME/dsh-plugin-selfcheck.json` | the same report as JSON |
| tool `selfcheck_status` | the model can ask for it and explain what is broken |

## The `selfcheck_status` tool

Lets the agent answer "why is my plugin not working?" itself. It builds the registry-ready tool definition directly (the parameters and output schema are plain JSON Schema), so it needs no runtime import of `@deepseek-ai/dsh-tools` and no dynamic module loading. If the host has no `tools` service or refuses the registration, the plugin keeps its primary job.

## Permissions, dependencies, and failure bounds

Declared so a store reviewer (and a cautious user) can check the source against the claim:

| Signal | Present | What the code actually does |
| --- | --- | --- |
| `files` | yes | Reads the profile's `cordis.yml`, `cordis.patch.yml`, `package.json`, `compatibility.json`; installed plugin `package.json` manifests under the profile and host `node_modules`; writes the last report to `$DSH_HOME/dsh-plugin-selfcheck.log` and `.json`. The optional source-drift check stays disabled unless a caller supplies a local source root. |
| `network` | yes | One loopback `GET /` per boot to the host's own reported `webServer` port (3 s timeout, `redirect: 'manual'`). No other host, no DNS, no external service. |
| `commands` | no | Never spawns a child process. |
| `credentials` | no | Reads only `DSH_HOME` (falls back to `~/.dsh`). No token, key, password, environment dump, or config secret is read. |
| dynamic loading | no | No `eval`, no `Function`, no computed `import()`/`require()`. The optional YAML parser is loaded by literal package specifier and the check degrades to a structural check when it is absent. |

- **Runtime dependencies:** none (`dependencies` / `optionalDependencies` are empty). Optional peers: `yaml` / `js-yaml` only if the profile already has one.
- **Lifecycle scripts:** none (no `preinstall`, `install`, `postinstall`, or `prepare`).
- **External services:** none. The only network request is to the local DSH web server.

| Failure | Behavior |
| --- | --- |
| No loader service | Roster reports the reason; checks still run; nothing is written to disk. |
| Profile directory not exposed by `baseUrl` | `config.files` warns; source-drift stays disabled; the rest still runs. |
| No YAML parser available | `config.files` degrades to a structural check and says so. |
| `webServer` missing or port closed | `http.port` warns with the reason; no throw. |
| No `tools` service / registration refused | Report still prints; only `selfcheck_status` is absent. |
| Report path unwritable | Write failure is swallowed; console output is unaffected. |
| Host refuses the plugin at the peer gate | The plugin is not mounted, so it cannot report anything; use another install to inspect that case. |

## Design rules

These are load-bearing, not style preferences.

- **`inject` is empty.** A diagnostic that refuses to mount because a service is missing cannot report that the service is missing.
- **The self-check never throws.** Every probe is individually guarded; a check that fails is reported as a `warn`, never propagated.
- **A failure never aborts the mount.** It is logged loudly and shown in the report; the plugin stays usable.
- **The loader is never `await`ed.** `EntryTree.await()` waits on every entry *including the caller*, which deadlocks from inside a plugin. The tree is instead sampled until its size settles, and the error probe runs afterwards behind a 4 s timeout — so a stall can only cost the error detail, never the report.
- **Console first, logger second.** See "Why this exists".
- **No writes without a real loader.** A bare process (a test run) has no tree, and letting it rewrite the real report would be pollution.

## Tests

```sh
npm test
```

| File | Covers |
| --- | --- |
| `tests/smoke.mjs` | mounting against a service-less and a hostile context; report shape; file persistence and its guard |
| `tests/roster.mjs` | the three row states, group filtering, `AggregateError`/`cause` unwrapping, the timeout guard |
| `tests/checks.mjs` | every semver range form case by case; **a 304-case cross-check against the real `semver` package**; the config check against valid, malformed and bundle-less profiles; the drift check against stale and blocking declarations; the peer gate against clean and refused profiles; tools; the port probe; five checks surviving a throwing context |
| `tests/compat.mjs` | the host compatibility model against a fixed runtime version: the peer-name filter, the `workspace:` spellings, **the `includePrerelease` verdicts measured against the real `semver`**, manifest evaluation, exemption parsing (including corrupt and malformed records), and bundle discovery |
| `tests/host-resolution.mjs` | mounts with a stub `tools` service, runs the tool, and (when an installed dsh is found) compares the parameter/output schemas with the **real** `defineTool` output |

`host-resolution.mjs` skips cleanly when no dsh install is present.

## Relationship to `@linxin666/dsh-doctor`

That plugin already covers plugin health in depth, and this one deliberately does **not** compete with it: no supervisor, no rescue capsule, no rollback, no web console, no client half. Its differentiation is being terminal-first — you see the state of the install **before the browser opens**, in the window you are already looking at, with no service to keep running.

They can be installed side by side.

## License

MIT

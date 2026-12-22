import { join } from "node:path";
import { tmpdir } from "node:os";
import { cp, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { evaluate } from "../../evaluator/index.ts";
import {
  emptyWindowsLock,
  readWindowsLock,
  reconcileInlinePins,
  resolveWindowsLockEntries,
  collectWindowsModules,
  windowsModulePin,
  resolveWindowsModuleLockEntries,
  hasWindowsWslDistros,
  resolveWindowsWslImages,
  resolveWindowsWslRepositories,
  windowsLockChanged,
  writeWindowsLock,
  type WindowsLock,
  type WindowsPackageVersionResolver,
  type WindowsModuleVersionResolver,
} from "../../backends/windows/lockfile.ts";
import { resolvePowerShellModuleVersion } from "../../backends/windows/powershell.ts";
import { resolveNixosWslImage, type WindowsWslImageResolver } from "../../backends/windows/wsl.ts";
import { colorEnabled, painter, plural } from "../style.ts";
import { resolveWslRepository, wslRepositoryKey, type WindowsWslRepositoryResolver } from "../../backends/windows/wsl-setup.ts";
import { isWindowsHost } from "../../backends/windows/index.ts";
import {
  assertWingetResolutionSupported,
  resolveWingetVersion,
} from "../../backends/windows/resolver.ts";
import type { WinPackage, WindowsOptions } from "../../types/index.ts";
import { platformForEvaluatedHost } from "../activation.ts";
import { loadWorkspace } from "../loader.ts";
import { runCommand } from "../run.ts";
import { applyWorkspace } from "./apply.ts";
import { collectFontSources, resolveWindowsFonts, resolveFontSource, type WindowsFontResolver } from "../../backends/windows/fonts.ts";

interface UpdateOptions {
  resolveWindowsFont?: WindowsFontResolver;
  inputs: string[];
  dry: boolean;
  windows?: boolean;
  /** The OS to behave as (tests); defaults to process.platform. */
  platform?: NodeJS.Platform;
  resolveWindowsPackageVersion?: WindowsPackageVersionResolver;
  resolveWindowsModuleVersion?: WindowsModuleVersionResolver;
  resolveWindowsWslImage?: WindowsWslImageResolver;
  resolveWindowsWslRepository?: WindowsWslRepositoryResolver;
}

export async function update(cwd: string, opts: UpdateOptions): Promise<void> {
  if (opts.windows) {
    await updateWindowsLock(cwd, opts);
    return;
  }

  const { workspace, configDir } = await loadWorkspace(cwd);
  const evaluated = evaluate(workspace, { configDir });
  const hasNixHost = evaluated.some((host) => platformForEvaluatedHost(host) !== "windows");

  // Native Windows has no Nix CLI, so the lock it can update is
  // winix-windows.lock: plain `winix update` updates that, like --windows.
  if ((opts.platform ?? process.platform) === "win32" && evaluated.some(isWindowsHost)) {
    await updateWindowsLock(cwd, opts);
    if (hasNixHost) {
      console.log("\nflake.lock (NixOS/nix-darwin hosts) is updated with the Nix CLI: run `winix update` from WSL, Linux or macOS.");
    }
    return;
  }

  if (!opts.dry) {
    assertUpdateSupported(opts.platform);
  }

  // `winix update` resolves the Nix flake lock. A Windows-only workspace has
  // no flake.nix, so there is nothing to update; fail clearly instead of
  // letting `nix flake update` error out generically.
  if (!hasNixHost) {
    throw new Error(
      "`winix update` updates the Nix flake lock, but this workspace has no " +
      "NixOS or nix-darwin hosts. Windows packages and PowerShell modules " +
      "are pinned via `winix-windows.lock`; run `winix update --windows` instead."
    );
  }

  const result = await applyWorkspace(cwd, {
    dry: false,
    diff: false,
    nixOnly: true,
    loaded: { workspace, configDir, hosts: evaluated },
  });

  const updateDir = await mkdtemp(join(tmpdir(), "winix-update-"));
  await cp(result.outDir, updateDir, { recursive: true });

  const args = [
    "--extra-experimental-features",
    "nix-command",
    "--extra-experimental-features",
    "flakes",
    "flake",
    "update",
    ...opts.inputs,
  ];

  try {
    await runCommand("nix", args, { cwd: updateDir, dry: opts.dry });
    if (opts.dry) return;

    const outLock = join(updateDir, "flake.lock");
    const rootLock = join(result.configDir, "flake.lock");
    const tmpLock = join(result.configDir, ".flake.lock.tmp");
    await writeFile(tmpLock, await readFile(outLock));
    await rename(tmpLock, rootLock);
    console.log("✓ Updated flake.lock");
  } finally {
    await rm(updateDir, { recursive: true, force: true });
  }
}

async function updateWindowsLock(cwd: string, opts: UpdateOptions): Promise<void> {
  const { workspace, configDir } = await loadWorkspace(cwd);
  const evaluated = evaluate(workspace, { configDir });
  const windowsHosts = evaluated.filter(isWindowsHost);
  if (windowsHosts.length === 0) {
    throw new Error("`winix update --windows` found no Windows hosts in this workspace.");
  }
  const now = new Date();
  const originalLock = readWindowsLock(configDir) ?? emptyWindowsLock(now);
  const reconciled = reconcileInlinePins(originalLock, windowsHosts, now);
  let lock: WindowsLock = {
    ...reconciled,
    packages: { ...reconciled.packages },
  };
  const pinned = collectInlinePinnedPackages(windowsHosts);
  const floating = collectFloatingPackages(windowsHosts, pinned);
  const modules = collectWindowsModules(windowsHosts);
  const fonts = collectFontSources(windowsHosts);
  const wslImages = hasWindowsWslDistros(windowsHosts);
  const wslSetup = new Set<string>();
  let usesCheckout = false;
  for (const host of windowsHosts) {
    for (const { winix } of (host.windows as WindowsOptions).dsc ?? []) {
      if (winix?.kind !== "wsl-distro" || !winix.distro.setup) continue;
      if (winix.distro.setupCheckoutRevision !== undefined) usesCheckout = true;
      else wslSetup.add(wslRepositoryKey(winix.distro.setup));
    }
  }
  for (const id of opts.inputs) {
    if (!floating.has(id) && !pinned.has(id) &&
        ![...modules.values()].some((module) => module.name.toLowerCase() === id.toLowerCase()) &&
        !(id === "fonts" && fonts.size > 0) &&
        !(id === "nixos-wsl" && wslImages) && !(id === "wsl-setup" && (wslSetup.size || usesCheckout))) {
      throw new Error(`Windows package, PowerShell module, WSL image or setup repository "${id}" is not declared in this workspace.`);
    }
  }
  const selected = selectPackagesForUpdate(floating, pinned, opts.inputs.filter(
    (id) => floating.has(id) || pinned.has(id)
  ), opts.inputs.length === 0);
  const selectedModules = [...modules.values()].filter(
    (module) => opts.inputs.length === 0 || opts.inputs.some((id) => id.toLowerCase() === module.name.toLowerCase())
  );
  if (selected.size > 0 && !opts.resolveWindowsPackageVersion) assertWingetResolutionSupported();
  const resolveVersion = opts.resolveWindowsPackageVersion ?? resolveWingetVersion;
  let changed = windowsLockChanged(originalLock, reconciled);

  console.log(`Updating winix-windows.lock for ${plural(windowsHosts.length, "Windows host")}.`);
  if (usesCheckout && opts.inputs.includes("wsl-setup")) {
    console.log('WSL setup with "self" and no ref uses local HEAD and has no pin to update.');
  }
  const { add, print } = windowsUpdateReport();
  for (const id of pinned.keys()) {
    const previous = originalLock.packages[id];
    const entry = lock.packages[id];
    add(`${id} (inline pin)`, `${entry.source} ${entry.version}`,
      previous && `${previous.source} ${previous.version}`, "inline");
  }

  const resolved = resolveWindowsLockEntries(lock, selected.values(), resolveVersion, now);
  lock = resolved.lock;
  changed = changed || resolved.changed;
  const resolvedModules = await resolveWindowsModuleLockEntries(
    lock, selectedModules, opts.resolveWindowsModuleVersion ?? resolvePowerShellModuleVersion, now
  );
  lock = resolvedModules.lock;
  changed = changed || resolvedModules.changed;
  for (const { id, source, version } of resolved.resolutions) {
    const previous = originalLock.packages[id];
    if (previous && previous.source !== source) {
      add(id, `${source} ${version}`, `${previous.source} ${previous.version}`);
    } else {
      add(`${id} (${source})`, version, previous?.version);
    }
  }
  for (const module of selectedModules) {
    add(`PowerShell module ${module.name} (${module.repository})`,
      windowsModulePin(lock, module)!.version, windowsModulePin(originalLock, module)?.version);
  }
  if (wslImages && (opts.inputs.length === 0 || opts.inputs.includes("nixos-wsl"))) {
    const images = await resolveWindowsWslImages(lock, opts.resolveWindowsWslImage ?? resolveNixosWslImage, now);
    lock = images.lock;
    changed = changed || images.changed;
    for (const [key, image] of Object.entries(lock.wslImages!)) {
      const prior = originalLock.wslImages?.[key];
      const sameVersion = prior?.version === image.version;
      const label = `NixOS-WSL ${image.architecture} (new distros only)`;
      if (sameVersion && prior.sha256 !== image.sha256) {
        add(`${label} ${image.version}`, image.sha256, prior.sha256, "hash");
      } else if (sameVersion && prior.url !== image.url) {
        add(label, `${image.version} (URL changed)`, prior.version);
      } else add(label, image.version, prior?.version);
    }
  }

  if (wslSetup.size && (opts.inputs.length === 0 || opts.inputs.includes("wsl-setup"))) {
    const repositories = resolveWindowsWslRepositories(lock, windowsHosts, opts.resolveWindowsWslRepository ?? resolveWslRepository, now);
    lock = repositories.lock;
    changed = changed || repositories.changed;
    for (const key of wslSetup) {
      const pin = lock.wslRepositories![key];
      const previous = originalLock.wslRepositories?.[key];
      const repo = pin.repository.split("/").pop()!.replace(/\.git$/, "");
      add(`WSL setup ${repo}@${pin.ref} (first-run only)`, pin.revision, previous?.revision, "hash");
    }
  }
  if (fonts.size > 0 && (opts.inputs.length === 0 || opts.inputs.includes("fonts"))) {
    const result = await resolveWindowsFonts(lock, fonts.values(), opts.resolveWindowsFont ?? resolveFontSource, now);
    lock = result.lock;
    changed = changed || result.changed;
    for (const [key, source] of fonts) {
      const label = "provider" in source ? source.family : new URL(source.url).pathname.split("/").pop();
      const pin = lock.fonts![key];
      const previous = originalLock.fonts?.[key];
      if (pin.version && (pin.version !== previous?.version || pin.sha256 === previous.sha256)) {
        add(`Font ${label}`, pin.version, previous?.version);
      } else add(`Font ${label}`, pin.sha256, previous?.sha256, "hash");
    }
  }

  print();
  if (!changed) {
    console.log("winix-windows.lock is already up to date.");
    return;
  }

  if (opts.dry) {
    console.log("Dry run: winix-windows.lock would be updated.");
    return;
  }

  writeWindowsLock(configDir, lock);
  console.log("✓ Updated winix-windows.lock");
}

/** One row per lock entry, in declaration order within each status. */
function windowsUpdateReport() {
  const groups: Record<"Updated" | "New" | "Pinned" | "Up to date", string[]> =
    { Updated: [], New: [], Pinned: [], "Up to date": [] };

  function add(label: string, value: string, previous?: string, kind?: "inline" | "hash") {
    // Abbreviate only for display and only if the two revisions remain distinct.
    const short = kind === "hash" && (previous === value || previous?.slice(0, 12) !== value.slice(0, 12));
    const show = (text: string) => short ? text.slice(0, 12) : text;
    if (previous === undefined) groups.New.push(`${label}  ${show(value)}`);
    else if (previous !== value) groups.Updated.push(`${label}  ${show(previous)} → ${show(value)}`);
    else groups[kind === "inline" ? "Pinned" : "Up to date"].push(`${label}  ${show(value)}`);
  }

  function print() {
    const paint = painter(colorEnabled());
    const summary: string[] = [];
    for (const [heading, rows] of Object.entries(groups)) {
      if (!rows.length) continue;
      console.log("\n" + paint("bold", `${heading} (${rows.length})`));
      for (const row of rows) console.log(`  ${row}`);
      summary.push(`${rows.length} ${heading.toLowerCase()}`);
    }
    if (summary.length) console.log(`\n${summary.join(", ")}.`);
  }
  return { add, print };
}

function collectInlinePinnedPackages(
  windowsHosts: ReturnType<typeof evaluate>
): Map<string, WinPackage> {
  const pinned = new Map<string, WinPackage>();
  for (const host of windowsHosts) {
    const win = host.windows as WindowsOptions;
    for (const pkg of Object.values(win.packages ?? {})) {
      if (pkg.version !== undefined) {
        pinned.set(pkg.id, pkg);
      }
    }
  }
  return pinned;
}

function collectFloatingPackages(
  windowsHosts: ReturnType<typeof evaluate>,
  pinned: Map<string, WinPackage>
): Map<string, WinPackage> {
  const floating = new Map<string, WinPackage>();

  for (const host of windowsHosts) {
    const win = host.windows as WindowsOptions;
    for (const pkg of Object.values(win.packages ?? {})) {
      if (pkg.version !== undefined || pkg.anyVersion) continue;

      const pinnedPkg = pinned.get(pkg.id);
      if (pinnedPkg) {
        if (pinnedPkg.source !== pkg.source) {
          throw new Error(
            `Windows package "${pkg.id}" is pinned with source "${pinnedPkg.source}" ` +
            `but also declared floating with source "${pkg.source}". Use one source per package id.`
          );
        }
        continue;
      }

      const existing = floating.get(pkg.id);
      if (existing && existing.source !== pkg.source) {
        throw new Error(
          `Windows package "${pkg.id}" is declared with multiple sources. ` +
          `Use one source per package id.`
        );
      }
      floating.set(pkg.id, pkg);
    }
  }

  return floating;
}

function selectPackagesForUpdate(
  floating: Map<string, WinPackage>,
  pinned: Map<string, WinPackage>,
  inputs: string[],
  all = inputs.length === 0
): Map<string, WinPackage> {
  if (all) return floating;

  const selected = new Map<string, WinPackage>();
  for (const id of inputs) {
    const pkg = floating.get(id);
    if (pkg) {
      selected.set(id, pkg);
      continue;
    }
    if (!pinned.has(id)) {
      throw new Error(`Windows package "${id}" is not declared in this workspace.`);
    }
  }
  return selected;
}

export function assertUpdateSupported(
  osPlatform: NodeJS.Platform = process.platform
): void {
  if (osPlatform !== "win32") return;

  throw new Error(
    "`winix update` updates this workspace's Nix flake lock, which needs the Nix CLI: " +
    "run it from WSL, Linux, or macOS."
  );
}

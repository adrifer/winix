import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join, posix } from "node:path";
import type { WorkspaceDef } from "../../core/types.ts";
import type { EvaluatedHost } from "../../evaluator/index.ts";
import { windowsWslSetupTargets } from "../../backends/windows/wsl-setup-runtime.ts";
import { standaloneRuntime } from "../../runtime.ts";
import { createHash } from "node:crypto";
import type { WindowsOptions } from "../../types/index.ts";
import {
  inspectResources, managedResourceLabel, managedWindowsFiles, managedWindowsResources, nativeWindowsStateAdapter, reconcileWindows,
  type ManagedResource, type PlannedRemoval,
  resourceKey, windowsStatePath, windowsStateOwner,
  withWindowsStateLock,
  type ResourceSnapshot,
  type WindowsStateAdapter,
} from "../windows-state.ts";
import {
  formatWindowsPlan, nativeWindowsPlanChecker, planWindowsResources,
  runningPackagesError, type PlannedResource, type RunningProcess, type WindowsPlanChecker,
} from "../windows-plan.ts";
import {
  applyWindowsBatches, formatApplySummary, nativeWindowsBatchRunner, planApplyBatches, type StepResult, type WindowsBatchRunner,
} from "../windows-apply.ts";
import {
  buildSystem, compareNixosSystems, describeBuild, dryRunBuild, formatNixPlan, nativeNixPlanRunner, nixInstalled, nixosToplevel,
  nixPlanSummary, type NixPlan, type NixPlanPaths, type NixPlanRunner,
} from "../nix-plan.ts";
import * as progress from "../progress.ts";
import { colorEnabled, plural } from "../style.ts";
import { evaluate } from "../../evaluator/index.ts";
import { loadWorkspace } from "../loader.ts";
import { runCommand } from "../run.ts";
import {
  activationCommand,
  assertActivationSupported,
  platformForEvaluatedHost,
} from "../activation.ts";
import { applyWorkspace } from "./apply.ts";
import { readRememberedHost } from "../host-memory.ts";
import { readWindowsLock, serializeWindowsLock, writeWindowsLock } from "../../backends/windows/lockfile.ts";
import {
  compareWindowsPackageVersions, confirmWindowsPackageLockUpdate, effectiveWindowsPackageVersion,
  isComparableWindowsPackageVersion,
  type WindowsPackageRequirement,
} from "../windows-package-versions.ts";

interface SwitchOptions {
  host?: string;
  dry: boolean;
  yes?: boolean;
  offline?: boolean;
  locked?: boolean;
  /** Raise the lock to every installed version newer than it, without asking. */
  updateVersions?: boolean;
  windowsState?: { path: string; adapter: WindowsStateAdapter };
  /** Live checks for the plan; defaults to native checks unless the state adapter is replaced. */
  planChecker?: WindowsPlanChecker;
  /** Applies Windows changes; defaults to the native PowerShell runner. */
  windowsRunner?: WindowsBatchRunner;
  /** `winix plan --no-build`: for NixOS hosts, show the command without building. */
  noBuild?: boolean;
  /** Runs nix, nix-store, sudo and systemctl for the NixOS plan; replaced in tests. */
  nixRunner?: NixPlanRunner;
  /** The running system and the profiles directory; replaced in tests. */
  nixPaths?: NixPlanPaths;
}

/**
 * Build a NixOS host without activating it and compare it with the running
 * system. The build stays referenced from .winix/result-<host> (outside the
 * flake directory, whose contents Nix hashes) until the next one, so a switch
 * right after reuses it.
 */
async function planNixosHost(
  configDir: string, outDir: string, host: string, runner: NixPlanRunner, paths?: NixPlanPaths,
): Promise<NixPlan> {
  const installable = nixosToplevel(outDir, host);
  const summary = await progress.step(`Evaluating ${host}`, () => dryRunBuild(installable, runner),
    (result) => `Evaluated ${host}: ${describeBuild(result)}`);
  const outLink = join(configDir, ".winix", `result-${host}`);
  const started = Date.now();
  let built: string;
  if (summary && summary.build === 0 && summary.fetch === 0) {
    built = await progress.step(`Building ${host}`, async () => {
      const result = await runner.capture("nix", ["--extra-experimental-features", "nix-command flakes", "build", "--out-link", outLink, installable]);
      if (result.code !== 0) throw new Error(`Building ${host} failed:\n${result.stderr.trim()}`);
      return realpathSync(outLink);
    }, `Built ${host}`);
  } else {
    // The build's own progress output, uninterrupted.
    progress.stop();
    console.log(`Building ${host} (${describeBuild(summary)})`);
    built = await buildSystem(installable, outLink, runner);
    console.log(`✓ Built ${host} (${progress.formatDuration(Date.now() - started)})`);
  }
  return progress.step("Comparing with the running system",
    () => compareNixosSystems({ host, built, runner, paths }), "Compared with the running system");
}

export async function switchCommand(cwd: string, opts: SwitchOptions): Promise<void> {
  // Feedback from the first moment; each phase replaces the spinner text.
  progress.spin("Loading configuration");
  try {
    await runSwitch(cwd, opts);
  } finally {
    progress.stop();
  }
}

async function runSwitch(cwd: string, opts: SwitchOptions): Promise<void> {
  const started = Date.now();
  const { workspace, configDir } = await loadWorkspace(cwd);
  const evaluated = evaluate(workspace, { configDir });
  const hostName = selectHost(evaluated.map((host) => host.name), opts.host, hostname(), readRememberedHost(configDir));
  const selected = evaluated.find((host) => host.name === hostName);
  if (!selected) throw new Error(`Host "${hostName}" not found`);

  const platform = platformForEvaluatedHost(selected);
  if (!opts.dry) {
    assertActivationSupported(platform);
  }

  const statePath = platform === "windows" && process.platform === "win32"
    ? opts.windowsState?.path ?? windowsStatePath() : undefined;
  const performSwitch = async () => {
    const adapter = opts.windowsState?.adapter ?? nativeWindowsStateAdapter;
    const requirements: Record<string, WindowsPackageRequirement> = {};
    const activationVersions: Record<string, string> = {};
    const unknownVersions = new Set<string>();
    const anyVersionPackages = new Set<string>();
    const newer: { id: string; installed: string; locked: string }[] = [];
    /** Installed package snapshots by id, for the dry-run plan. */
    const packageInventory = new Map<string, ResourceSnapshot>();
    /** The same snapshots by resourceKey, so reconciliation does not inventory every package again. */
    const knownSnapshots = new Map<string, ResourceSnapshot>();
    const windowsDry = opts.dry && platform === "windows";
    const result = await applyWorkspace(cwd, {
      host: hostName,
      // Evaluated once, above; generation reuses it.
      loaded: { workspace, configDir, hosts: evaluated },
      dry: windowsDry,
      print: !windowsDry,
      compact: true,
      diff: false,
      offline: opts.offline,
      locked: opts.locked,
      windowsLockDry: opts.dry,
      windowsPackageVersions: statePath ? async (hosts, lock) => {
        const versions: Record<string, string | null> = {};
        for (const host of hosts) {
          const tracked = managedWindowsResources(host).filter((resource) => resource.kind === "package");
          // One inventory for every package, reused by the plan, activation and reconciliation.
          const inventory = await progress.step("Reading installed packages",
            () => inspectResources(adapter, tracked), `Read ${plural(tracked.length, "installed package")}`);
          for (const resource of tracked) {
            const snapshot = inventory.get(resourceKey(resource)) ?? null;
            knownSnapshots.set(resourceKey(resource), snapshot);
            if (resource.kind === "package") packageInventory.set(resource.id, snapshot);
          }
          for (const resource of managedWindowsResources(host)) {
            if (resource.kind !== "package") continue;
            const pkg = (host.windows as WindowsOptions).packages?.[resource.id];
            if (pkg?.anyVersion) {
              // version: "any": presence only, no version requirement or lock prompt.
              anyVersionPackages.add(resourceKey(resource));
              continue;
            }
            const version = pkg?.version ?? lock.packages[resource.id]?.version;
            if (!version) throw new Error(`Missing package version: ${resource.id}`);
            const requirement = { version, exact: pkg?.version !== undefined };
            const key = resourceKey(resource);
            requirements[key] = requirement;
            const snapshot = inventory.get(key) ?? null;
            if (snapshot !== null && !("version" in snapshot)) throw new Error(`Invalid package snapshot: ${resource.id}`);
            const installed = snapshot?.version;
            const effective = effectiveWindowsPackageVersion(resource.id, requirement, installed);
            versions[resource.id] = effective;
            activationVersions[key] = effective;
            if (!requirement.exact && installed !== undefined) {
              if (!isComparableWindowsPackageVersion(installed)) {
                unknownVersions.add(key);
                // Emitting the locked version would make DSC report drift on every
                // run and reinstall it; ensure presence only instead.
                versions[resource.id] = null;
                console.warn(`Warning: ${resource.id} reported a non-comparable installed version (${JSON.stringify(installed)}); ensuring it is installed without enforcing locked version ${version}.`);
              } else if (compareWindowsPackageVersions(resource.id, installed, version) > 0) {
                // The plan reports these ("newer than locked").
                newer.push({ id: resource.id, installed, locked: version });
              }
            }
          }
        }
        return versions;
      } : undefined,
    });

    // Nothing may draw over activation output (nixos-rebuild inherits the terminal).
    progress.stop();
    const command = platform === "windows" ? undefined : activationCommand(platform, flakeRefForHost(result.outDir, hostName));
    const summaries = result.windowsOutput?.resources[hostName] ?? [];
    const checker = opts.planChecker ?? (opts.windowsState ? undefined : nativeWindowsPlanChecker);
    const live = statePath !== undefined;
    let planned: PlannedResource[] = [];
    if (platform === "windows") {
      // One plan, checked against the machine, for the preview and for activation.
      const checked = summaries.filter((resource) => !resource.package && resource.category !== "command").length;
      planned = live
        ? await progress.step(`Checking ${plural(checked, "resource")} on this machine`,
          () => planWindowsResources(summaries, packageInventory, checker), `Checked ${plural(checked, "resource")} on this machine`)
        : await planWindowsResources(summaries, undefined, undefined);
      // Packages newer than locked are kept; show the lock beside the installed version.
      for (const entry of planned) {
        const kept = newer.find((candidate) => candidate.id === entry.resource.package?.id);
        if (kept && entry.state === "ok") {
          entry.detail = `${kept.installed} (locked ${kept.locked}; switch offers to update the lock)`;
        }
        // Kept because winget cannot upgrade it: presence is all this switch can ensure.
        if (entry.notUpgradable && entry.resource.package) {
          delete requirements[resourceKey({ kind: "package", id: entry.resource.package.id, source: entry.resource.package.source })];
        }
      }
    }
    // NixOS: build, then show what activating it would change (also before a real switch).
    let nixPlan: NixPlan | undefined;
    const nixRunner = opts.nixRunner ?? nativeNixPlanRunner;
    let buildable = platform === "nixos" && command !== undefined && process.platform !== "win32" && !opts.noBuild;
    let nixMissing = false;
    if (buildable && !(await nixInstalled(nixRunner))) {
      // Planning on a machine without Nix: show the command, as --no-build does.
      buildable = false;
      nixMissing = true;
    }
    if (buildable) {
      nixPlan = await planNixosHost(configDir, result.outDir, hostName, nixRunner, opts.nixPaths);
      console.log("");
      for (const line of formatNixPlan(nixPlan, { color: colorEnabled() })) console.log(line);
    }
    let removalCount = 0;
    /** The plan, with what reconciliation would remove (known only on native Windows). */
    const printPlan = (removals: PlannedRemoval[] = [], untouched: ManagedResource[] = []) => {
      const present = removals.filter((removal) => removal.present);
      removalCount = present.length;
      console.log("");
      for (const line of formatWindowsPlan(hostName, planned, {
        live, reason: live ? undefined : "machine checks need native Windows", color: colorEnabled(),
        removals: present.map((removal) => ({
          label: managedResourceLabel(removal.resource), package: removal.resource.kind === "package",
        })),
        untouched: untouched.map(managedResourceLabel),
      })) console.log(line);
    };
    if (platform === "windows" && !statePath) printPlan();
    const pending = new Set<string>();
    let finishSummary: (() => void) | undefined;
    const activate = async (): Promise<void | { changed: boolean; deferred?: Set<string> }> => {
      if (statePath && !opts.dry) {
        const running = new Map<string, RunningProcess[]>(planned.flatMap((entry) =>
          entry.running?.length ? [[entry.resource.package!.id, entry.running] as [string, RunningProcess[]]] : []));
        if (running.size > 0) throw new Error(runningPackagesError(running));
        const prompts = new Map(planned.flatMap((entry) =>
          entry.elevation ? [[entry.resource.package!.id, entry.elevation] as [string, string]] : []));
        const batches = planApplyBatches(planned, prompts);
        if (batches.length === 0) {
          console.log("\nNothing to change.");
          return { changed: false };
        }
        const total = batches.reduce((count, batch) => count + batch.steps.length, 0);
        console.log(`\nApplying ${plural(total, "change")}:`);
        const outcome = await applyWindowsBatches(batches, opts.windowsRunner ?? nativeWindowsBatchRunner, applyProgress());
        progress.stop();
        const labels = new Map(summaries.map((resource) => [resource.name, resource.package?.id ?? resource.label]));
        const deferred = new Map<string, StepResult>();
        for (const step of outcome.results) {
          if (step.status !== "pending") continue;
          const entry = planned.find(({ resource }) => resource.name === step.name);
          const pkg = entry?.resource.package;
          if (!pkg || entry?.action !== "upgrade") throw new Error(`Unexpected pending result for ${step.name}`);
          deferred.set(resourceKey({ kind: "package", id: pkg.id, source: pkg.source }), step);
        }
        const summary = () => {
          for (const line of formatApplySummary(outcome, labels)) console.log(line);
        };
        if (!deferred.size || outcome.failed.length) summary();
        else finishSummary = () => {
          // Registration may have completed between winget exiting and verification.
          for (const [key, step] of deferred) {
            if (!pending.has(key)) step.status = "applied";
          }
          summary();
        };
        if (outcome.failed.length > 0) {
          throw new Error(`${plural(outcome.failed.length, "Windows change")} did not apply; fix the errors above and rerun winix switch.`);
        }
        return { changed: deferred.size > 0 || outcome.results.some((entry) => entry.status === "applied"), deferred: new Set(deferred.keys()) };
      }
      if (opts.dry || !command) return;
      if (nixPlan?.same) {
        console.log("\nNothing to change.");
        return;
      }
      // nixos-rebuild evaluates again (cached) and activates the system just built.
      console.log(`\nRunning: ${command.join(" ")}`);
      await runCommand(command[0], command.slice(1), { dry: opts.dry });
    };
    if (statePath) {
      // Files and links are tracked by their path on this machine, so it expands them first.
      const { files, retained } = adapter.resolveFiles
        ? await managedWindowsFiles(selected, configDir, (queries) => adapter.resolveFiles!(queries))
        : { files: [], retained: new Set<string>() };
      const desired = [...managedWindowsResources(selected), ...files.map((file) => file.resource)];
      const windows = selected.windows as WindowsOptions;
      const definitions: Record<string, string> = {};
      const takeover = new Map<string, string>();
      for (const file of files) {
        const key = resourceKey(file.resource);
        definitions[key] = createHash("sha256").update(file.definition).digest("hex");
        if (file.takeover) takeover.set(key, file.takeover);
      }
      const lock = result.windowsLock;
      for (const resource of desired) {
        if (resource.kind === "file") continue;
        const definition = resource.kind === "package"
          ? (windows.packages?.[resource.id].anyVersion ? "version:any" : undefined) ??
            windows.packages?.[resource.id].version ?? lock?.packages[resource.id]?.version
          : JSON.stringify(windows.dsc?.find(
            (entry) => entry.winix?.kind === resource.kind && entry.winix.name === resource.name
          )?.properties);
        if (!definition) throw new Error(`Missing activation definition: ${resourceKey(resource)}`);
        definitions[resourceKey(resource)] = createHash("sha256").update(definition).digest("hex");
      }
      const after = await reconcileWindows({
        statePath,
        owner: await windowsStateOwner(configDir, hostName),
        desired, definitions, retained,
        takeover: (resource, snapshot) => "fingerprint" in snapshot && takeover.get(resourceKey(resource)) === snapshot.fingerprint,
        packageRequirements: requirements,
        anyVersionPackages,
        dry: opts.dry,
        yes: opts.yes,
        adapter,
        lockHeld: true,
        knownSnapshots,
        activate,
        onPending: (key) => pending.add(key),
        verify: (work) => progress.step("Verifying the result", work, () =>
          `Verified ${plural(desired.length - pending.size, "managed resource")}` +
          (pending.size ? `, ${pending.size} pending application restart` : "")),
        preview: ({ removals, untouched }) => printPlan(removals, untouched),
      });
      finishSummary?.();
      if (!opts.dry && lock && after) {
        let expected = serializeWindowsLock(lock);
        // Only packages still at the version the plan saw can have their lock raised.
        const candidates = newer.filter((candidate) => {
          const current = after.get(resourceKey({ kind: "package", id: candidate.id, source: lock.packages[candidate.id].source }));
          if (current && "version" in current && current.version === candidate.installed) return true;
          console.log(`Not updating lock for ${candidate.id}: installed version changed during activation.`);
          return false;
        });
        let acceptAll = opts.updateVersions === true;
        for (const [index, candidate] of candidates.entries()) {
          if (!acceptAll) {
            const answer = await confirmWindowsPackageLockUpdate(
              candidate.id, candidate.installed, candidate.locked, candidates.length - index - 1,
            );
            if (answer === "all") acceptAll = true;
            else if (!answer) continue;
          }
          const saved = readWindowsLock(configDir);
          if (!saved || serializeWindowsLock(saved) !== expected) {
            throw new Error("winix-windows.lock changed during switch; refusing to overwrite concurrent changes.");
          }
          const now = new Date().toISOString();
          const updated = {
            ...saved, packages: {
              ...saved.packages, [candidate.id]: { ...saved.packages[candidate.id], version: candidate.installed, resolvedAt: now },
            },
          };
          writeWindowsLock(configDir, updated);
          expected = serializeWindowsLock(updated);
          console.log(`Updated winix-windows.lock: ${candidate.id} ${candidate.locked} -> ${candidate.installed}.`);
        }
      }
    } else {
      if (platform === "windows") console.log("Windows removal inventory can only be inspected on native Windows.");
      await activate();
    }
    if (windowsDry) {
      console.log(`\n${dryRunSummary(planned, live, removalCount)}`);
    } else if (opts.dry && nixPlan) {
      console.log(`\n${nixPlanSummary(nixPlan)}`);
    } else if (opts.dry && command) {
      console.log(`\nWould run: ${command.join(" ")}`);
      if (opts.noBuild && platform === "nixos") console.log("Not built (--no-build): winix plan without it shows what would change.");
      if (nixMissing) console.log("Not built: Nix isn't installed here. winix plan on the NixOS machine shows what would change.");
    }
  };
  if (statePath) await withWindowsStateLock(statePath, opts.dry, performSwitch);
  else await performSwitch();
  if (platform === "windows") {
    for (const line of wslNextSteps(workspace, evaluated, selected)) console.log(line);
    // Time spent answering prompts is not switch's.
    if (!opts.dry && statePath) console.log(`\nDone in ${progress.formatDuration(Date.now() - started - progress.promptTime.waited)}.`);
  }
}

/** The last line of a Windows dry run, consistent with the plan header's counts. */
export function dryRunSummary(planned: PlannedResource[], live = true, removals = 0): string {
  if (!live) {
    return `winix switch on that Windows machine would check ${planned.length === 1 ? "this resource" : `these ${planned.length} resources`} and apply only what is out of date.`;
  }
  const changes = planned.filter((entry) => entry.state === "change").length;
  const unchecked = planned.filter((entry) => entry.state === "unknown").length;
  const conflicts = planned.filter((entry) => entry.state === "conflict").length;
  if (conflicts > 0) return `winix switch would stop before changing anything: resolve the ${plural(conflicts, "conflict")} first.`;
  if (changes === 0 && unchecked === 0 && removals === 0) return "winix switch would change nothing.";
  const parts: string[] = [];
  if (changes > 0) parts.push(`apply only ${changes === 1 ? "this change" : `these ${changes} changes`}`);
  if (removals > 0) parts.push(`remove ${removals === 1 ? "the item" : `the ${removals} items`} marked "- remove" (after asking)`);
  if (unchecked > 0) {
    parts.push(`check ${unchecked === 1 ? "the unchecked one" : `the ${unchecked} unchecked ones`} as it applies (applying ${unchecked === 1 ? "it" : "them"} if needed)`);
  }
  if (changes === 0 && removals === 0) parts.unshift("apply nothing");
  return `winix switch would ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}` : parts[0]}.`;
}

/**
 * Show the apply runner's progress: a spinner with the step in progress (and
 * while waiting for the UAC prompt), then one line per finished step. Without
 * an interactive terminal, start and finish lines are printed as they come.
 */
export function applyProgress(
  // Look console.log up per line: the spinner wraps it to clear itself first.
  print: (line: string) => void = (line) => console.log(line),
): (line: string) => void {
  let current: string | undefined;
  let started = Date.now();
  progress.spin("Applying");
  return (line) => {
    const start = /^ {2}~ (\S+)\s+(.+)$/.exec(line);
    if (start) {
      current = `${start[1]} ${start[2]}`;
      started = Date.now();
      if (!progress.isInteractive()) print(`  ~ ${current}`);
      progress.spin(current);
      return;
    }
    const done = /^ {4}✓ /.test(line);
    const failed = /^ {4}✗ /.test(line);
    const deferred = /^ {4}! /.test(line);
    if ((done || failed || deferred) && current) {
      progress.stop();
      const elapsed = progress.formatDuration(Date.now() - started);
      if (deferred) print(`  ! ${current} (${elapsed}) — registration deferred`);
      else print(done ? `  ✓ ${current} (${elapsed})` : `  ✗ ${current} (${elapsed}): ${line.slice(line.indexOf(": ") + 2)}`);
      current = undefined;
      progress.spin("Applying");
      return;
    }
    print(line);
    if (/Approve the UAC prompt/.test(line)) progress.spin("Waiting for administrator approval (UAC)");
  };
}

/**
 * The Linux side of a Windows host's WSL distros is activated separately.
 * Tell the user exactly how, using the setup plan when there is one.
 */
export function wslNextSteps(
  workspace: WorkspaceDef, evaluated: EvaluatedHost[], windowsHost: EvaluatedHost,
): string[] {
  const distros = ((windowsHost.windows as WindowsOptions).dsc ?? [])
    .flatMap((resource) => resource.winix?.kind === "wsl-distro" ? [resource.winix.distro] : []);
  if (distros.length === 0) return [];
  const planned = new Map(windowsWslSetupTargets(workspace, evaluated, [windowsHost]).map((target) => [target.distro, target]));
  const standalone = standaloneRuntime();
  const winix = standalone ? `/var/lib/winix/runtime/${standalone.version}/winix` : "npm exec -- winix";
  const lines = ["", "WSL: Linux hosts are activated separately from Windows."];
  for (const distro of distros) {
    const target = planned.get(distro.name);
    if (target) {
      const directory = posix.join(target.plan.checkout, target.setup.configDirectory);
      lines.push(
        `  ${distro.name} → ${target.plan.host}: apply Linux changes inside the distro with`,
        `    wsl.exe -d ${distro.name} --cd ${directory} -- ${winix} switch --host ${target.plan.host}`,
      );
    } else if (distro.host) {
      lines.push(`  ${distro.name} → ${distro.host}: from the distro's checkout, run ${winix} switch --host ${distro.host}`);
    } else {
      lines.push(`  ${distro.name}: Linux activation is manual (no setup declared)`);
    }
  }
  return lines;
}

export function selectHost(
  hosts: string[],
  requested?: string,
  currentHostname = hostname(),
  /** The host `winix bootstrap` set up on this machine (.winix/host). */
  remembered?: string,
): string {
  if (requested) {
    if (!hosts.includes(requested)) {
      throw new Error(
        `Host "${requested}" not found. Available hosts:\n` +
        hosts.map((host) => `  - ${host}`).join("\n")
      );
    }

    return requested;
  }

  if (remembered && hosts.includes(remembered)) return remembered;
  if (hosts.length === 1) return hosts[0];
  if (hosts.includes(currentHostname)) return currentHostname;

  throw new Error(
    `Current hostname "${currentHostname}" does not match a configured host. ` +
    "`winix switch` needs --host (winix bootstrap remembers it for this machine). Available hosts:\n" +
    hosts.map((host) => `  - ${host}`).join("\n")
  );
}

export function flakeRefForHost(outDir: string, hostName: string): string {
  return `path:${outDir.replace(/\\/g, "/")}#${hostName}`;
}

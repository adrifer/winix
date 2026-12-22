import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline/promises";
import { describe, expect, it, vi } from "vitest";
import {
  parseAppliedState, reconcileWindows, resourceKey, forgetWindowsResource, confirmWindowsRemovals, nativeWindowsStateAdapter,
  listWindowsOwners, migrateWindowsOwner, windowsOwnerId, withWindowsStateLock, processAlive,
  findMovedWindowsOwner, parseWindowsOwner, confirmOwnerTakeover,
  fileFingerprint, managedWindowsFiles, windowsFilePath, managedResourceLabel, textBytes,
  type ManagedResource, type ResourceSnapshot, type ReconcileOptions, type WindowsFileQuery,
} from "../src/cli/windows-state.ts";
import type { WindowsPackageRequirement } from "../src/cli/windows-package-versions.ts";
import type { EvaluatedHost } from "../src/evaluator/index.ts";
import type { WinDscResource } from "../src/types/windows.ts";

vi.mock("node:readline/promises", () => ({ createInterface: vi.fn() }));

async function withConfirmation(answer: string, run: () => Promise<void>) {
  const readline = await vi.importActual<typeof import("node:readline/promises")>("node:readline/promises");
  const prompt = readline.createInterface({ input: new PassThrough(), output: new PassThrough() });
  vi.mocked(createInterface).mockReturnValue(prompt);
  const question = vi.spyOn(prompt, "question").mockResolvedValue(answer);
  vi.stubGlobal("process", { ...process, stdin: { isTTY: true }, stdout: { isTTY: true } });
  try {
    await run();
    expect(question).toHaveBeenCalledWith(expect.stringMatching(/^Remove the (item|\d+ items) marked "- remove" and continue\? \[y\/N\] $/), expect.objectContaining({ signal: expect.any(AbortSignal) }));
  } finally {
    prompt.close();
    question.mockRestore();
    vi.mocked(createInterface).mockReset();
    vi.unstubAllGlobals();
  }
}

const startup: ManagedResource = { kind: "startup", name: "example" };
const pkg: ManagedResource = { kind: "package", source: "winget", id: "Example.App" };
const shortcut = { fingerprint: "a".repeat(64) };
const changed = { fingerprint: "b".repeat(64) };
const installed = { version: "1.0" };

async function fixture(run: (fixture: {
  statePath: string;
  actual: Map<string, ResourceSnapshot>;
  apply(desired: ManagedResource[], options?: {
    owner?: string; dry?: boolean; yes?: boolean; activate?: ReconcileOptions["activate"]; definition?: string;
    requirement?: WindowsPackageRequirement;
  }): Promise<void>;
  remove: ReturnType<typeof vi.fn>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "winix-state-"));
  const actual = new Map<string, ResourceSnapshot>();
  const statePath = join(dir, "applied.json");
  const remove = vi.fn(async (resource: ManagedResource) => { actual.delete(resourceKey(resource)); });
  try {
    await run({
      statePath, actual, remove,
      apply: (desired, options = {}) => reconcileWindows({
        statePath, owner: options.owner ?? "workspace-A/desktop", desired,
        definitions: Object.fromEntries(desired.map((resource) => [resourceKey(resource), options.definition ?? "same"])),
        packageRequirements: options.requirement ? { [resourceKey(pkg)]: options.requirement } : undefined,
        dry: options.dry ?? false,
        yes: options.yes ?? true,
        adapter: { inspect: async (resource) => actual.get(resourceKey(resource)) ?? null, remove },
        report: () => {},
        activate: options.activate ?? (async () => {
          for (const resource of desired) actual.set(resourceKey(resource), resource.kind === "startup" ? shortcut : installed);
        }),
      }),
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("Windows applied-state reconciliation", () => {
  it("keeps ownership of a pending upgrade while recording other successful changes", async () => fixture(async (f) => {
    const key = resourceKey(pkg);
    await f.apply([pkg], { requirement: { version: "1.0", exact: false } });
    await f.apply([pkg, startup], {
      requirement: { version: "2.0", exact: false },
      activate: async () => {
        f.actual.set(resourceKey(startup), shortcut);
        return { changed: true, deferred: new Set([key]) };
      },
    });
    const { entries } = parseAppliedState(await readFile(f.statePath, "utf8"));
    expect(entries[key]).toMatchObject({ owned: true, snapshot: installed });
    expect(entries[resourceKey(startup)]).toMatchObject({ owned: true, snapshot: shortcut });
  }));

  it("reuses the pre-activation inventory when activation changed nothing, and returns the result", async () => {
    const dir = await mkdtemp(join(tmpdir(), "winix-state-reuse-"));
    try {
      const inspect = vi.fn(async (resource: ManagedResource) => resource.kind === "startup" ? shortcut : installed);
      const options = (changed: boolean) => ({
        statePath: join(dir, "applied.json"), owner: "workspace-A/desktop", desired: [pkg, startup],
        definitions: { [resourceKey(pkg)]: "same", [resourceKey(startup)]: "same" },
        dry: false, yes: true, report: () => {},
        adapter: { inspect, remove: vi.fn() },
        activate: async () => ({ changed }),
      });
      const after = await reconcileWindows(options(false));
      // One inspection per resource before activation, none after.
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(after?.get(resourceKey(pkg))).toEqual(installed);
      const verify = vi.fn(<T,>(work: () => Promise<T>) => work());
      await reconcileWindows({ ...options(true), verify });
      expect(inspect).toHaveBeenCalledTimes(6);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(parseAppliedState(await readFile(join(dir, "applied.json"), "utf8")).entries[resourceKey(startup)].snapshot).toEqual(shortcut);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("allows unknown floating observations but refuses to remove the package before activation", async () => fixture(async (f) => {
    const requirement = { version: "1.0", exact: false };
    const key = resourceKey(pkg);
    await f.apply([pkg], { requirement });
    f.actual.set(key, { version: "Unknown" });
    await f.apply([pkg], { requirement, activate: async () => {} });
    expect(parseAppliedState(await readFile(f.statePath, "utf8")).entries[key].snapshot).toEqual({ version: "Unknown" });
    const activate = vi.fn();
    await expect(f.apply([], { dry: true, activate })).rejects.toThrow("Refusing automatic removal of Example.App");
    expect(activate).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
    await expect(nativeWindowsStateAdapter.remove(pkg, { version: "Unknown" })).rejects.toThrow("Refusing automatic removal of Example.App");
  }));

  it("accepts externally upgraded floating packages, preserves ownership and refreshes the observed snapshot", async () => fixture(async (f) => {
    await f.apply([pkg]);
    f.actual.set(resourceKey(pkg), { version: "2.0" });
    await f.apply([pkg], { requirement: { version: "1.0", exact: false }, activate: async () => {} });
    const entry = parseAppliedState(await readFile(f.statePath, "utf8")).entries[resourceKey(pkg)];
    expect(entry.owned).toBe(true);
    expect(entry.snapshot).toEqual({ version: "2.0" });
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("keeps pre-installed newer packages externally owned and dry runs read-only", async () => fixture(async (f) => {
    f.actual.set(resourceKey(pkg), { version: "2.0" });
    const requirement = { version: "1.0", exact: false };
    await f.apply([pkg], { requirement, activate: async () => {} });
    const saved = await readFile(f.statePath, "utf8");
    expect(parseAppliedState(saved).entries[resourceKey(pkg)].owned).toBe(false);
    f.actual.set(resourceKey(pkg), { version: "3.0" });
    await f.apply([pkg], { requirement, dry: true, activate: async () => {} });
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
  }));

  it("upgrades an externally updated floating package that is still older than the new lock", async () => fixture(async (f) => {
    await f.apply([pkg]);
    f.actual.set(resourceKey(pkg), { version: "2.0" });
    await f.apply([pkg], {
      requirement: { version: "3.0", exact: false },
      activate: async () => { f.actual.set(resourceKey(pkg), { version: "3.0" }); },
    });
    expect(parseAppliedState(await readFile(f.statePath, "utf8")).entries[resourceKey(pkg)].snapshot).toEqual({ version: "3.0" });
  }));

  it("preserves shared exact requirements while allowing shared floating upgrades", async () => fixture(async (f) => {
    const requirement = { version: "1.0", exact: false };
    await f.apply([pkg], { requirement });
    await f.apply([pkg], { requirement, owner: "workspace-B/desktop", activate: async () => {} });
    const activate = vi.fn(async () => {});
    await expect(f.apply([pkg], { requirement: { version: "1.0", exact: true }, activate })).rejects.toThrow("Conflicting exact/minimum");
    expect(activate).not.toHaveBeenCalled();
    f.actual.set(resourceKey(pkg), { version: "2.0" });
    await f.apply([pkg], { requirement, activate: async () => {} });
    expect(parseAppliedState(await readFile(f.statePath, "utf8")).entries[resourceKey(pkg)].snapshot).toEqual({ version: "2.0" });
  }));

  it("still refuses downgrades, exact-pin drift and unsatisfied activation without rewriting inventory", async () => fixture(async (f) => {
    await f.apply([pkg]);
    const saved = await readFile(f.statePath, "utf8");
    const activate = vi.fn(async () => {});
    f.actual.set(resourceKey(pkg), { version: "2.0" });
    await expect(f.apply([pkg], { requirement: { version: "1.0", exact: true }, activate })).rejects.toThrow("Exact version mismatch");
    expect(activate).not.toHaveBeenCalled();
    await expect(f.apply([pkg], {
      requirement: { version: "1.0", exact: false },
      activate: async () => { f.actual.set(resourceKey(pkg), { version: "1.0" }); },
    })).rejects.toThrow("unexpectedly downgraded");
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
    f.actual.set(resourceKey(pkg), { version: "0.9" });
    await expect(f.apply([pkg], { requirement: { version: "1.0", exact: false }, activate })).rejects.toThrow("changed outside Winix");
  }));

  it("explicitly migrates a moved/renamed owner and then permits its package version update", async () => fixture(async (f) => {
    await f.apply([pkg]);
    const before = await readFile(f.statePath, "utf8");
    const owners = await listWindowsOwners(f.statePath);
    expect(owners).toEqual([{ id: windowsOwnerId("workspace-A/desktop"), owner: "workspace-A/desktop", resources: 1 }]);
    const target = "moved-checkout/renamed-host";
    await expect(f.apply([pkg], { owner: target, definition: "v2" })).rejects.toThrow("Conflicting declaration");
    await expect(migrateWindowsOwner(f.statePath, owners[0].id, target, { dry: false })).rejects.toThrow("--yes");
    const report = vi.fn();
    await migrateWindowsOwner(f.statePath, owners[0].id, target, { dry: true }, report);
    expect(await readFile(f.statePath, "utf8")).toBe(before);
    await migrateWindowsOwner(f.statePath, owners[0].id, target, { dry: false, yes: true }, report);
    const migrated = parseAppliedState(await readFile(f.statePath, "utf8"));
    expect(migrated.entries[resourceKey(pkg)]).toEqual({
      ...parseAppliedState(before).entries[resourceKey(pkg)], owners: [target],
    });
    await f.apply([pkg], { owner: target, definition: "v2", activate: async () => {
      f.actual.set(resourceKey(pkg), { version: "2.0" });
    } });
    expect(f.actual.get(resourceKey(pkg))).toEqual({ version: "2.0" });
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("migration preserves other owners, drift checks and removal confirmation", async () => fixture(async (f) => {
    await f.apply([pkg, startup]);
    await f.apply([pkg], { owner: "workspace-B/desktop" });
    await migrateWindowsOwner(f.statePath, windowsOwnerId("workspace-A/desktop"), "new", { dry: false, yes: true }, () => {});
    await expect(f.apply([pkg], { owner: "new", definition: "v2" })).rejects.toThrow("Conflicting declaration");
    f.actual.set(resourceKey(startup), changed);
    await expect(f.apply([pkg, startup], { owner: "new" })).rejects.toThrow("changed outside Winix");
    await expect(f.apply([], { owner: "new" })).rejects.toThrow("externally modified");
    f.actual.set(resourceKey(startup), shortcut);
    vi.stubGlobal("process", { ...process, stdin: { isTTY: false }, stdout: { isTTY: false } });
    try { await expect(f.apply([], { owner: "new", yes: false })).rejects.toThrow("confirmation"); }
    finally { vi.unstubAllGlobals(); }
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("merges an already-recorded destination without adopting external packages or losing shared ownership", async () => fixture(async (f) => {
    f.actual.set(resourceKey(pkg), installed);
    await f.apply([pkg, startup]);
    await f.apply([pkg], { owner: "new" });
    await migrateWindowsOwner(f.statePath, windowsOwnerId("workspace-A/desktop"), "new", { dry: false, yes: true }, () => {});
    const state = parseAppliedState(await readFile(f.statePath, "utf8"));
    expect(state.entries[resourceKey(pkg)].owners).toEqual(["new"]);
    expect(state.entries[resourceKey(pkg)].owned).toBe(false);
    expect(state.entries[resourceKey(startup)].owned).toBe(true);
    await f.apply([], { owner: "new" });
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.actual.get(resourceKey(pkg))).toEqual(installed);
    await expect(migrateWindowsOwner(f.statePath, "f".repeat(64), "new", { dry: false, yes: true }, () => {}))
      .rejects.toThrow("not found");
  }));

  describe("moved checkouts", () => {
    const owner = (configDir: string, host: string) => JSON.stringify([configDir, host]);
    const before = owner("c:\\users\\me\\dotfiles\\winix", "DESKTOP");
    const after = owner("c:\\users\\me\\dotfiles", "DESKTOP");

    it("finds only an unambiguous owner left by a moved config folder", () => {
      const gone = () => false;
      expect(parseWindowsOwner(after)).toEqual({ configDir: "c:\\users\\me\\dotfiles", host: "DESKTOP" });
      expect(parseWindowsOwner("workspace-A/desktop")).toBeUndefined();
      expect(findMovedWindowsOwner([before, after], after, gone)).toBe(before);
      // Host names compare case-insensitively, like Windows computer names.
      expect(findMovedWindowsOwner([owner("c:\\old", "desktop")], after, gone)).toBe(owner("c:\\old", "desktop"));
      // The old folder still holds a config: another live checkout, not a move.
      expect(findMovedWindowsOwner([before], after, () => true)).toBeUndefined();
      expect(findMovedWindowsOwner([owner("c:\\old", "LAPTOP")], after, gone)).toBeUndefined();
      expect(findMovedWindowsOwner([before, owner("d:\\other", "DESKTOP")], after, gone)).toBeUndefined();
      expect(findMovedWindowsOwner(["workspace-A/desktop"], after, gone)).toBeUndefined();
      expect(findMovedWindowsOwner([before], "workspace-A/desktop", gone)).toBeUndefined();
    });

    it("switch takes over the moved owner, so changed definitions and removals keep working", async () => fixture(async (f) => {
      await f.apply([pkg, startup], { owner: before });
      // Before this change, a new definition from the moved checkout was a conflict with the stale owner.
      await f.apply([pkg], { owner: after, definition: "v2", activate: async () => {
        f.actual.set(resourceKey(pkg), { version: "2.0" });
      } });
      const state = parseAppliedState(await readFile(f.statePath, "utf8"));
      expect(state.entries[resourceKey(pkg)].owners).toEqual([after]);
      // The startup shortcut the old folder declared is no longer declared: removed.
      expect(f.remove).toHaveBeenCalledTimes(1);
      expect(state.entries[resourceKey(startup)]).toBeUndefined();
      expect((await listWindowsOwners(f.statePath)).map((entry) => entry.owner)).toEqual([after]);
    }));

    it("a dry run shows the takeover and plans with it, without saving", async () => fixture(async (f) => {
      await f.apply([pkg], { owner: before });
      const saved = await readFile(f.statePath, "utf8");
      await f.apply([pkg], { owner: after, definition: "v2", dry: true, activate: async () => {} });
      expect(await readFile(f.statePath, "utf8")).toBe(saved);
    }));

    it("without a terminal or --yes, keeps the owners apart", async () => fixture(async (f) => {
      await f.apply([pkg], { owner: before });
      vi.stubGlobal("process", { ...process, stdin: { isTTY: false }, stdout: { isTTY: false } });
      try {
        expect(await confirmOwnerTakeover(false, 1)).toBe(false);
        await f.apply([pkg], { owner: after, yes: false });
      } finally { vi.unstubAllGlobals(); }
      const state = parseAppliedState(await readFile(f.statePath, "utf8"));
      expect(state.entries[resourceKey(pkg)].owners).toEqual([before, after]);
    }));

    it("asks once, yes by default, and respects no", async () => {
      const readline = await vi.importActual<typeof import("node:readline/promises")>("node:readline/promises");
      for (const [answer, expected] of [["", true], ["y", true], ["n", false], ["No", false]] as const) {
        const prompt = readline.createInterface({ input: new PassThrough(), output: new PassThrough() });
        vi.mocked(createInterface).mockReturnValue(prompt);
        const question = vi.spyOn(prompt, "question").mockResolvedValue(answer);
        vi.stubGlobal("process", { ...process, stdin: { isTTY: true }, stdout: { isTTY: true } });
        try {
          expect(await confirmOwnerTakeover(false, 3)).toBe(expected);
          expect(question).toHaveBeenCalledWith("Take over its 3 resources for this checkout? [Y/n] ", expect.anything());
        } finally {
          prompt.close();
          vi.mocked(createInterface).mockReset();
          vi.unstubAllGlobals();
        }
      }
    });

    it("migrate-owner finds the moved owner itself, or takes its old folder", async () => fixture(async (f) => {
      await f.apply([pkg], { owner: before });
      const report = vi.fn();
      await migrateWindowsOwner(f.statePath, undefined, after, { dry: true }, report);
      expect(report).toHaveBeenCalledWith(expect.stringContaining("Would migrate owner c:\\users\\me\\dotfiles\\winix (host DESKTOP)"));
      await migrateWindowsOwner(f.statePath, undefined, after, { dry: false, yes: true }, () => {});
      expect(parseAppliedState(await readFile(f.statePath, "utf8")).entries[resourceKey(pkg)].owners).toEqual([after]);
      await expect(migrateWindowsOwner(f.statePath, undefined, after, { dry: true }, () => {})).rejects.toThrow("No moved checkout");
    }));

    it("migrate-owner takes the old config folder in place of an id", async () => fixture(async (f) => {
      // Recorded as windowsStateOwner records it (on Windows, resolve adds the drive).
      const old = owner(resolve("/srv/old-dotfiles").toLowerCase(), "DESKTOP");
      await f.apply([pkg, startup], { owner: old });
      await migrateWindowsOwner(f.statePath, "/srv/old-dotfiles/", after, { dry: false, yes: true }, () => {});
      const state = parseAppliedState(await readFile(f.statePath, "utf8"));
      expect(state.entries[resourceKey(pkg)].owners).toEqual([after]);
      expect(state.entries[resourceKey(startup)].owners).toEqual([after]);
      await expect(migrateWindowsOwner(f.statePath, "/srv/elsewhere", after, { dry: true }, () => {})).rejects.toThrow("not found");
    }));
  });

  it.each(["close", "SIGINT"])("cancels confirmation when the prompt receives %s", async (event) => {
    const readline = await vi.importActual<typeof import("node:readline/promises")>("node:readline/promises");
    const prompt = readline.createInterface({ input: new PassThrough(), output: new PassThrough() });
    vi.mocked(createInterface).mockReturnValue(prompt);
    vi.stubGlobal("process", { ...process, stdin: { isTTY: true }, stdout: { isTTY: true } });
    try {
      queueMicrotask(() => { event === "close" ? prompt.close() : prompt.emit("SIGINT"); });
      await expect(confirmWindowsRemovals()).rejects.toThrow("Switch cancelled");
    } finally {
      prompt.close();
      vi.mocked(createInterface).mockReset();
      vi.unstubAllGlobals();
    }
  });

  it("refuses noninteractive removals before activation or inventory changes unless --yes is provided", async () => fixture(async (f) => {
    await f.apply([pkg, startup]);
    const saved = await readFile(f.statePath, "utf8");
    const activate = vi.fn();
    vi.stubGlobal("process", { ...process, stdin: { isTTY: false }, stdout: { isTTY: false } });
    try {
      await expect(f.apply([], { yes: false, activate })).rejects.toThrow("use --yes");
      expect(activate).not.toHaveBeenCalled();
      expect(f.remove).not.toHaveBeenCalled();
      expect(await readFile(f.statePath, "utf8")).toBe(saved);
      await f.apply([], { yes: true, activate });
      expect(activate).toHaveBeenCalledTimes(1);
      expect(f.remove).toHaveBeenCalledTimes(2);
    } finally { vi.unstubAllGlobals(); }
  }));

  it.each(["", "n", "anything"])("cancels the entire switch for confirmation %j", async (answer) => fixture(async (f) => {
    await f.apply([pkg, startup]);
    const saved = await readFile(f.statePath, "utf8");
    const activate = vi.fn();
    await withConfirmation(answer, async () => {
      await expect(f.apply([], { yes: false, activate })).rejects.toThrow("Switch cancelled");
    });
    expect(activate).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
  }));

  it.each(["y", " YES "])("confirms removals once before activation for %j", async (answer) => fixture(async (f) => {
    await f.apply([pkg, startup]);
    const activate = vi.fn(async () => { expect(f.remove).not.toHaveBeenCalled(); });
    await withConfirmation(answer, async () => {
      await f.apply([], { yes: false, activate });
    });
    expect(activate).toHaveBeenCalledTimes(1);
    expect(f.remove).toHaveBeenCalledTimes(2);
  }));

  it("does not require confirmation for dry runs, switches without removals, or already absent resources", async () => fixture(async (f) => {
    const prompt = vi.mocked(createInterface);
    await f.apply([pkg, startup], { yes: false });
    await f.apply([], { dry: true, yes: false });
    f.actual.clear();
    await f.apply([], { yes: false });
    expect(f.remove).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  }));
  it("automatically removes unused owned packages and unchanged shortcuts, with a read-only dry preview", async () => fixture(async (f) => {
    await f.apply([startup, pkg]);
    const saved = await readFile(f.statePath, "utf8");
    await f.apply([], { dry: true });
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.actual.get(resourceKey(startup))).toEqual(shortcut);
    expect(f.actual.get(resourceKey(pkg))).toEqual(installed);
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
    await f.apply([]);
    expect(f.actual.has(resourceKey(startup))).toBe(false);
    expect(f.actual.has(resourceKey(pkg))).toBe(false);
    expect(f.remove).toHaveBeenCalledTimes(2);
  }));

  it("does not adopt pre-existing packages or unchanged shortcuts, or touch unrelated resources", async () => fixture(async (f) => {
    const outside: ManagedResource = { kind: "startup", name: "manual" };
    f.actual.set(resourceKey(pkg), installed);
    f.actual.set(resourceKey(startup), shortcut);
    f.actual.set(resourceKey(outside), shortcut);
    await f.apply([pkg, startup]);
    await f.apply([]);
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.actual.size).toBe(3);
  }));

  it("owns a pre-existing shortcut only when successful activation actually replaces it", async () => fixture(async (f) => {
    f.actual.set(resourceKey(startup), changed);
    await f.apply([startup]);
    await f.apply([]);
    expect(f.remove).toHaveBeenCalledTimes(1);
  }));

  it("protects shared requirements and rejects conflicting declarations before activation", async () => fixture(async (f) => {
    await f.apply([pkg, startup]);
    await f.apply([pkg, startup], { owner: "workspace-B/desktop" });
    const activate = vi.fn();
    await expect(f.apply([pkg], { definition: "conflicting", activate })).rejects.toThrow("Conflicting declaration");
    expect(activate).not.toHaveBeenCalled();
    await f.apply([]);
    expect(f.remove).not.toHaveBeenCalled();
    await f.apply([], { owner: "workspace-B/desktop" });
    expect(f.remove).toHaveBeenCalledTimes(2);
  }));

  it("refuses drift for desired and removed resources without updating state", async () => fixture(async (f) => {
    await f.apply([startup, pkg]);
    const saved = await readFile(f.statePath, "utf8");
    f.actual.set(resourceKey(startup), changed);
    await expect(f.apply([])).rejects.toThrow("externally modified");
    await expect(f.apply([startup])).rejects.toThrow("changed outside Winix");
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("does not uninstall an externally upgraded owned package", async () => fixture(async (f) => {
    await f.apply([pkg]);
    f.actual.set(resourceKey(pkg), { version: "2.0" });
    await expect(f.apply([])).rejects.toThrow("externally modified");
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("makes dry runs read-only and leaves ownership untouched after failed activation", async () => fixture(async (f) => {
    await f.apply([startup]);
    const saved = await readFile(f.statePath, "utf8");
    await f.apply([], { dry: true, activate: async () => {} });
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
    await expect(f.apply([], { activate: async () => { throw new Error("activation failed"); } })).rejects.toThrow("activation failed");
    expect(await readFile(f.statePath, "utf8")).toBe(saved);
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("rechecks before removal and preserves pending ownership after a removal failure", async () => fixture(async (f) => {
    await f.apply([startup]);
    await expect(f.apply([], { activate: async () => { f.actual.set(resourceKey(startup), changed); } })).rejects.toThrow("changed after removal planning");
    expect(f.remove).not.toHaveBeenCalled();
    f.actual.set(resourceKey(startup), shortcut);
    f.remove.mockRejectedValueOnce(new Error("locked"));
    await expect(f.apply([])).rejects.toThrow("locked");
    expect(parseAppliedState(await readFile(f.statePath, "utf8")).entries[resourceKey(startup)].owned).toBe(true);
    await f.apply([]);
    expect(f.actual.has(resourceKey(startup))).toBe(false);
  }));

  it("fails closed on malformed state and never activates", async () => fixture(async (f) => {
    await writeFile(f.statePath, '{"version":99,"entries":{}}');
    const activate = vi.fn();
    await expect(f.apply([], { activate })).rejects.toThrow("Invalid Windows applied-state");
    expect(activate).not.toHaveBeenCalled();
  }));

  it("releases ownership without deleting the resource or losing other owners' requirements", async () => fixture(async (f) => {
    await f.apply([pkg]);
    await f.apply([pkg], { owner: "workspace-B/desktop" });
    const saved = await readFile(f.statePath, "utf8");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await forgetWindowsResource(f.statePath, pkg, true);
      expect(await readFile(f.statePath, "utf8")).toBe(saved);
      await forgetWindowsResource(f.statePath, pkg, false);
      const state = parseAppliedState(await readFile(f.statePath, "utf8"));
      expect(state.entries[resourceKey(pkg)].owned).toBe(false);
      expect(state.entries[resourceKey(pkg)].owners).toHaveLength(2);
      await f.apply([]);
      await f.apply([], { owner: "workspace-B/desktop" });
      expect(f.actual.get(resourceKey(pkg))).toEqual(installed);
      expect(f.remove).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  }));

  it("does not claim partially installed packages on activation failure and rejects concurrent writers", async () => fixture(async (f) => {
    await expect(f.apply([pkg], { activate: async () => {
      f.actual.set(resourceKey(pkg), installed);
      throw new Error("partial failure");
    } })).rejects.toThrow("partial failure");
    await f.apply([pkg]);
    await f.apply([]);
    expect(f.remove).not.toHaveBeenCalled();
    await mkdir(f.statePath + ".lock");
    await expect(f.apply([])).rejects.toThrow("Cannot lock");
  }));
});

const linkTo = (target: string) => fileFingerprint(`link:${target}`)!;
const fileWith = (hash: string) => fileFingerprint(`file:${hash.repeat(64)}`)!;
const skillSource = "D:\\dotfiles\\skills\\bro";
const skillLink: ManagedResource = { kind: "file", path: "C:\\Users\\me\\.copilot\\skills\\bro", type: "symlink" };
const gitconfig: ManagedResource = { kind: "file", path: "C:\\Users\\me\\.gitconfig", type: "text" };
/** What activation makes of each file. */
const declaredFiles = new Map<string, ResourceSnapshot>([
  [resourceKey(skillLink), linkTo(skillSource)],
  [resourceKey(gitconfig), fileWith("a")],
]);

async function fileFixture(run: (fixture: {
  statePath: string;
  actual: Map<string, ResourceSnapshot>;
  remove: ReturnType<typeof vi.fn>;
  apply(desired: ManagedResource[], options?: Partial<ReconcileOptions>): Promise<unknown>;
  entry(resource: ManagedResource): Promise<{ owned: boolean; owners: string[] } | undefined>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "winix-state-files-"));
  const statePath = join(dir, "applied.json");
  const actual = new Map<string, ResourceSnapshot>();
  const remove = vi.fn(async (resource: ManagedResource) => { actual.delete(resourceKey(resource)); });
  try {
    await run({
      statePath, actual, remove,
      apply: (desired, options = {}) => reconcileWindows({
        statePath, owner: "workspace-A/desktop", desired,
        definitions: Object.fromEntries(desired.map((resource) => [resourceKey(resource), "same"])),
        dry: false, yes: true, report: () => {},
        adapter: { inspect: async (resource) => actual.get(resourceKey(resource)) ?? null, remove },
        activate: async () => {
          for (const resource of desired) actual.set(resourceKey(resource), declaredFiles.get(resourceKey(resource))!);
        },
        ...options,
      }),
      entry: async (resource) => {
        const text = await readFile(statePath, "utf8").catch(() => undefined);
        return text === undefined ? undefined : parseAppliedState(text).entries[resourceKey(resource)];
      },
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("Windows file and link ownership", () => {
  it("removes a link or file Winix created once undeclared, after showing it in the plan", async () => fileFixture(async (f) => {
    await f.apply([skillLink, gitconfig]);
    expect((await f.entry(skillLink))?.owned).toBe(true);
    expect((await f.entry(gitconfig))?.owned).toBe(true);
    const preview = vi.fn();
    await f.apply([], { dry: true, preview, activate: async () => {} });
    expect(preview).toHaveBeenCalledWith({
      removals: [{ resource: skillLink, present: true }, { resource: gitconfig, present: true }], untouched: [],
    });
    expect(f.remove).not.toHaveBeenCalled();
    await expect(f.apply([], { yes: false })).rejects.toThrow("requires removal confirmation");
    expect(f.actual.size).toBe(2);
    await f.apply([]);
    expect(f.remove).toHaveBeenCalledTimes(2);
    expect(f.actual.size).toBe(0);
    expect(await f.entry(skillLink)).toBeUndefined();
  }));

  it("adopts a file or link that already matched, and never removes it", async () => fileFixture(async (f) => {
    f.actual.set(resourceKey(skillLink), linkTo(skillSource));
    f.actual.set(resourceKey(gitconfig), fileWith("a"));
    await f.apply([skillLink, gitconfig]);
    expect((await f.entry(skillLink))?.owned).toBe(false);
    expect((await f.entry(gitconfig))?.owned).toBe(false);
    const preview = vi.fn();
    await f.apply([], { preview });
    expect(preview).toHaveBeenCalledWith({ removals: [], untouched: [skillLink, gitconfig] });
    expect(f.remove).not.toHaveBeenCalled();
    expect(f.actual.size).toBe(2);
  }));

  it("owns a file or link that activation replaced (the original went to .bak)", async () => fileFixture(async (f) => {
    f.actual.set(resourceKey(skillLink), linkTo("C:\\old-checkout\\skills\\bro"));
    f.actual.set(resourceKey(gitconfig), fileWith("b"));
    await f.apply([skillLink, gitconfig]);
    expect((await f.entry(skillLink))?.owned).toBe(true);
    expect((await f.entry(gitconfig))?.owned).toBe(true);
    await f.apply([]);
    expect(f.remove).toHaveBeenCalledTimes(2);
  }));

  it("refuses to remove a link that points elsewhere now, or a file with other content", async () => fileFixture(async (f) => {
    await f.apply([skillLink, gitconfig]);
    f.actual.set(resourceKey(skillLink), linkTo("D:\\elsewhere"));
    await expect(f.apply([gitconfig])).rejects.toThrow("Refusing to remove externally modified resource");
    f.actual.set(resourceKey(skillLink), linkTo(skillSource.toUpperCase()));
    f.actual.set(resourceKey(gitconfig), fileWith("c"));
    await expect(f.apply([skillLink])).rejects.toThrow("Refusing to remove externally modified resource");
    expect(f.remove).not.toHaveBeenCalled();
  }));

  it("rewrites a still-declared file that changed instead of stopping, and keeps owning it", async () => fileFixture(async (f) => {
    await f.apply([gitconfig]);
    f.actual.set(resourceKey(gitconfig), fileWith("c"));
    await f.apply([gitconfig]);
    expect(f.actual.get(resourceKey(gitconfig))).toEqual(fileWith("a"));
    expect((await f.entry(gitconfig))?.owned).toBe(true);
  }));

  it("keeps a link another workspace or host still declares", async () => fileFixture(async (f) => {
    await f.apply([skillLink]);
    await f.apply([skillLink], { owner: "workspace-B/laptop" });
    await f.apply([]);
    expect(f.remove).not.toHaveBeenCalled();
    await f.apply([], { owner: "workspace-B/laptop" });
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.actual.size).toBe(0);
  }));

  it("takes over an unrecorded link the caller vouches for, once, and nothing else", async () => fileFixture(async (f) => {
    const takeover = vi.fn((resource: ManagedResource, snapshot: NonNullable<ResourceSnapshot>) =>
      resource.kind === "file" && "fingerprint" in snapshot && snapshot.fingerprint === linkTo(skillSource).fingerprint);
    f.actual.set(resourceKey(skillLink), linkTo(skillSource));
    f.actual.set(resourceKey(gitconfig), fileWith("a"));
    await f.apply([skillLink, gitconfig], { takeover });
    expect((await f.entry(skillLink))?.owned).toBe(true);
    expect((await f.entry(gitconfig))?.owned).toBe(false);
    await f.apply([gitconfig], { takeover });
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.actual.has(resourceKey(skillLink))).toBe(false);
  }));

  it("never takes over a link it already recorded as adopted", async () => fileFixture(async (f) => {
    f.actual.set(resourceKey(skillLink), linkTo(skillSource));
    await f.apply([skillLink]);
    await f.apply([skillLink], { takeover: () => true });
    expect((await f.entry(skillLink))?.owned).toBe(false);
  }));

  it("keeps the record of a file still declared but not tracked, and never removes it", async () => fileFixture(async (f) => {
    await f.apply([skillLink]);
    await f.apply([], { retained: new Set([resourceKey(skillLink)]) });
    expect(f.remove).not.toHaveBeenCalled();
    expect(await f.entry(skillLink)).toMatchObject({ owned: true, owners: ["workspace-A/desktop"] });
    await f.apply([]);
    expect(f.remove).toHaveBeenCalledTimes(1);
  }));

  it("drops the record of a file that activation deleted (windows.file.remove)", async () => fileFixture(async (f) => {
    await f.apply([skillLink]);
    await f.apply([], { activate: async () => { f.actual.delete(resourceKey(skillLink)); } });
    expect(f.remove).not.toHaveBeenCalled();
    expect(await f.entry(skillLink)).toBeUndefined();
  }));

  it("labels files and links, and keys them by path, case-insensitively", () => {
    expect(managedResourceLabel(skillLink)).toBe("Link C:\\Users\\me\\.copilot\\skills\\bro");
    expect(managedResourceLabel(gitconfig)).toBe("File C:\\Users\\me\\.gitconfig");
    expect(managedResourceLabel({ kind: "file", path: "C:\\x", type: "copy" })).toBe("Copied file C:\\x");
    expect(resourceKey({ kind: "file", path: "C:\\USERS\\ME\\.gitconfig" })).toBe(resourceKey(gitconfig));
  });

  it("validates recorded files", () => {
    const state = (resource: object) => JSON.stringify({
      version: 1, entries: { [resourceKey(resource as ManagedResource)]: {
        resource, owners: ["a"], owned: true, snapshot: linkTo(skillSource), definition: "d",
      } },
    });
    expect(() => parseAppliedState(state(skillLink))).not.toThrow();
    expect(() => parseAppliedState(state({ kind: "file", path: "relative\\x" }))).toThrow("Invalid Windows applied-state entry");
    expect(() => parseAppliedState(state({ kind: "file", path: "C:\\x", type: "junction" }))).toThrow("Invalid Windows applied-state entry");
  });
});

describe("file fingerprints", () => {
  it("compares link targets case-insensitively and tells links, files and directories apart", () => {
    expect(fileFingerprint("")).toBeNull();
    expect(linkTo("D:\\Dotfiles\\skills\\bro")).toEqual(linkTo("d:\\dotfiles\\SKILLS\\bro"));
    expect(linkTo("D:\\dotfiles\\skills\\bro")).not.toEqual(linkTo("D:\\dotfiles\\skills\\herdr"));
    expect(fileWith("a")).not.toEqual(linkTo("a".repeat(64)));
    expect(fileFingerprint("dir:")).toEqual(fileFingerprint("dir:"));
    expect(() => fileFingerprint("file:nothex")).toThrow("Invalid file state");
    expect(() => fileFingerprint("link:")).toThrow("Invalid file state");
    expect(() => fileFingerprint("something")).toThrow("Invalid file state");
  });

  it("expands paths given to state forget file", () => {
    const env = { USERPROFILE: "C:\\Users\\me" };
    expect(windowsFilePath("%userprofile%\\.copilot\\skills\\bro\\", env)).toBe("C:\\Users\\me\\.copilot\\skills\\bro");
    expect(windowsFilePath("D:/dotfiles/x", env)).toBe("D:\\dotfiles\\x");
    expect(() => windowsFilePath("relative\\x", env)).toThrow("Not an absolute Windows path");
    expect(() => windowsFilePath("%MISSING%\\x", env)).toThrow("Not an absolute Windows path");
  });
});

describe("textBytes", () => {
  it("matches the bytes windows.file.text writes", () => {
    expect(textBytes("\u00e9\n", "utf8")).toEqual(Buffer.from([0xc3, 0xa9, 0x0a]));
    expect(textBytes("a", "utf8bom")).toEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
    expect(textBytes("a\r\n", "ascii")).toEqual(Buffer.from([0x61, 0x0d, 0x0a]));
    expect(textBytes("\u00e9", "ascii")).toBeUndefined();
  });
});

describe("managedWindowsFiles", () => {
  const file = (action: "text" | "symlink" | "copy" | "remove", target: string, extra: {
    source?: string; content?: string; recursive?: boolean; elevated?: boolean; wslConfig?: boolean;
  } = {}): WinDscResource => ({
    resourceType: "Microsoft.DSC.Transitional/PowerShellScript", name: `${action} ${target}`,
    ...(extra.elevated ? { elevated: true } : {}),
    winix: {
      kind: "file", action, target, source: extra.source, content: extra.content, encoding: "utf8",
      force: false, backup: true, recursive: extra.recursive ?? false, ...(extra.wslConfig ? { wslConfig: true } : {}),
    },
  });
  const host = (dsc: WinDscResource[]) => ({ name: "desktop", windows: { dsc } }) as unknown as EvaluatedHost;
  /** Expands %USERPROFILE%; relative targets do not expand to a path. */
  const resolver = vi.fn(async (queries: WindowsFileQuery[]) => queries.map((query) => {
    const target = String(query.target).replace("%USERPROFILE%", "C:\\Users\\me");
    return {
      path: /^[a-z]:\\/i.test(target) ? target : null,
      source: query.source,
      sourceIsDirectory: query.source?.endsWith("folder") ?? false,
      ...(query.hashSource && !query.source?.endsWith("folder") ? { sourceHash: "c".repeat(64) } : {}),
    };
  }));

  it("tracks text, links and file copies, and retains what it can't remove", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "winix-config-"));
    try {
      const { files, retained } = await managedWindowsFiles(host([
        file("symlink", "%USERPROFILE%\\.copilot\\skills\\bro", { source: "./skills/bro" }),
        file("text", "%USERPROFILE%\\.gitconfig", { content: "[user]\n" }),
        file("text", "%USERPROFILE%\\.gitconfig", { content: "[user]\n" }),
        file("symlink", "%USERPROFILE%\\.elsewhere", { source: "D:\\elsewhere\\x" }),
        file("copy", "%USERPROFILE%\\tool.json", { source: "./tool.json" }),
        file("copy", "%USERPROFILE%\\assets", { source: "./assets/folder" }),
        file("symlink", "%USERPROFILE%\\nvim", { source: "./nvim", recursive: true }),
        file("text", "C:\\Windows\\System32\\drivers\\etc\\hosts", { content: "x", elevated: true }),
        file("text", "%USERPROFILE%\\.wslconfig", { content: "[wsl2]\n", wslConfig: true }),
        file("remove", "%USERPROFILE%\\.oldrc"),
        file("text", "relative\\x", { content: "x" }),
      ]), configDir, resolver);
      expect(files.map((entry) => managedResourceLabel(entry.resource))).toEqual([
        "Link C:\\Users\\me\\.copilot\\skills\\bro",
        "File C:\\Users\\me\\.gitconfig",
        "Link C:\\Users\\me\\.elsewhere",
        "Copied file C:\\Users\\me\\tool.json",
      ]);
      // Taken over only exactly as declared: the link into this checkout, the text, the copied source.
      const source = resolver.mock.calls[0][0][0].source!;
      expect(files[0].takeover).toBe(linkTo(source).fingerprint);
      expect(files[1].takeover).toBe(fileFingerprint(`file:${createHash("sha256").update("[user]\n").digest("hex")}`)!.fingerprint);
      expect(files[2].takeover).toBeUndefined();
      expect(files[3].takeover).toBe(fileWith("c").fingerprint);
      expect(resolver.mock.calls[0][0].filter((query) => query.hashSource).map((query) => query.source?.split(/[\\/]/).at(-1)))
        .toEqual(["tool.json", "folder"]);
      expect([...retained].sort()).toEqual([
        "C:\\Users\\me\\.wslconfig", "C:\\Users\\me\\assets", "C:\\Users\\me\\nvim", "C:\\Windows\\System32\\drivers\\etc\\hosts",
      ].map((path) => resourceKey({ kind: "file", path })).sort());
      await expect(managedWindowsFiles(host([
        file("text", "%USERPROFILE%\\.gitconfig", { content: "a" }),
        file("text", "%USERPROFILE%\\.gitconfig", { content: "b" }),
      ]), configDir, resolver)).rejects.toThrow("Conflicting windows.file declarations");
    } finally { await rm(configDir, { recursive: true, force: true }); }
  });
});

describe("applied-state lock", () => {
  async function withDir(run: (path: string) => Promise<void>) {
    const dir = await mkdtemp(join(tmpdir(), "winix-state-lock-"));
    try { await run(join(dir, "applied.json")); } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const owner = (pid: number) => JSON.stringify({ pid, startedAt: "2026-11-18T22:13:30.000Z" });

  it("records its process and releases the lock", () => withDir(async (path) => {
    await withWindowsStateLock(path, false, async () => {
      expect(JSON.parse(await readFile(join(path + ".lock", "owner.json"), "utf8")).pid).toBe(process.pid);
    });
    await expect(readFile(join(path + ".lock", "owner.json"), "utf8")).rejects.toThrow();
  }));

  it("removes a lock whose process exited, and refuses a live one", () => withDir(async (path) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await mkdir(path + ".lock");
      await writeFile(join(path + ".lock", "owner.json"), owner(424242));
      const action = vi.fn(async () => "done");
      await expect(withWindowsStateLock(path, false, action, () => false)).resolves.toBe("done");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Removing a stale Windows applied-state lock"));

      await mkdir(path + ".lock");
      await writeFile(join(path + ".lock", "owner.json"), owner(424242));
      await expect(withWindowsStateLock(path, false, action, () => true))
        .rejects.toThrow("another activation is running (process 424242");
      expect(action).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  }));

  it("explains a lock without an owner (from older versions) instead of guessing", () => withDir(async (path) => {
    await mkdir(path + ".lock");
    await expect(withWindowsStateLock(path, false, async () => {}, () => false))
      .rejects.toThrow("safe to delete; the applied-state file is always written atomically");
  }));

  it("checks whether a process exists", () => {
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(2 ** 30)).toBe(false);
  });
});

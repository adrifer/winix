import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { createInterface } from "node:readline/promises";
import type { EvaluatedHost } from "../evaluator/index.ts";
import type { WindowsOptions } from "../types/index.ts";
import type { WinFilePath } from "../types/windows.ts";
import { powerShellLiteral } from "../helpers/utils.ts";
import { filePathExpression, filePathPrelude, resolveWindowsSource } from "../helpers/windows.ts";
import { windowsSourcePath } from "../backends/windows/paths.ts";
import { holdsWinixConfig } from "./loader.ts";
import { captureCommand, runCommand } from "./run.ts";
import { promptTime } from "./progress.ts";
import {
  compareWindowsPackageVersions, effectiveWindowsPackageVersion, isComparableWindowsPackageVersion,
  type WindowsPackageRequirement,
} from "./windows-package-versions.ts";

export type ManagedResource =
  | { kind: "startup"; name: string }
  /** A windows.startup.app logon task in Task Scheduler's \Winix\ folder. */
  | { kind: "startup-app"; name: string }
  | { kind: "package"; id: string; source: string }
  /**
   * A file or link from windows.file.text/symlink/copy, by its expanded absolute
   * path. `type` is how it was declared (for labels; not part of its identity).
   */
  | { kind: "file"; path: string; type?: WindowsFileType };
/** How a tracked file was declared. */
export type WindowsFileType = "text" | "symlink" | "copy";
export type ResourceSnapshot = { fingerprint: string } | { version: string } | null;
interface Entry {
  resource: ManagedResource;
  owners: string[];
  owned: boolean;
  snapshot: ResourceSnapshot;
  definition: string;
  packageExact?: boolean;
  /** Declared with version: "any"; version changes are not drift. */
  packageAnyVersion?: true;
}
interface AppliedState {
  version: 1;
  entries: Record<string, Entry>;
}
export interface WindowsStateAdapter {
  inspect(resource: ManagedResource): Promise<ResourceSnapshot>;
  /**
   * Optional batched inventory, aligned with `resources`. The native adapter
   * reads every package in one DSC process instead of one per package.
   */
  inspectMany?(resources: ManagedResource[]): Promise<ResourceSnapshot[]>;
  remove(resource: ManagedResource, snapshot: NonNullable<ResourceSnapshot>): Promise<void>;
  /**
   * Expands windows.file.* targets (and sources) on this machine, aligned with
   * `files`. Without it, files are not tracked.
   */
  resolveFiles?(files: WindowsFileQuery[]): Promise<ResolvedWindowsFile[]>;
}

/** A windows.file.* declaration to expand: its target and its config-resolved source. */
export interface WindowsFileQuery {
  target: WinFilePath;
  source?: string;
  /** Also hash the source when it is a file (for windows.file.copy). */
  hashSource?: boolean;
}

export interface ResolvedWindowsFile {
  /** The expanded, absolute target; null when it does not expand to one. */
  path: string | null;
  /** The expanded source, as the generated script links or copies it. */
  source?: string;
  /** Whether the source is a directory. */
  sourceIsDirectory?: boolean;
  /** With hashSource: the source file's SHA-256 (lowercase hex), when it is a file. */
  sourceHash?: string;
}

/** Inspect several resources, batched when the adapter supports it; keyed by resourceKey. */
export async function inspectResources(
  adapter: WindowsStateAdapter, resources: ManagedResource[],
): Promise<Map<string, ResourceSnapshot>> {
  let snapshots: ResourceSnapshot[];
  if (adapter.inspectMany && resources.length > 1) {
    snapshots = await adapter.inspectMany(resources);
    if (snapshots.length !== resources.length) throw new Error("Windows inventory returned an incomplete result");
  } else {
    snapshots = [];
    for (const resource of resources) snapshots.push(await adapter.inspect(resource));
  }
  return new Map(resources.map((resource, index) => [resourceKey(resource), snapshots[index]]));
}
export interface ReconcileOptions {
  packageRequirements?: Record<string, WindowsPackageRequirement>;
  /** Package keys declared with `version: "any"`: presence only. */
  anyVersionPackages?: ReadonlySet<string>;
  statePath: string;
  owner: string;
  desired: ManagedResource[];
  definitions: Record<string, string>;
  dry: boolean;
  yes?: boolean;
  adapter: WindowsStateAdapter;
  /**
   * Applies the desired state. Returning `{ changed: false }` (nothing was
   * applied) lets reconciliation reuse the snapshots it took before activation
   * instead of inventorying the machine again.
   */
  activate(): Promise<void | { changed: boolean; deferred?: ReadonlySet<string> }>;
  /** Called only for a deferred upgrade still at its pre-switch version. */
  onPending?(key: string): void;
  report?(message: string): void;
  /** CLI switch holds this lock across backend generation as well as activation. */
  lockHeld?: boolean;
  /**
   * Snapshots this switch already took (by resourceKey), reused for the initial
   * inventory. Activation-time checks and removals always inspect again.
   */
  knownSnapshots?: ReadonlyMap<string, ResourceSnapshot>;
  /** Wraps the post-activation inventory and validation (progress output). */
  verify?<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Receives the planned removals before anything is confirmed or applied, so
   * the caller can show them in its plan. When given, reconcile does not
   * report them line by line.
   */
  preview?(plan: { removals: PlannedRemoval[]; untouched: ManagedResource[] }): void;
  /** Whether a recorded config folder still holds a config (moved-checkout detection; tests). */
  holdsConfig?(directory: string): boolean;
  /**
   * Whether a desired resource with no record yet, found already in place, is
   * recorded as created by Winix anyway. The switch passes the one-time takeover
   * of files already exactly as declared (made before Winix tracked files).
   */
  takeover?(resource: ManagedResource, snapshot: NonNullable<ResourceSnapshot>): boolean;
  /**
   * Keys this owner still declares but does not track (such as an elevated
   * file). Their records are kept as they are and never removed.
   */
  retained?: ReadonlySet<string>;
}

/** A resource Winix created that is no longer declared. */
export interface PlannedRemoval {
  resource: ManagedResource;
  /** false: already gone; only the record is dropped. */
  present: boolean;
}

/** How a managed resource reads in plans and messages. */
export function managedResourceLabel(resource: ManagedResource): string {
  switch (resource.kind) {
    case "package": return `${resource.id} (${resource.source} package)`;
    case "startup": return `Startup shortcut ${resource.name}`;
    case "startup-app": return `Startup app ${resource.name} (sign-in task)`;
    case "file": return `${resource.type === "symlink" ? "Link" : resource.type === "copy" ? "Copied file" : "File"} ${resource.path}`;
  }
}

export function resourceKey(resource: ManagedResource): string {
  switch (resource.kind) {
    case "startup": case "startup-app": return JSON.stringify([resource.kind, resource.name.toLowerCase()]);
    case "file": return JSON.stringify(["file", resource.path.toLowerCase()]);
    case "package": return JSON.stringify(["package", resource.source.toLowerCase(), resource.id.toLowerCase()]);
  }
}

export async function windowsStateOwner(configDir: string, host: string): Promise<string> {
  if (!host) throw new Error("A host name is required");
  return JSON.stringify([(await realpath(configDir)).toLowerCase(), host]);
}

export function windowsOwnerId(owner: string): string {
  return createHash("sha256").update(owner).digest("hex");
}

/** The config folder and host an owner records (owners from windowsStateOwner). */
export function parseWindowsOwner(owner: string): { configDir: string; host: string } | undefined {
  try {
    const value: unknown = JSON.parse(owner);
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
      return { configDir: value[0], host: value[1] };
    }
  } catch { /* an owner in another form */ }
  return undefined;
}

/**
 * The owner a moved checkout left behind: recorded for the same host, from a
 * folder that no longer holds a Winix config. Only an unambiguous match counts;
 * several candidates, or an old folder that still holds a config, need an
 * explicit `winix state migrate-owner`.
 */
export function findMovedWindowsOwner(
  owners: Iterable<string>, target: string, holdsConfig: (directory: string) => boolean = holdsWinixConfig,
): string | undefined {
  const current = parseWindowsOwner(target);
  if (!current) return undefined;
  const candidates = [...new Set(owners)].filter((owner) => {
    const recorded = owner === target ? undefined : parseWindowsOwner(owner);
    return recorded !== undefined && recorded.host.toLowerCase() === current.host.toLowerCase() &&
      recorded.configDir !== current.configDir && !holdsConfig(recorded.configDir);
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

function recordedOwners(state: AppliedState): Set<string> {
  return new Set(Object.values(state.entries).flatMap((entry) => entry.owners));
}

/** Moves every requirement of `previous` to `target`; returns the keys it touched. */
function transferOwner(state: AppliedState, previous: string, target: string): string[] {
  const keys: string[] = [];
  for (const [key, entry] of Object.entries(state.entries)) {
    if (!entry.owners.includes(previous)) continue;
    keys.push(key);
    entry.owners = [...new Set(entry.owners.map((owner) => owner === previous ? target : owner))];
  }
  return keys;
}

function describeOwner(owner: string): string {
  const parsed = parseWindowsOwner(owner);
  return parsed ? `${parsed.configDir} (host ${parsed.host})` : owner;
}

export async function listWindowsOwners(path: string): Promise<{ id: string; owner: string; resources: number }[]> {
  const state = await loadState(path);
  const counts = new Map<string, number>();
  for (const entry of Object.values(state.entries)) {
    for (const owner of new Set(entry.owners)) counts.set(owner, (counts.get(owner) ?? 0) + 1);
  }
  return [...counts].sort(([left], [right]) => left.localeCompare(right))
    .map(([owner, resources]) => ({ id: windowsOwnerId(owner), owner, resources }));
}

/**
 * `winix state migrate-owner [<id>|<old config folder>]`: moves a recorded
 * owner's requirements to this checkout and host. Without `from`, it takes the
 * owner a moved checkout left behind (see findMovedWindowsOwner).
 */
export async function migrateWindowsOwner(
  path: string, from: string | undefined, target: string, opts: { dry: boolean; yes?: boolean },
  report: (message: string) => void = console.log,
): Promise<void> {
  if (!target) throw new Error("A target owner is required");
  if (!opts.dry && !opts.yes) {
    throw new Error("Owner migration changes applied-state requirements. Preview with --dry, then confirm with --yes. No resources will be deleted.");
  }
  await withWindowsStateLock(path, opts.dry, async () => {
    const state = await loadState(path);
    const owners = recordedOwners(state);
    let matches: string[];
    if (from === undefined) {
      const moved = findMovedWindowsOwner(owners, target);
      if (!moved) {
        throw new Error("No moved checkout found for this host. Run winix state owners and pass the old owner's id or config folder.");
      }
      matches = [moved];
    } else if (/^[a-f0-9]{64}$/i.test(from)) {
      matches = [...owners].filter((owner) => windowsOwnerId(owner) === from.toLowerCase());
    } else {
      const folder = resolve(from).toLowerCase();
      const host = parseWindowsOwner(target)?.host.toLowerCase();
      const inFolder = [...owners].filter((owner) => parseWindowsOwner(owner)?.configDir === folder);
      // A folder recorded for several hosts: the one matching this host.
      matches = inFolder.length > 1 ? inFolder.filter((owner) => parseWindowsOwner(owner)?.host.toLowerCase() === host) : inFolder;
    }
    if (matches.length !== 1) throw new Error("Recorded owner not found or ambiguous; run winix state owners");
    const previous = matches[0];
    if (previous === target) throw new Error("The recorded owner already matches this checkout and host");
    report(`${opts.dry ? "Would migrate" : "Migrating"} owner ${describeOwner(previous)} -> ${describeOwner(target)}`);
    for (const key of transferOwner(state, previous, target)) report(`  ${key}`);
    if (!opts.dry) await saveState(path, state);
    report("No installed resources changed. Ownership, snapshots and shared requirements are preserved; the next switch still checks drift and confirms removals.");
  });
}

export function managedWindowsResources(host: EvaluatedHost): ManagedResource[] {
  const windows = host.windows as WindowsOptions;
  const resources: ManagedResource[] = Object.values(windows.packages ?? {}).map(
    (pkg) => ({ kind: "package", id: pkg.id, source: pkg.source })
  );
  for (const resource of windows.dsc ?? []) {
    if (resource.winix?.kind === "startup" || resource.winix?.kind === "startup-app") {
      resources.push({ kind: resource.winix.kind, name: resource.winix.name });
    }
  }
  const keys = new Set<string>();
  for (const resource of resources) {
    const key = resourceKey(resource);
    if (keys.has(key)) throw new Error(`Duplicate managed Windows resource: ${key}`);
    keys.add(key);
  }
  return resources;
}

/** A windows.file.* declaration that switch tracks. */
export interface ManagedWindowsFile {
  resource: Extract<ManagedResource, { kind: "file" }>;
  /** What it declares (type, source, content, encoding), compared across owners. */
  definition: string;
  /**
   * The fingerprint of the file exactly as declared: a link to its source inside
   * this checkout, a text file with its content, or a copy of its source file.
   * Found like that with no record (made before Winix tracked files), it is
   * recorded as created by Winix (a one-time takeover).
   */
  takeover?: string;
}

/**
 * The files and links switch tracks for removal: windows.file.text, symlink
 * and copy, expanded on this machine. Not tracked (and never removed): elevated
 * files, recursive links, copies of a directory and ~/.wslconfig; their keys
 * are `retained`, so a record from before they changed is kept, not removed.
 */
export async function managedWindowsFiles(
  host: EvaluatedHost, configDir: string, resolveFiles: (files: WindowsFileQuery[]) => Promise<ResolvedWindowsFile[]>,
): Promise<{ files: ManagedWindowsFile[]; retained: Set<string> }> {
  const declared = ((host.windows as WindowsOptions).dsc ?? []).flatMap((resource) =>
    resource.winix?.kind === "file" && resource.winix.action !== "remove" ? [{ resource, file: resource.winix }] : []);
  const files: ManagedWindowsFile[] = [];
  const retained = new Set<string>();
  if (declared.length === 0) return { files, retained };
  const queries = declared.map(({ file }) => ({
    target: file.target,
    source: file.source === undefined ? undefined : resolveWindowsSource(file.source, configDir, windowsSourcePath),
    ...(file.action === "copy" ? { hashSource: true } : {}),
  }));
  const resolved = await resolveFiles(queries);
  if (resolved.length !== queries.length) throw new Error("Windows file paths could not be resolved");
  const folders = [...new Set([win32.resolve(configDir), win32.resolve(await realpath(configDir))])];
  const definitions = new Map<string, string>();
  for (const [index, { resource, file }] of declared.entries()) {
    const { path, source, sourceIsDirectory, sourceHash } = resolved[index];
    if (!path) continue;
    const type = file.action as WindowsFileType;
    const managed: ManagedWindowsFile = {
      resource: { kind: "file", path, type },
      definition: JSON.stringify({
        type, source: queries[index].source, content: file.content,
        encoding: type === "text" ? file.encoding : undefined, recursive: file.recursive || undefined,
      }),
    };
    const key = resourceKey(managed.resource);
    const previous = definitions.get(key);
    if (previous !== undefined) {
      if (previous !== managed.definition) throw new Error(`Conflicting windows.file declarations for ${path}`);
      continue;
    }
    definitions.set(key, managed.definition);
    if (resource.elevated || file.wslConfig || (type === "symlink" && file.recursive) ||
        (type === "copy" && sourceIsDirectory)) {
      retained.add(key);
      continue;
    }
    if (type === "symlink" && source && folders.some((folder) => inside(folder, source))) {
      managed.takeover = fileFingerprint(`link:${source}`)!.fingerprint;
    } else if (type === "text") {
      const bytes = textBytes(file.content ?? "", file.encoding);
      if (bytes) managed.takeover = fileFingerprint(`file:${createHash("sha256").update(bytes).digest("hex")}`)!.fingerprint;
    } else if (type === "copy" && sourceHash) {
      managed.takeover = fileFingerprint(`file:${sourceHash}`)!.fingerprint;
    }
    files.push(managed);
  }
  return { files, retained };
}

/**
 * The bytes windows.file.text writes (Get-WinixTextBytes). ASCII with other
 * characters is left out (undefined): .NET's replacement is not reproduced here.
 */
export function textBytes(content: string, encoding: "utf8" | "utf8bom" | "ascii"): Buffer | undefined {
  if (encoding === "ascii") return /^[\x00-\x7f]*$/.test(content) ? Buffer.from(content, "ascii") : undefined;
  const utf8 = Buffer.from(content, "utf8");
  return encoding === "utf8bom" ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8]) : utf8;
}

function inside(folder: string, path: string): boolean {
  if (!win32.isAbsolute(path)) return false;
  const relative = win32.relative(folder, path);
  return relative === "" || (!relative.startsWith("..") && !win32.isAbsolute(relative));
}

/**
 * A file's snapshot from what is at its path: "" (nothing), "link:<target>",
 * "file:<sha256 of its content>" or "dir:" (a real directory). Link targets
 * compare case-insensitively, as Winix's link check does.
 */
export function fileFingerprint(descriptor: string): { fingerprint: string } | null {
  if (descriptor === "") return null;
  const match = /^(link|file|dir):(.*)$/s.exec(descriptor);
  if (!match || (match[1] === "file" && !/^[a-f0-9]{64}$/.test(match[2])) || (match[1] === "link" && !match[2])) {
    throw new Error(`Invalid file state: ${JSON.stringify(descriptor)}`);
  }
  const value = match[1] === "link" ? match[2].toLowerCase() : match[2];
  return { fingerprint: createHash("sha256").update(`${match[1]}\0${value}`).digest("hex") };
}

/** A path from `winix state forget file <path>`: %VARIABLES% expanded, made absolute. */
export function windowsFilePath(path: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = path.replace(/%([^%]+)%/g, (whole, name: string) => {
    const match = Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase());
    return match === undefined ? whole : env[match] ?? whole;
  });
  if (!/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(expanded)) throw new Error(`Not an absolute Windows path: ${path}`);
  return win32.resolve(expanded);
}

function sameSnapshot(a: ResourceSnapshot, b: ResourceSnapshot): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A version: "any" package counts as unchanged while it stays installed. */
function sameIgnoringAnyVersion(entry: Entry, current: ResourceSnapshot): boolean {
  if (sameSnapshot(current, entry.snapshot)) return true;
  return entry.packageAnyVersion === true && current !== null && "version" in current &&
    entry.snapshot !== null && "version" in entry.snapshot;
}

function comparePackageSnapshots(
  id: string, current: { version: string }, previous: { version: string },
): number | undefined {
  if (!isComparableWindowsPackageVersion(current.version) || !isComparableWindowsPackageVersion(previous.version)) return undefined;
  return compareWindowsPackageVersions(id, current.version, previous.version);
}

function assertRemovablePackageVersion(id: string, version: string): void {
  if (!isComparableWindowsPackageVersion(version)) {
    throw new Error(`Refusing automatic removal of ${id}: installed version was reported as non-comparable (${JSON.stringify(version)}). ` +
      `Uninstall it manually, or keep it installed and release Winix ownership with \`winix state forget package <source> ${id}\`.`);
  }
}

function validResource(value: unknown): value is ManagedResource {
  if (!value || typeof value !== "object") return false;
  if ("kind" in value && (value.kind === "startup" || value.kind === "startup-app")) {
    return "name" in value && typeof value.name === "string" && value.name.length > 0 &&
      !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(value.name) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value.name);
  }
  if ("kind" in value && value.kind === "file") {
    return "path" in value && typeof value.path === "string" && /^(?:[a-z]:\\|\\\\[^\\])/i.test(value.path) &&
      !/[\x00-\x1f]/.test(value.path) &&
      (!("type" in value) || value.type === undefined || value.type === "text" || value.type === "symlink" || value.type === "copy");
  }
  return "kind" in value && value.kind === "package" &&
    "id" in value && typeof value.id === "string" && value.id.length > 0 &&
    "source" in value && (value.source === "winget" || value.source === "msstore");
}

export function parseAppliedState(text: string): AppliedState {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1 ||
      !("entries" in value) || !value.entries || typeof value.entries !== "object" || Array.isArray(value.entries)) {
    throw new Error("Invalid Windows applied-state inventory; refusing reconciliation");
  }
  for (const [key, entry] of Object.entries(value.entries)) {
    if (!entry || typeof entry !== "object" || !validResource(entry.resource) ||
        key !== resourceKey(entry.resource) || typeof entry.owned !== "boolean" ||
        typeof entry.definition !== "string" ||
        !Array.isArray(entry.owners) || !entry.owners.every((owner: unknown) => typeof owner === "string") ||
        (entry.packageExact !== undefined && typeof entry.packageExact !== "boolean") ||
        !(entry.snapshot === null || (entry.resource.kind !== "package"
          ? typeof entry.snapshot?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(entry.snapshot.fingerprint)
          : typeof entry.snapshot?.version === "string" && entry.snapshot.version.length > 0))) {
      throw new Error(`Invalid Windows applied-state entry: ${key}; refusing reconciliation`);
    }
  }
  return value as AppliedState;
}

async function loadState(path: string): Promise<AppliedState> {
  try {
    return parseAppliedState(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { version: 1, entries: {} };
    }
    throw error;
  }
}

async function saveState(path: string, state: AppliedState): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const LOCK_OWNER = "owner.json";

interface LockOwner {
  pid: number;
  startedAt: string;
}

/** Whether a process with this id exists (signal 0 only checks). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
  try {
    const owner = JSON.parse(await readFile(join(lockPath, LOCK_OWNER), "utf8")) as Partial<LockOwner>;
    return Number.isInteger(owner.pid) && typeof owner.startedAt === "string" ? owner as LockOwner : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Hold the applied-state lock (a directory, created atomically) while `action`
 * runs. The lock records its process; a lock whose process has exited was left
 * by an interrupted activation and is removed. The state file itself is only
 * ever replaced atomically, so an interrupted activation leaves it consistent.
 */
export async function withWindowsStateLock<T>(
  path: string, dry: boolean, action: () => Promise<T>, alive: (pid: number) => boolean = processAlive,
): Promise<T> {
  const lockPath = `${path}.lock`;
  if (!dry) {
    await mkdir(dirname(path), { recursive: true });
    const acquire = async () => {
      await mkdir(lockPath);
      const owner: LockOwner = { pid: process.pid, startedAt: new Date().toISOString() };
      await writeFile(join(lockPath, LOCK_OWNER), JSON.stringify(owner) + "\n");
    };
    try {
      await acquire();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = await readLockOwner(lockPath);
      if (!owner) {
        throw new Error(`Cannot lock Windows applied state at ${lockPath}: another activation may be running. ` +
          "If none is (no winix, winget or dsc process), it is left over from an interrupted activation " +
          "and safe to delete; the applied-state file is always written atomically.", { cause: error });
      }
      if (owner.pid !== process.pid && alive(owner.pid)) {
        throw new Error(`Cannot lock Windows applied state: another activation is running ` +
          `(process ${owner.pid}, started ${owner.startedAt}). Wait for it to finish.`, { cause: error });
      }
      console.warn(`Removing a stale Windows applied-state lock from an interrupted activation ` +
        `(process ${owner.pid}, started ${owner.startedAt}, no longer running).`);
      await rm(lockPath, { recursive: true, force: true });
      try {
        await acquire();
      } catch (retry) {
        throw new Error(`Cannot lock Windows applied state at ${lockPath}: another activation took the lock.`, { cause: retry });
      }
    }
  }
  try {
    return await action();
  } finally {
    if (!dry) await rm(lockPath, { recursive: true });
  }
}

export async function forgetWindowsResource(
  path: string, resource: ManagedResource, dry: boolean
): Promise<void> {
  if (!validResource(resource)) throw new Error("Invalid resource identity");
  await withWindowsStateLock(path, dry, async () => {
    const state = await loadState(path);
    const key = resourceKey(resource);
    const entry = state.entries[key];
    if (!entry) throw new Error(`No recorded resource: ${key}`);
    if (!dry) {
      // Keep other owners' requirements; release deletion rights only.
      entry.owned = false;
      await saveState(path, state);
    }
    console.log(`${dry ? "Would release" : "Released"} Winix removal ownership: ${key}. No resource was deleted.`);
  });
}

export async function confirmWindowsRemovals(yes = false, count = 1): Promise<void> {
  if (yes) return;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Switch requires removal confirmation. Preview with switch --dry, then use --yes for noninteractive execution.");
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  prompt.once("close", () => controller.abort());
  prompt.once("SIGINT", () => controller.abort());
  try {
    const started = Date.now();
    const answer = await prompt.question(
      `Remove ${count === 1 ? "the item" : `the ${count} items`} marked "- remove" and continue? [y/N] `, { signal: controller.signal },
    ).finally(() => { promptTime.waited += Date.now() - started; });
    if (!/^(y|yes)$/i.test(answer.trim())) {
      throw new Error("Switch cancelled. No activation or removal was performed.");
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Switch cancelled. No activation or removal was performed.", { cause: error });
    }
    throw error;
  } finally {
    prompt.close();
  }
}

/**
 * Asks whether this checkout takes over the resources a moved checkout
 * recorded. Yes by default; without a terminal (and no --yes) it declines, so
 * an unattended switch never changes ownership on its own.
 */
export async function confirmOwnerTakeover(yes = false, count = 1): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  prompt.once("close", () => controller.abort());
  prompt.once("SIGINT", () => controller.abort());
  try {
    const started = Date.now();
    const answer = await prompt.question(
      `Take over ${count === 1 ? "its resource" : `its ${count} resources`} for this checkout? [Y/n] `, { signal: controller.signal },
    ).finally(() => { promptTime.waited += Date.now() - started; });
    return !/^(n|no)$/i.test(answer.trim());
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("Switch cancelled. No activation or removal was performed.", { cause: error });
    }
    throw error;
  } finally {
    prompt.close();
  }
}

/**
 * A checkout that moved (or whose config moved inside the repository) records
 * a new owner. When the old owner is unambiguous, this switch takes over its
 * requirements, so drift checks and removals keep working. Dry runs only show it.
 */
async function takeOverMovedOwner(
  state: AppliedState, opts: ReconcileOptions, report: (message: string) => void,
): Promise<void> {
  const moved = findMovedWindowsOwner(recordedOwners(state), opts.owner, opts.holdsConfig);
  if (!moved) return;
  const count = Object.values(state.entries).filter((entry) => entry.owners.includes(moved)).length;
  const from = parseWindowsOwner(moved)!.configDir;
  const to = parseWindowsOwner(opts.owner)!.configDir;
  report(`This config moved: ${from} -> ${to} (${count} recorded resource${count === 1 ? "" : "s"}).`);
  if (opts.dry) {
    report("  switch takes them over for this checkout (asks first; --yes accepts).");
  } else if (!(await confirmOwnerTakeover(opts.yes, count))) {
    report("  Not taken over" + (process.stdin.isTTY ? "" : " without a terminal") +
      "; rerun with --yes or run winix state migrate-owner --yes.");
    return;
  }
  transferOwner(state, moved, opts.owner);
  if (!opts.dry) await saveState(opts.statePath, state);
}

/**
 * One user/machine inventory, serialized across workspaces. Ownership is granted
 * only after successful activation and never inferred from version locks.
 */
export async function reconcileWindows(opts: ReconcileOptions): Promise<ReadonlyMap<string, ResourceSnapshot> | undefined> {
  const report = opts.report ?? console.log;
  const desired = new Map(opts.desired.map((resource) => [resourceKey(resource), resource]));
  if (desired.size !== opts.desired.length) throw new Error("Duplicate managed Windows resources");
  const reconcile = async (): Promise<ReadonlyMap<string, ResourceSnapshot> | undefined> => {
    const state = await loadState(opts.statePath);
    await takeOverMovedOwner(state, opts, report);
    const known = opts.knownSnapshots ?? new Map<string, ResourceSnapshot>();
    const inventory = new Map([...known, ...await inspectResources(
      opts.adapter, [...desired.values()].filter((resource) => !known.has(resourceKey(resource))),
    )]);
    const before = new Map<string, ResourceSnapshot>();
    for (const [key, resource] of desired) {
      const current = inventory.get(key) ?? null;
      before.set(key, current);
      const entry = state.entries[key];
      const requirement = resource.kind === "package" ? opts.packageRequirements?.[key] : undefined;
      const anyVersion = resource.kind === "package" && opts.anyVersionPackages?.has(key) === true;
      if (requirement && current && "version" in current) {
        effectiveWindowsPackageVersion(resource.kind === "package" ? resource.id : key, requirement, current.version);
      }
      const sharedWith = entry?.owners.filter((owner) => owner !== opts.owner) ?? [];
      if (sharedWith.length > 0 && entry &&
          ((anyVersion && entry.packageExact !== undefined) || (!anyVersion && entry.packageAnyVersion === true))) {
        throw new Error(`Conflicting package update policies across workspace/hosts: ${key}. ` +
          'Declare version: "any" in every host that shares it, or in none.');
      }
      if (typeof opts.definitions[key] !== "string") throw new Error(`Missing resource definition: ${key}`);
      if (entry?.owners.some((owner) => owner !== opts.owner) && entry.definition !== opts.definitions[key]) {
        throw new Error(`Conflicting declaration for resource required by another workspace/host: ${key}. ` +
          "Run winix state owners; after a checkout move or host rename, preview winix state migrate-owner [<id>|<old config folder>] --host <name> --dry.");
      }
      if (requirement && entry?.owners.some((owner) => owner !== opts.owner)) {
        if (entry.packageExact !== undefined && entry.packageExact !== requirement.exact) {
          throw new Error(`Conflicting exact/minimum package policies across workspace/hosts: ${key}`);
        }
        if (!sameSnapshot(current, entry.snapshot) && entry.packageExact !== false) {
          throw new Error(`Package changed while required by another exact or legacy workspace/host: ${key}`);
        }
      }
      // A still-declared file that changed is rewritten by activation (a differing
      // one is moved to .bak first); only its removal needs it unchanged.
      if (entry?.owned && resource.kind !== "file" && current !== null && !sameSnapshot(current, entry.snapshot)) {
        if (anyVersion && "version" in current && entry.snapshot && "version" in entry.snapshot) {
          report(`Keeping package (version: any): ${key} ${current.version}`);
          continue;
        }
        if (resource.kind === "package" && requirement && !requirement.exact && "version" in current &&
            entry.snapshot && "version" in entry.snapshot) {
          const change = comparePackageSnapshots(resource.id, current, entry.snapshot);
          if (change === undefined) {
            report(`Skipping version drift check for ${key}: non-comparable version (${current.version} vs ${entry.snapshot.version})`);
            continue;
          }
          if (change > 0) {
            report(`Keeping externally upgraded package: ${key} ${current.version}`);
            continue;
          }
        }
        throw new Error(`Managed resource changed outside Winix: ${key}. Restore it or explicitly resolve ownership before activation.`);
      }
    }
    const removals: [string, Entry, ResourceSnapshot][] = [];
    const untouched: ManagedResource[] = [];
    const candidates: [string, Entry][] = [];
    for (const [key, entry] of Object.entries(state.entries)) {
      if (!entry.owners.includes(opts.owner) && entry.owners.length > 0) continue;
      if (desired.has(key) || opts.retained?.has(key)) continue;
      const others = entry.owners.filter((owner) => owner !== opts.owner);
      if (others.length > 0) continue;
      candidates.push([key, entry]);
    }
    const removable = await inspectResources(
      opts.adapter, candidates.filter(([, entry]) => entry.owned).map(([, entry]) => entry.resource),
    );
    for (const [key, entry] of candidates) {
      if (!entry.owned) {
        untouched.push(entry.resource);
        if (!opts.preview) report(`Leaving externally owned resource untouched: ${key}`);
        continue;
      }
      const current = removable.get(key) ?? null;
      if (entry.resource.kind === "package" && current && "version" in current) {
        assertRemovablePackageVersion(entry.resource.id, current.version);
      }
      if (current !== null && !sameIgnoringAnyVersion(entry, current)) {
        throw new Error(`Refusing to remove externally modified resource: ${key}. Resolve ownership explicitly.`);
      }
      if (!opts.preview) report(`${current === null ? "Already absent" : opts.dry ? "Would remove" : "Planned removal"}: ${key}`);
      removals.push([key, entry, current]);
    }
    opts.preview?.({
      removals: removals.map(([, entry, current]) => ({ resource: entry.resource, present: current !== null })),
      untouched,
    });
    if (opts.dry) {
      await opts.activate();
      return undefined;
    }
    const present = removals.filter(([, , current]) => current !== null);
    if (present.length > 0) {
      if (!opts.preview && present.some(([, entry]) => entry.resource.kind === "package")) {
        report("Package uninstallers may remove application data.");
      }
      await confirmWindowsRemovals(opts.yes, present.length);
    }
    const outcome = await opts.activate();
    // Capture all desired outcomes before committing any new ownership.
    const after = new Map<string, ResourceSnapshot>();
    const verify = async () => {
      const activated = outcome?.changed === false ? before
        : await inspectResources(opts.adapter, [...desired.values()]);
      for (const [key, resource] of desired) {
        const current = activated.get(key) ?? null;
        if (current === null) throw new Error(`Activation succeeded but managed resource is missing: ${key}`);
        const entry = state.entries[key];
        const requirement = resource.kind === "package" ? opts.packageRequirements?.[key] : undefined;
        if (resource.kind === "package" && requirement) {
          if (!("version" in current)) {
            throw new Error(`Activation did not satisfy package version requirement: ${key}`);
          }
          const initial = before.get(key);
          if (requirement.exact) {
            effectiveWindowsPackageVersion(resource.id, requirement, current.version);
          } else if (outcome?.deferred?.has(key) && !isComparableWindowsPackageVersion(current.version)) {
            throw new Error(`Activation did not satisfy package version requirement: ${key}`);
          } else if (isComparableWindowsPackageVersion(current.version) &&
                     compareWindowsPackageVersions(resource.id, current.version, requirement.version) < 0) {
            if (!outcome?.deferred?.has(key) || !initial || !("version" in initial) || initial.version !== current.version) {
              throw new Error(`Activation did not satisfy package version requirement: ${key}`);
            }
            // Record only the observed version, keeping the usual ownership and shared-host checks.
            opts.onPending?.(key);
          }
          if (!requirement.exact && initial && "version" in initial &&
              (comparePackageSnapshots(resource.id, current, initial) ?? 0) < 0) {
            throw new Error(`Activation unexpectedly downgraded package: ${key}`);
          }
        }
        const anyVersion = resource.kind === "package" && opts.anyVersionPackages?.has(key) === true;
        if (!anyVersion && entry && entry.owners.some((owner) => owner !== opts.owner) && !sameSnapshot(current, entry.snapshot)) {
          const change = resource.kind === "package" && requirement && !requirement.exact &&
            entry.packageExact === false && "version" in current && entry.snapshot && "version" in entry.snapshot
            ? comparePackageSnapshots(resource.id, current, entry.snapshot) : 0;
          if (change !== undefined && change <= 0) {
            throw new Error(`Activation changed a resource required by another workspace/host: ${key}`);
          }
        }
        after.set(key, current);
      }
    };
    if (outcome?.changed !== false && opts.verify) await opts.verify(verify);
    else await verify();
    for (const [key, entry] of Object.entries(state.entries)) {
      if (opts.retained?.has(key)) continue;
      entry.owners = entry.owners.filter((owner) => owner !== opts.owner);
    }
    for (const [key, resource] of desired) {
      const previous = state.entries[key];
      const initial = before.get(key) ?? null;
      const current = after.get(key)!;
      // Already in place with no record: owned only through the caller's takeover.
      const claimed = previous === undefined && initial !== null && opts.takeover?.(resource, initial) === true;
      if (claimed) report(`Recorded ${managedResourceLabel(resource)} as created by Winix (already exactly as declared, from before Winix tracked files).`);
      state.entries[key] = {
        resource,
        owners: [...(previous?.owners ?? []), opts.owner],
        // A shortcut or file that activation replaced is Winix's now (a replaced file's original is in .bak).
        owned: previous?.owned === true || initial === null || claimed ||
          (resource.kind !== "package" && !sameSnapshot(initial, current)),
        snapshot: current,
        definition: opts.definitions[key],
        ...(resource.kind === "package" && opts.anyVersionPackages?.has(key)
          ? { packageAnyVersion: true as const }
          : resource.kind === "package" && opts.packageRequirements?.[key]
          ? { packageExact: opts.packageRequirements[key].exact }
          : previous?.packageExact === undefined ? {} : { packageExact: previous.packageExact }),
      };
    }
    await saveState(opts.statePath, state);
    for (const [key, entry, observed] of removals) {
      // Recheck immediately before a destructive operation, not just at plan time.
      const current = await opts.adapter.inspect(entry.resource);
      // Gone since (windows.file.remove, say): nothing to remove, only the record to drop.
      if (current !== null && !sameSnapshot(current, observed)) throw new Error(`Resource changed after removal planning: ${key}`);
      if (current !== null) {
        await opts.adapter.remove(entry.resource, current);
        if (await opts.adapter.inspect(entry.resource) !== null) throw new Error(`Resource still exists after removal: ${key}`);
      }
      delete state.entries[key];
      await saveState(opts.statePath, state);
      report(opts.preview ? `  ✓ removed ${managedResourceLabel(entry.resource)}` : `Removed: ${key}`);
    }
    for (const [key, entry] of Object.entries(state.entries)) {
      if (!entry.owned && entry.owners.length === 0) delete state.entries[key];
    }
    await saveState(opts.statePath, state);
    return after;
  };
  if (opts.lockHeld) return reconcile();
  let result: ReadonlyMap<string, ResourceSnapshot> | undefined;
  await withWindowsStateLock(opts.statePath, opts.dry, async () => { result = await reconcile(); });
  return result;
}

function powershell(script: string): string {
  return execFileSync("pwsh", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ErrorActionPreference = 'Stop'\n" + script, "utf16le").toString("base64"),
  ], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 60000 }).trim();
}

/** Like powershell(), without blocking the event loop. */
async function powershellAsync(script: string, timeout = 60000): Promise<string> {
  return (await captureCommand("pwsh", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from("$ErrorActionPreference = 'Stop'\n" + script, "utf16le").toString("base64"),
  ], { timeout })).trim();
}

function startupPathScript(name: string): string {
  return `$root = [Environment]::GetFolderPath('Startup')
if (-not $root) { throw 'Windows Startup folder is unavailable' }
$path = Join-Path $root ${powerShellLiteral(name + ".lnk")}`;
}

type PackageResource = Extract<ManagedResource, { kind: "package" }>;
type StartupResource = Extract<ManagedResource, { kind: "startup" }>;
type StartupAppResource = Extract<ManagedResource, { kind: "startup-app" }>;
type FileResource = Extract<ManagedResource, { kind: "file" }>;

/** What is at a path, without following a link (see fileFingerprint). */
const FILE_DESCRIPTOR_FUNCTION = `function Get-WinixFileDescriptor([string]$Path) {
  $info = [IO.FileInfo]::new($Path)
  if ([int]$info.Attributes -eq -1) { return '' }
  if ($null -ne $info.LinkTarget) { return 'link:' + $info.LinkTarget }
  if ($info.Attributes.HasFlag([IO.FileAttributes]::Directory)) { return 'dir:' }
  return 'file:' + (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}`;

/** Descriptors of several paths in one PowerShell process. */
async function fileDescriptors(paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const output = await powershellAsync(`${FILE_DESCRIPTOR_FUNCTION}
$result = @(foreach ($path in @(${paths.map(powerShellLiteral).join(", ")})) { Get-WinixFileDescriptor $path })
ConvertTo-Json -InputObject $result -Compress`);
  const parsed: unknown = JSON.parse(output);
  const descriptors = Array.isArray(parsed) ? parsed : [parsed];
  if (descriptors.length !== paths.length || !descriptors.every((value) => typeof value === "string")) {
    throw new Error("Invalid file inventory");
  }
  return descriptors as string[];
}

async function fileStates(resources: FileResource[]): Promise<ResourceSnapshot[]> {
  return (await fileDescriptors(resources.map((resource) => resource.path))).map(fileFingerprint);
}

/**
 * Expands windows.file.* targets and sources the way the generated scripts do
 * (known folders, %VARIABLES%), in one PowerShell process.
 */
export async function resolveWindowsFiles(files: WindowsFileQuery[]): Promise<ResolvedWindowsFile[]> {
  if (files.length === 0) return [];
  const entries = files.map((file) => `  & { Resolve-WinixManagedFile (${filePathExpression(file.target)}) ${
    file.source === undefined ? "$null" : `(${filePathExpression(file.source)})`} ${file.hashSource ? "$true" : "$false"} }`);
  const output = await powershellAsync(`${filePathPrelude().join("\n")}
function Resolve-WinixManagedFile([string]$Target, $Source, [bool]$HashSource) {
  $path = $null
  if ([IO.Path]::IsPathFullyQualified($Target)) { $path = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Target)) }
  $directory = ($null -ne $Source) -and (Test-Path -LiteralPath $Source -PathType Container)
  $hash = $null
  if ($HashSource -and $null -ne $Source -and (Test-Path -LiteralPath $Source -PathType Leaf)) {
    $hash = (Get-FileHash -LiteralPath $Source -Algorithm SHA256).Hash.ToLowerInvariant()
  }
  [ordered]@{ path = $path; source = $Source; sourceIsDirectory = [bool]$directory; sourceHash = $hash }
}
$result = @(
${entries.join("\n")}
)
ConvertTo-Json -InputObject $result -Compress -Depth 3`);
  const parsed: unknown = JSON.parse(output);
  const resolved = Array.isArray(parsed) ? parsed : [parsed];
  if (resolved.length !== files.length) throw new Error("Invalid file path resolution");
  return resolved.map((value) => {
    const { path, source, sourceIsDirectory, sourceHash } = (value ?? {}) as Record<string, unknown>;
    if ((path !== null && typeof path !== "string") || (source !== null && source !== undefined && typeof source !== "string") ||
        typeof sourceIsDirectory !== "boolean" ||
        (sourceHash !== null && sourceHash !== undefined && !(typeof sourceHash === "string" && /^[a-f0-9]{64}$/.test(sourceHash)))) {
      throw new Error("Invalid file path resolution");
    }
    return {
      path: path || null, source: typeof source === "string" ? source : undefined, sourceIsDirectory,
      ...(typeof sourceHash === "string" ? { sourceHash } : {}),
    };
  });
}

/**
 * Deletes a file, or a link (never its target), if it still is what was
 * observed. A real directory is never deleted.
 */
async function removeFile(resource: FileResource, snapshot: NonNullable<ResourceSnapshot>): Promise<void> {
  if (!("fingerprint" in snapshot)) throw new Error("Missing file fingerprint for removal");
  const [descriptor] = await fileDescriptors([resource.path]);
  if (descriptor.startsWith("dir:")) throw new Error(`Refusing to remove real directory: ${resource.path}`);
  if (fileFingerprint(descriptor)?.fingerprint !== snapshot.fingerprint) {
    throw new Error(`File changed before removal: ${resource.path}`);
  }
  await powershellAsync(`${FILE_DESCRIPTOR_FUNCTION}
$path = ${powerShellLiteral(resource.path)}
$actual = Get-WinixFileDescriptor $path
if ($actual -cne ${powerShellLiteral(descriptor)}) { throw "File changed before removal: $path" }
if ($actual.StartsWith('link:')) {
  # Only the link: a directory link is removed without touching what it points to.
  if ([IO.FileInfo]::new($path).Attributes.HasFlag([IO.FileAttributes]::Directory)) { [IO.Directory]::Delete($path, $false) }
  else { [IO.File]::Delete($path) }
} elseif ($actual.StartsWith('file:')) {
  [IO.File]::Delete($path)
} else {
  throw "Refusing to remove real directory: $path"
}`);
}

const STARTUP_TASK_FOLDER = "\\Winix\\";

/**
 * Fingerprints of windows.startup.app tasks: the SHA-256 of the exported task
 * XML (stable across runs), null when the task does not exist.
 */
async function startupAppStates(resources: StartupAppResource[]): Promise<ResourceSnapshot[]> {
  if (resources.length === 0) return [];
  const names = resources.map((resource) => powerShellLiteral(resource.name)).join(", ");
  const output = await powershellAsync(`$result = @(foreach ($name in @(${names})) {
  $task = Get-ScheduledTask -TaskPath ${powerShellLiteral(STARTUP_TASK_FOLDER)} -TaskName $name -ErrorAction SilentlyContinue
  if ($null -eq $task) { '' } else {
    $xml = Export-ScheduledTask -TaskPath ${powerShellLiteral(STARTUP_TASK_FOLDER)} -TaskName $name
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($xml))).ToLowerInvariant()
  }
})
ConvertTo-Json -InputObject $result -Compress`);
  const parsed: unknown = JSON.parse(output);
  const hashes = Array.isArray(parsed) ? parsed : [parsed];
  if (hashes.length !== resources.length) throw new Error("Invalid startup task fingerprint");
  return hashes.map((hash) => {
    if (hash === "") return null;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid startup task fingerprint");
    return { fingerprint: hash };
  });
}

/** Read many packages in one `dsc config get` (one process instead of one per package). */
export async function packageStates(resources: PackageResource[]): Promise<ResourceSnapshot[]> {
  if (resources.length === 0) return [];
  const document = {
    $schema: "https://aka.ms/dsc/schemas/v3/bundled/config/document.json",
    resources: resources.map((resource, index) => ({
      name: `package ${index}`, type: "Microsoft.WinGet/Package",
      properties: { id: resource.id, source: resource.source },
    })),
  };
  const output: unknown = JSON.parse(await captureCommand("dsc", ["config", "get", "--file", "-"], {
    input: JSON.stringify(document), timeout: 60000 + resources.length * 15000,
  }));
  return parsePackageInventory(resources, output);
}

/**
 * Installed package versions from `winget export`: every installed package
 * winget correlates with a source, in one call (seconds, where a DSC get of
 * 30 packages takes most of a minute). Keyed by "<source>|<id>", lowercase.
 */
export interface WingetExport {
  /** Sources the export covered; packages of other sources are not known. */
  sources: Set<string>;
  /** Versions by "<source>|<id>". More than one means side-by-side installs. */
  versions: Map<string, string[]>;
}

export function parseWingetExport(text: string): WingetExport {
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { Sources?: unknown }).Sources)) {
    throw new Error("Invalid winget export");
  }
  const result: WingetExport = { sources: new Set(), versions: new Map() };
  for (const source of (parsed as { Sources: unknown[] }).Sources) {
    const name = (source as { SourceDetails?: { Name?: unknown } })?.SourceDetails?.Name;
    const packages = (source as { Packages?: unknown })?.Packages;
    if (typeof name !== "string" || !Array.isArray(packages)) throw new Error("Invalid winget export");
    result.sources.add(name.toLowerCase());
    for (const pkg of packages as { PackageIdentifier?: unknown; Version?: unknown }[]) {
      if (typeof pkg?.PackageIdentifier !== "string" || typeof pkg.Version !== "string" || !pkg.Version) {
        throw new Error("Invalid winget export");
      }
      const key = `${name}|${pkg.PackageIdentifier}`.toLowerCase();
      result.versions.set(key, [...(result.versions.get(key) ?? []), pkg.Version]);
    }
  }
  return result;
}

async function wingetExport(): Promise<WingetExport> {
  const directory = await mkdtemp(join(tmpdir(), "winix-inventory-"));
  try {
    const file = join(directory, "packages.json");
    try {
      await captureCommand("winget", [
        "export", "--output", file, "--include-versions",
        "--accept-source-agreements", "--disable-interactivity",
      ], { timeout: 180000 });
    } catch (error) {
      // winget exits non-zero when some installed packages are not available
      // from any source; the export file is still complete for the rest.
      if (!await readFile(file, "utf8").then(() => true, () => false)) throw error;
    }
    return parseWingetExport(await readFile(file, "utf8"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Package snapshots from one `winget export`. Packages it cannot answer for
 * (missing from the export, side-by-side versions, or a source the export did
 * not cover) are read with DSC, so an install is only ever planned on DSC's
 * word. Without a usable export, everything is read with DSC.
 */
export async function inventoryPackages(
  resources: PackageResource[],
  readExport: () => Promise<WingetExport> = wingetExport,
  readDsc: (resources: PackageResource[]) => Promise<ResourceSnapshot[]> = packageStates,
): Promise<ResourceSnapshot[]> {
  if (resources.length === 0) return [];
  let exported: WingetExport | undefined;
  try {
    exported = await readExport();
  } catch {
    exported = undefined;
  }
  const snapshots: (ResourceSnapshot | undefined)[] = resources.map((resource) => {
    const versions = exported?.versions.get(`${resource.source}|${resource.id}`.toLowerCase());
    return versions?.length === 1 ? { version: versions[0] } : undefined;
  });
  const unresolved = resources.flatMap((resource, index) => snapshots[index] === undefined ? [index] : []);
  if (unresolved.length > 0) {
    const confirmed = await readDsc(unresolved.map((index) => resources[index]));
    unresolved.forEach((index, position) => { snapshots[index] = confirmed[position]; });
  }
  return snapshots as ResourceSnapshot[];
}

/** Fingerprints of several Startup shortcuts in one PowerShell process. */
async function startupStates(resources: StartupResource[]): Promise<ResourceSnapshot[]> {
  if (resources.length === 0) return [];
  const names = resources.map((resource) => powerShellLiteral(resource.name + ".lnk")).join(", ");
  const output = await powershellAsync(`$root = [Environment]::GetFolderPath('Startup')
if (-not $root) { throw 'Windows Startup folder is unavailable' }
$result = @(foreach ($name in @(${names})) {
  $path = Join-Path $root $name
  if (Test-Path -LiteralPath $path) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Startup entry is not a file: $path" }
    (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
  } else { '' }
})
ConvertTo-Json -InputObject $result -Compress`);
  const parsed: unknown = JSON.parse(output);
  const hashes = Array.isArray(parsed) ? parsed : [parsed];
  if (hashes.length !== resources.length) throw new Error("Invalid startup fingerprint");
  return hashes.map((hash) => {
    if (hash === "") return null;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid startup fingerprint");
    return { fingerprint: hash };
  });
}

export function parsePackageInventory(resources: PackageResource[], output: unknown): ResourceSnapshot[] {
  if (!output || typeof output !== "object" || !("results" in output) || !Array.isArray(output.results)) {
    throw new Error("Invalid package inventory response");
  }
  const byName = new Map<string, unknown>();
  for (const entry of output.results as unknown[]) {
    if (entry && typeof entry === "object" && "name" in entry && typeof entry.name === "string" && "result" in entry) {
      byName.set(entry.name, entry.result);
    }
  }
  return resources.map((resource, index) => {
    const result = byName.get(`package ${index}`);
    if (result === undefined) throw new Error(`Package inventory is missing ${resource.id}`);
    return parsePackageState(resource, result);
  });
}

function parsePackageState(resource: PackageResource, result: unknown): ResourceSnapshot {
  if (!result || typeof result !== "object" || !("actualState" in result) ||
      !result.actualState || typeof result.actualState !== "object") throw new Error("Invalid package inventory response");
  const state = result.actualState;
  if (!("id" in state) || typeof state.id !== "string" ||
      state.id.toLowerCase() !== resource.id.toLowerCase() ||
      !("source" in state) || typeof state.source !== "string" ||
      state.source.toLowerCase() !== resource.source.toLowerCase()) {
    throw new Error(`Package inventory identity mismatch for ${resource.id}`);
  }
  if ("_exist" in state && state._exist === false) return null;
  if (!("_exist" in state) || state._exist !== true || !("version" in state) ||
      typeof state.version !== "string" || !state.version) {
    throw new Error(`Cannot determine installed version of ${resource.id}; refusing ownership tracking`);
  }
  return { version: state.version };
}

export const nativeWindowsStateAdapter: WindowsStateAdapter = {
  async inspectMany(resources) {
    const packages = resources.filter((resource): resource is PackageResource => resource.kind === "package");
    const startups = resources.filter((resource): resource is StartupResource => resource.kind === "startup");
    const apps = resources.filter((resource): resource is StartupAppResource => resource.kind === "startup-app");
    const files = resources.filter((resource): resource is FileResource => resource.kind === "file");
    const [packageSnapshots, startupSnapshots, appSnapshots, fileSnapshots] = await Promise.all([
      inventoryPackages(packages), startupStates(startups), startupAppStates(apps), fileStates(files),
    ]);
    const states = new Map<ManagedResource, ResourceSnapshot>([
      ...packages.map((resource, index) => [resource, packageSnapshots[index]] as const),
      ...startups.map((resource, index) => [resource, startupSnapshots[index]] as const),
      ...apps.map((resource, index) => [resource, appSnapshots[index]] as const),
      ...files.map((resource, index) => [resource, fileSnapshots[index]] as const),
    ]);
    return resources.map((resource) => states.get(resource)!);
  },
  async inspect(resource) {
    // Single checks guard destructive operations: always ask DSC directly.
    if (resource.kind === "package") return (await packageStates([resource]))[0];
    if (resource.kind === "startup-app") return (await startupAppStates([resource]))[0];
    if (resource.kind === "file") return (await fileStates([resource]))[0];
    return (await startupStates([resource]))[0];
  },
  resolveFiles: resolveWindowsFiles,
  async remove(resource, snapshot) {
    if (resource.kind === "file") {
      await removeFile(resource, snapshot);
    } else if (resource.kind === "package") {
      if (!("version" in snapshot)) throw new Error(`Missing package version for uninstall: ${resource.id}`);
      assertRemovablePackageVersion(resource.id, snapshot.version);
      await runCommand("winget", [
        "uninstall", "--id", resource.id, "--exact", "--source", resource.source,
        "--version", snapshot.version, "--silent", "--disable-interactivity",
      ]);
    } else if (resource.kind === "startup-app") {
      if (!("fingerprint" in snapshot)) throw new Error("Missing startup task fingerprint for removal");
      const current = (await startupAppStates([resource]))[0];
      if (!current || !("fingerprint" in current) || current.fingerprint !== snapshot.fingerprint) {
        throw new Error("Startup task changed before removal");
      }
      await powershellAsync(`Unregister-ScheduledTask -TaskPath ${powerShellLiteral(STARTUP_TASK_FOLDER)} -TaskName ${powerShellLiteral(resource.name)} -Confirm:$false`);
    } else {
      if (!("fingerprint" in snapshot)) throw new Error("Missing shortcut fingerprint for removal");
      await powershellAsync(`${startupPathScript(resource.name)}
if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne ${powerShellLiteral(snapshot.fingerprint)}) {
  throw 'Startup entry changed before removal'
}
Remove-Item -LiteralPath $path`);
    }
  },
};

export function windowsStatePath(): string {
  const identity: unknown = JSON.parse(powershell(`
@{
  LocalAppData = [Environment]::GetFolderPath('LocalApplicationData')
  Sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
} | ConvertTo-Json -Compress`));
  if (!identity || typeof identity !== "object" || !("LocalAppData" in identity) ||
      typeof identity.LocalAppData !== "string" || !identity.LocalAppData ||
      !("Sid" in identity) || typeof identity.Sid !== "string" || !/^S-[0-9-]+$/.test(identity.Sid)) {
    throw new Error("Cannot determine Windows user inventory location");
  }
  const scope = createHash("sha256").update(hostname() + "\0" + identity.Sid).digest("hex");
  return join(identity.LocalAppData, "Winix", `applied-${scope}.json`);
}

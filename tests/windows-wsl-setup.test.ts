import { execFileSync } from "node:child_process";
import { stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { account, evaluate, host, nixos, platforms, windows, workspace } from "../src/index.ts";
import { createWslAccountPlan } from "../src/backends/windows/wsl-setup-runtime.ts";
import { normalizeWslSetup } from "../src/helpers/windows.ts";
import { emptyWindowsLock, readWindowsLock, resolveWindowsWslRepositories, serializeWindowsLock } from "../src/backends/windows/lockfile.ts";
import { resolveWslRepository, wslRepositoryKey, wslSetupPrelude } from "../src/backends/windows/wsl-setup.ts";
import { applyWorkspace } from "../src/cli/commands/apply.ts";
import { check } from "../src/cli/commands/check.ts";
import { update } from "../src/cli/commands/update.ts";
import { pathToFileURL } from "node:url";
import * as runtime from "../src/runtime.ts";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const linuxAvailable = process.platform === "linux" || (process.platform === "win32" && (() => {
  try { execFileSync("wsl.exe", ["--", "node", "--version"], { stdio: "ignore", timeout: 15000 }); return true; }
  catch { return false; }
})());

const setup = normalizeWslSetup({
  repository: "https://github.com/example/dotfiles.git", ref: "main",
  configDirectory: "winix", host: "linux", user: "alice", checkout: "/home/alice/dotfiles",
});
const revision = "a".repeat(40);
const pin = { repository: setup.repository, ref: setup.ref!, revision, resolvedAt: "2026-11-12T00:00:00.000Z" };
function windowsHosts() {
  return evaluate(workspace({ inputs: {}, hosts: [host("desktop", platforms.windows(), ({ windows }) => {
    windows.package({ id: "Microsoft.WSL", version: "3.0.5" });
    windows.wsl();
    windows.wsl.distro("NixOS", { source: "nixos-wsl", installLocation: "C:\\WSL\\NixOS", setup });
  })] }));
}
function linuxHost() {
  const alice = account.user("alice", () => ({ admin: true, shell: "zsh", stateVersion: "25.05" }));
  return evaluate(workspace({ inputs: {}, hosts: [host("linux", platforms.nixos({ stateVersion: "25.05" }), [
    alice(), nixos.imports("inputs.nixos-wsl.nixosModules.wsl"), nixos({ wsl: { enable: true } }),
  ])] }))[0];
}

describe("WSL first-run setup declarations and locks", () => {
  it.each([
    ["linux-typo", "alice", "", 'setup.host "linux-typo" must identify exactly one NixOS host'],
    ["desktop", "alice", "", 'setup.host "desktop" must identify exactly one NixOS host'],
    ["linux", "alice", ',host("linux",platforms.nixos(),[])', 'setup.host "linux" must identify exactly one NixOS host'],
    ["linux", "missing", "", 'setup.user "missing" must name a declared normal Linux user'],
  ])("rejects invalid setup before locking packages or provisioning a distro (%s, %s)", async (target, user, extraHost, detail) => {
    const dir = await mkdtemp(join(tmpdir(), "winix-setup-target-"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("check exited"); });
    try {
      const sdk = pathToFileURL(join(process.cwd(), "src", "index.ts")).href;
      await writeFile(join(dir, "winix.config.mjs"), `
import {account,workspace,host,platforms} from ${JSON.stringify(sdk)};
export default workspace({inputs:{},hosts:[host("desktop",platforms.windows(),({windows})=>{
  windows.package({id:"Microsoft.WSL",version:"3.0.5"}); windows.wsl();
  windows.wsl.distro("NixOS",{source:"nixos-wsl",installLocation:"C:/WSL/NixOS",setup:${JSON.stringify({ ...setup, host: target, user })}});
}),host("linux",platforms.nixos(),[account.user("alice",()=>({}))()])${extraHost}]});`);
      const hint = detail.startsWith("setup.user")
        ? 'Normal users declared by "linux": alice'
        : "Available NixOS hosts: linux";
      const diagnostic = `Windows host "desktop", WSL distro "NixOS": ${detail}. ${hint}`;
      await expect(check(dir, { strict: false, escapeReport: false })).rejects.toThrow("check exited");
      expect(error).toHaveBeenCalledWith(expect.stringContaining(diagnostic));
      expect(exit).toHaveBeenCalledWith(1);
      const resolve = vi.fn();
      await expect(applyWorkspace(dir, {
        host: "desktop", dry: true, diff: false, resolveWindowsWslImage: resolve, resolveWindowsWslRepository: resolve,
      })).rejects.toThrow(diagnostic);
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      error.mockRestore(); exit.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects credentials, path escapes, unsafe refs and privileged account selection", () => {
    for (const invalid of [
      { repository: "file:///tmp/repo" }, { repository: "https://user:secret@example.com/repo" },
      { repository: "https://example.com/repo?token=secret" }, { configDirectory: "../outside" },
      { configDirectory: "C:\\repo" }, { ref: "--upload-pack=bad" }, { ref: "main..other" },
      { checkout: "/home/alice/../root" }, { checkout: "///" }, { user: "root" },
    ]) expect(() => normalizeWslSetup({ ...setup, ...invalid })).toThrow();
    expect(normalizeWslSetup({ ...setup, ref: undefined }).ref).toBe("HEAD");
  });

  it("resolves exact branches and peeled tags without accepting ambiguous names", () => {
    const git = vi.mocked(execFileSync);
    git.mockClear();
    expect(resolveWslRepository(setup.repository, revision)).toBe(revision);
    expect(git).not.toHaveBeenCalled();
    git.mockReturnValueOnce(`${revision}\trefs/heads/main\n`);
    expect(resolveWslRepository(setup.repository, "main")).toBe(revision);
    expect(git.mock.calls.at(-1)?.[1]).toEqual([
      "ls-remote", "--exit-code", "--", setup.repository, "refs/heads/main", "refs/tags/main", "refs/tags/main^{}",
    ]);
    git.mockReturnValueOnce(`${"b".repeat(40)}\trefs/tags/v1\n${revision}\trefs/tags/v1^{}\n`);
    expect(resolveWslRepository(setup.repository, "refs/tags/v1")).toBe(revision);
    git.mockReturnValueOnce(`${"b".repeat(40)}\trefs/tags/main\n${revision}\trefs/heads/main\n`);
    expect(() => resolveWslRepository(setup.repository, "main")).toThrow("Ambiguous");
    git.mockImplementationOnce(() => { throw new Error("lookup failed"); });
    expect(() => resolveWslRepository(setup.repository, "main")).toThrow("lookup failed");
  });

  it("pins and reuses commits, refreshes explicitly and preserves prior locks on failure", async () => {
    const original = emptyWindowsLock();
    const resolver = vi.fn(() => revision);
    const evaluated = windowsHosts();
    const result = resolveWindowsWslRepositories(original, [...evaluated, ...evaluated], resolver, new Date());
    const key = wslRepositoryKey(setup);
    expect(result.lock.wslRepositories?.[key].revision).toBe(revision);
    expect(original.wslRepositories).toBeUndefined();
    expect(resolveWindowsWslRepositories(result.lock, windowsHosts(), resolver, new Date(), true).changed).toBe(false);
    expect(resolver).toHaveBeenCalledTimes(1);
    const changed = resolveWindowsWslRepositories(result.lock, windowsHosts(), () => "b".repeat(40));
    expect(changed.lock.wslRepositories?.[key].revision).toBe("b".repeat(40));
    expect(() => resolveWindowsWslRepositories(result.lock, windowsHosts(), () => "invalid")).toThrow("revision");
    expect(result.lock.wslRepositories?.[key].revision).toBe(revision);
    const dir = await mkdtemp(join(tmpdir(), "winix-setup-lock-"));
    try {
      await writeFile(join(dir, "winix-windows.lock"), serializeWindowsLock(result.lock));
      expect(readWindowsLock(dir)?.wslRepositories).toEqual(result.lock.wslRepositories);
      await writeFile(join(dir, "winix-windows.lock"), JSON.stringify({
        ...result.lock, wslRepositories: { [key]: { ...pin, repository: "https://user:secret@example.com/repo" } },
      }));
      expect(() => readWindowsLock(dir)).toThrow("repository pin");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("rejects ambiguous/system accounts, inconsistent homes and missing WSL declarations", () => {
    const ambiguous = linuxHost();
    ambiguous.homeManager = {};
    ambiguous.nixos.users = { users: { alice: { isNormalUser: true }, bob: { isNormalUser: true } } };
    expect(() => createWslAccountPlan(ambiguous, { ...setup, user: undefined }, "x86_64-linux")).toThrow("ambiguous");
    for (const invalid of [{ isNormalUser: true, isSystemUser: true }, { isNormalUser: true, uid: 0 }]) {
      const evaluated = linuxHost();
      evaluated.nixos.users = { users: { alice: invalid } };
      expect(() => createWslAccountPlan(evaluated, setup, "x86_64-linux")).toThrow("system/root");
    }
    const mismatch = linuxHost();
    mismatch.homeManager.home = { username: "alice", homeDirectory: "/home/someone-else" };
    expect(() => createWslAccountPlan(mismatch, setup, "x86_64-linux")).toThrow("agree");
    const noWsl = linuxHost();
    noWsl.nixos.wsl = { enable: false };
    expect(() => createWslAccountPlan(noWsl, setup, "x86_64-linux")).toThrow("explicitly enable");
  });

  it("loads the repository's installed SDK and produces a minimal account flake", async () => {
    const dir = await mkdtemp(join(tmpdir(), "winix-account-prepare-"));
    try {
      const sdk = pathToFileURL(join(process.cwd(), "src", "index.ts")).href;
      const config = join(dir, "config");
      const installed = join(config, "node_modules", "@adrifer", "winix");
      await mkdir(installed, { recursive: true });
      await writeFile(join(installed, "package.json"), JSON.stringify({
        type: "module", exports: { ".": { types: "./index.d.ts", import: "./index.mjs" } },
      }));
      await writeFile(join(installed, "index.mjs"), `export * from ${JSON.stringify(sdk)};`);
      await writeFile(join(config, "package.json"), "{}");
      await writeFile(join(config, "flake.lock"), "{}");
      await writeFile(join(config, "winix.config.mjs"), `
import {account,host,input,nixos,platforms,workspace} from ${JSON.stringify(sdk)};
const alice=account.user("alice",()=>({admin:true,shell:"zsh",stateVersion:"25.05"}));
export default workspace({inputs:{nixosWsl:input("github:nix-community/NixOS-WSL")},hosts:[
host("linux",platforms.nixos({stateVersion:"25.05",system:${JSON.stringify(process.arch === "arm64" ? "aarch64-linux" : "x86_64-linux")}}),[
alice(),nixos.imports("inputs.nixos-wsl.nixosModules.wsl"),nixos({wsl:{enable:true}})
])]});`);
      const output = join(dir, "account");
      const runtime = pathToFileURL(join(process.cwd(), "src", "backends", "windows", "wsl-setup-runtime.ts")).href;
      const plan = execFileSync(process.execPath, ["--experimental-transform-types", "--no-warnings", "--input-type=module", "--eval", `
import {prepareWslAccount} from ${JSON.stringify(runtime)};
console.log(JSON.stringify(await prepareWslAccount(${JSON.stringify(config)},${JSON.stringify(output)},${JSON.stringify(setup)})));
`], { encoding: "utf8", timeout: 15000 });
      expect(plan).toContain('"user":"alice"');
      const module = await readFile(join(output, "hosts", "linux.nix"), "utf8");
      expect(module).toContain("experimental-features");
      expect(module).toContain('defaultUser = "alice"');
      expect(module).not.toContain("home-manager");
      expect(await readFile(join(output, "flake.lock"), "utf8")).toBe("{}");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("derives the account from Linux declarations and excludes Home Manager from the preparatory activation", () => {
    const evaluated = linuxHost();
    const result = createWslAccountPlan(evaluated, { ...setup, user: undefined }, "x86_64-linux");
    expect(result.plan).toEqual({ user: "alice", home: "/home/alice", checkout: "/home/alice/dotfiles", host: "linux" });
    expect(result.accountHost.homeManager).toEqual({});
    expect(result.accountHost.nixos).not.toHaveProperty("homeManager");
    expect(result.accountHost.nixos).toMatchObject({
      wsl: { enable: true, defaultUser: "alice" },
      users: { users: { alice: { isNormalUser: true, extraGroups: ["wheel"] } } },
      programs: { zsh: { enable: true } },
    });
    expect(() => createWslAccountPlan(evaluated, { ...setup, user: "missing" }, "x86_64-linux")).toThrow("declared");
    expect(() => createWslAccountPlan(evaluated, { ...setup, checkout: "/tmp/dotfiles" }, "x86_64-linux")).toThrow("inside");
    expect(() => createWslAccountPlan(evaluated, setup, "aarch64-linux")).toThrow("architecture");
  });

  it("generates UTF-8 stdin transport and a read-only, first-run completion probe", () => {
    const script = wslSetupPrelude(setup, pin).join("\n");
    expect(script).toContain("RedirectStandardInput = $true");
    expect(script).toContain("StandardInputEncoding = [Text.UTF8Encoding]::new($false)");
    expect(script).toContain("exit 3");
    expect(script).toContain("getent passwd");
    expect(script).not.toContain("--shutdown");
    expect(script).not.toContain("--unregister");
    expect(() => wslSetupPrelude(setup, { ...pin, revision: "invalid" })).toThrow("pin");
  });

  it.skipIf(!linuxAvailable)("emits valid Bash for both probe and setup, with no mutation during an incomplete probe", () => {
    const script = wslSetupPrelude(setup, pin).join("\n");
    const encoded = /\$script = if \(\$TestOnly\) \{ '((?:[^']|'')*)' \} else \{ '((?:[^']|'')*)' \}/s.exec(script);
    expect(encoded).not.toBeNull();
    const probe = encoded![1].replaceAll("''", "'");
    const activate = encoded![2].replaceAll("''", "'");
    const bash = (input: string, args: string[]) => execFileSync(
      process.platform === "win32" ? "wsl.exe" : "bash",
      process.platform === "win32" ? ["--", "bash", ...args] : args,
      { input, encoding: "utf8", timeout: 15000 },
    );
    bash(probe, ["-n"]);
    bash(activate, ["-n"]);
    // Redirect only the read-only state lookup into a guaranteed-absent location.
    const missing = `/tmp/winix-absent-probe-${Date.now()}-${process.pid}`;
    try {
      bash(probe.replace("state=/var/lib/winix/wsl-setup", `state=${missing}`) + "\n", ["-s"]);
      throw new Error("Incomplete setup probe unexpectedly succeeded");
    } catch (error) {
      expect(error).toMatchObject({ status: 3 });
    }
  });

  it.skipIf(!linuxAvailable)("pins and verifies standalone Linux executables without generating any npm/Node setup", () => {
    const metadata = vi.spyOn(runtime, "standaloneRuntime").mockReturnValue({
      version: "0.2.4-preview.1",
      linuxAssets: {
        x64: { name: "winix-linux-x64", sha256: "1".repeat(64) },
        arm64: { name: "winix-linux-arm64", sha256: "2".repeat(64) },
      },
    });
    try {
      const script = wslSetupPrelude(setup, pin).join("\n");
      const encoded = /\$script = if \(\$TestOnly\) \{ '((?:[^']|'')*)' \} else \{ '((?:[^']|'')*)' \}/s.exec(script)!;
      const activate = encoded[2].replaceAll("''", "'");
      expect(activate).toContain("releases/download/v0.2.4-preview.1/$asset");
      expect(activate).toContain("sha256sum --check --status");
      expect(activate.indexOf("sha256sum")).toBeLessThan(activate.indexOf("install -T"));
      expect(activate).toContain("WINIX_STANDALONE_EXECUTABLE");
      expect(activate).toContain("ld-linux-aarch64.so.1");
      expect(activate).not.toMatch(/nodejs|npm|WINIX_WSL_SETUP_RUNTIME/);
      execFileSync(process.platform === "win32" ? "wsl.exe" : "bash", process.platform === "win32" ? ["--", "bash", "-n"] : ["-n"], {
        input: activate, encoding: "utf8", timeout: 15000,
      });
      metadata.mockReturnValue({ version: "0.2.4-preview.1", linuxAssets: {} });
      expect(() => wslSetupPrelude(setup, pin)).toThrow("lacks Linux release checksums");
    } finally { metadata.mockRestore(); }
  });

  it.skipIf(!linuxAvailable).each([false, true])("initializes NixOS tools for probes and setup with an empty inherited PATH (standalone: %s)", (standalone) => {
    const metadata = vi.spyOn(runtime, "standaloneRuntime").mockReturnValue(standalone ? {
      version: "0.2.4-preview.1",
      linuxAssets: {
        x64: { name: "winix-linux-x64", sha256: "1".repeat(64) },
        arm64: { name: "winix-linux-arm64", sha256: "2".repeat(64) },
      },
    } : undefined);
    try {
      const script = wslSetupPrelude(setup, pin).join("\n");
      const encoded = /\$script = if \(\$TestOnly\) \{ '((?:[^']|'')*)' \} else \{ '((?:[^']|'')*)' \}/s.exec(script)!;
      const probe = encoded[1].replaceAll("''", "'");
      const activate = encoded[2].replaceAll("''", "'");
      const request = JSON.parse(Buffer.from(/export WINIX_WSL_SETUP_REQUEST='([^']+)'/.exec(activate)![1], "base64").toString("utf8"));
      const test = `
import * as fs from "node:fs/promises";
import {execFileSync, spawnSync} from "node:child_process";
import {join} from "node:path";
import {tmpdir} from "node:os";
import assert from "node:assert/strict";
const root = await fs.mkdtemp(join(tmpdir(), "winix-setup-path-"));
try {
  const bash = execFileSync("bash", ["-c", 'printf %s "$BASH"'], {encoding:"utf8"});
  const bin = join(root, "system-bin");
  const state = join(root, "state");
  const checkout = join(root, "checkout");
  await fs.mkdir(bin);
  await fs.mkdir(state);
  await fs.mkdir(join(checkout, ".git"), {recursive:true});
  await fs.writeFile(join(root, ".bash_profile"), "exit 99\\n");
  await fs.writeFile(join(root, ".bashrc"), "exit 99\\n");
  for (const name of ["mktemp", "rm", "base64"]) {
    const target = execFileSync("bash", ["-c", 'command -v "$1"', "test", name], {encoding:"utf8"}).trim();
    await fs.symlink(target, join(bin, name));
  }
  for (const [name, body] of [
    ["uname", "printf 'x86_64\\\\n'"],
    ["getent", 'printf "getent\\\\n" >> "$WINIX_TEST_TRACE"'],
    ["awk", 'printf "awk\\\\n" >> "$WINIX_TEST_TRACE"'],
    ["nix", "printf 'NIX_REACHED\\\\n'; exit 71"],
  ]) await fs.writeFile(join(bin,name), "#!"+bash+"\\n"+body+"\\n", {mode:0o755});
  const env = {PATH:"", HOME:root, TMPDIR:root, WINIX_TEST_TRACE:join(root,"trace")};
  const adapt = (script) => script.replaceAll("/run/current-system/sw/bin", bin)
    .replace("state=/var/lib/winix/wsl-setup", "state="+state);
  const probe = adapt(${JSON.stringify(probe)});
  const activate = adapt(${JSON.stringify(activate)});
  let result = spawnSync(bash, ["-s"], {input:probe, env, encoding:"utf8"});
  assert.equal(result.status, 3, result.stderr);
  result = spawnSync(bash, ["-s"], {input:activate, env, encoding:"utf8"});
  assert.equal(result.status, 71, result.stderr);
  assert.match(result.stdout, /NIX_REACHED/);
  assert.doesNotMatch(result.stderr, /command not found/);
  await fs.writeFile(join(state,"complete"), ${JSON.stringify(request.fingerprint + "\nalice\n")}+checkout+"\\n");
  result = spawnSync(bash, ["-s"], {input:probe, env, encoding:"utf8"});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await fs.readFile(join(root,"trace"),"utf8"), "getent\\nawk\\n");
  // Settings changed after setup (another branch, say): still complete, with a note.
  await fs.writeFile(join(state,"complete"), "older-fingerprint\\nalice\\n"+checkout+"\\n");
  result = spawnSync(bash, ["-s"], {input:probe, env, encoding:"utf8"});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /first-run setup is not repeated/);
  console.log("WINIX_PATH_SUCCESS");
} finally { await fs.rm(root, {recursive:true, force:true}); }
`;
      const output = execFileSync(process.platform === "win32" ? "wsl.exe" : process.execPath,
        process.platform === "win32" ? ["--", "node", "--input-type=module", "-"] : ["--input-type=module", "-"],
        { input: test, encoding: "utf8", timeout: 30000 });
      expect(output).toContain("WINIX_PATH_SUCCESS");
    } finally { metadata.mockRestore(); }
  });

  it("previews missing commits without writing and refreshes only selected setup pins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "winix-setup-cli-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sdk = pathToFileURL(join(process.cwd(), "src", "index.ts")).href;
      await writeFile(join(dir, "winix.config.mjs"), `
import {workspace,host,platforms} from ${JSON.stringify(sdk)};
export default workspace({inputs:{},hosts:[host("desktop",platforms.windows(),({windows})=>{
  windows.package({id:"Microsoft.WSL",version:"3.0.5"}); windows.wsl();
  windows.wsl.distro("NixOS",{source:"nixos-wsl",installLocation:"C:/WSL/NixOS",setup:${JSON.stringify(setup)}});
}),host("linux",platforms.wsl({stateVersion:"25.05"}),[{nixos:{users:{users:{alice:{isNormalUser:true}}}}}])]});`);
      const image = (architecture: "x64" | "arm64") => ({
        source: "nixos-wsl" as const, architecture, version: "2605.7.2", sha256: "f".repeat(64),
        url: `https://github.com/nix-community/NixOS-WSL/releases/download/2605.7.2/${architecture === "x64" ? "nixos.wsl" : "nixos.aarch64.wsl"}`,
      });
      await applyWorkspace(dir, { host: "desktop", dry: true, diff: false, resolveWindowsWslImage: image, resolveWindowsWslRepository: () => revision });
      await expect(readFile(join(dir, "winix-windows.lock"))).rejects.toMatchObject({ code: "ENOENT" });
      await applyWorkspace(dir, { dry: false, diff: false, resolveWindowsWslImage: image, resolveWindowsWslRepository: () => revision });
      const saved = await readFile(join(dir, "winix-windows.lock"), "utf8");
      await applyWorkspace(dir, { dry: true, diff: false, resolveWindowsWslRepository: () => { throw new Error("must reuse"); } });
      await update(dir, { windows: true, dry: true, inputs: ["wsl-setup"], resolveWindowsWslRepository: () => "b".repeat(40) });
      expect(log.mock.calls.flat().join("\n")).toContain("WSL setup dotfiles@main (first-run only)  aaaaaaaaaaaa → bbbbbbbbbbbb");
      expect(log.mock.calls.flat().join("\n")).toContain("1 updated, 1 pinned.");
      expect(await readFile(join(dir, "winix-windows.lock"), "utf8")).toBe(saved);
      await update(dir, { windows: true, dry: false, inputs: ["wsl-setup"], resolveWindowsWslRepository: () => "b".repeat(40) });
      expect(readWindowsLock(dir)?.wslRepositories?.[wslRepositoryKey(setup)].revision).toBe("b".repeat(40));
    } finally { log.mockRestore(); warn.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });

  it("updates flake.lock on Linux standalone without generating Windows WSL setup or resolving Windows locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "winix-update-linux-standalone-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metadata = vi.spyOn(runtime, "standaloneRuntime").mockReturnValue({
      version: "0.3.6",
      linuxAssets: {},
    });
    try {
      const sdk = pathToFileURL(join(process.cwd(), "src", "index.ts")).href;
      await writeFile(join(dir, "winix.config.mjs"), `
import {workspace,host,platforms} from ${JSON.stringify(sdk)};
export default workspace({
  inputs: { nixpkgs: "nixos-unstable" },
  hosts: [
    host("desktop", platforms.windows(), ({windows}) => {
      windows.package("Git.Git");
      windows.package({id:"Microsoft.WSL",version:"3.0.5"});
      windows.wsl();
      windows.wsl.distro("NixOS",{source:"nixos-wsl",installLocation:"C:/WSL/NixOS",setup:${JSON.stringify(setup)}});
    }),
    host("linux", platforms.wsl({stateVersion:"25.05"}), [{nixos:{users:{users:{alice:{isNormalUser:true}}}}}]),
  ],
});`);
      await update(dir, { inputs: [], dry: true, platform: "linux" });
      expect(await readFile(join(dir, ".winix", "out", "flake.nix"), "utf8")).toContain("nixosConfigurations.linux");
      await expect(readFile(join(dir, ".winix", "out", "desktop", "resources.json"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(dir, "winix-windows.lock"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { metadata.mockRestore(); log.mockRestore(); warn.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });
});

describe.skipIf(!linuxAvailable)("Linux WSL setup state machine with mocked system commands", () => {
  it.each([false, true])("resumes failed activations and protects checkouts (standalone: %s)", (standalone) => {
    const source = stripTypeScriptTypes(readFileSync(join(process.cwd(), "src", "backends", "windows", "wsl-setup-runtime.ts"), "utf8"), { mode: "transform" });
    const test = `
const assert = (await import('node:assert/strict')).default;
const syncfs = await import('node:fs');
const os = await import('node:os');
const root = await fs.mkdtemp(join(os.tmpdir(), 'winix-setup-test-'));
try {
  for (const scenario of ['normal', 'account-failure', 'full-failure', 'collision', 'dirty', 'placed-dirty', 'wrong-section', 'revision-drift']) {
    const directory = join(root, scenario);
    const home = join(directory, 'home', 'alice');
    const checkout = join(home, 'dotfiles');
    const config = { repository:'https://example.com/dotfiles.git',ref:'main',configDirectory:'winix',host:'linux',user:'alice',checkout };
    const request = {setup:config, revision:'${revision}',fingerprint:'test-fingerprint'};
    let active = false, accountCalls = 0, fullCalls = 0, checkoutCalls = 0, dirty = false, failed = false, wslReads = 0, preparedAt;
    const calls = [];
    if (scenario === 'collision') { await fs.mkdir(checkout,{recursive:true}); await fs.writeFile(join(checkout,'keep'),'important'); }
    const runner = (command,args,options={})=>{
      calls.push({command,args,options});
      if (command === 'getent') {
        const name = args[1];
        if (name==='alice' && !active) throw Object.assign(new Error('missing'),{status:2});
        return name+':x:'+(process.getuid()||1000)+':'+process.getgid()+':User:'+(name==='alice'?home:join(directory,'initial'))+':/bin/bash';
      }
      if (command==='chown') return '';
      if (command==='git') {
        assert.ok(['init','remote','status','rev-parse','fetch','checkout','config','show-ref','check-ref-format','symbolic-ref','branch'].includes(args[0]), 'Unexpected Git mutation');
        if(args[0]==='fetch') assert.ok(!args.some(arg=>arg.startsWith('--depth')), 'Checkout must retain normal Git history');
        if(args[0]==='symbolic-ref') return checkoutCalls ? 'main' : '';
        if(args[0]==='branch') assert.deepEqual(args,['branch','--set-upstream-to','origin/main','main']);
        if(args[0]==='checkout') assert.deepEqual(args,['checkout','-B','main',request.revision]);
        if(args[0]==='init') {
          const target=args.at(-1);
          syncfs.mkdirSync(join(target,'.git'),{recursive:true});
          syncfs.mkdirSync(join(target,'winix'),{recursive:true});
          for(const name of ${JSON.stringify(standalone ? ["flake.lock"] : ["package.json", "package-lock.json", "flake.lock"])}) syncfs.writeFileSync(join(target,'winix',name),'{}');
        }
        if(args[0]==='remote' && args.length===1) return 'origin';
        if(args[0]==='remote' && args[1]==='get-url') return config.repository;
        if(args[0]==='status') return dirty?' M changed.ts':'';
        if(args[0]==='rev-parse') {
          if(scenario==='revision-drift') return 'b'.repeat(40);
          if(!checkoutCalls) throw Object.assign(new Error('no HEAD'),{status:128});
          return request.revision;
        }
        if(args[0]==='checkout') checkoutCalls++;
        return '';
      }
      if(command===process.execPath) {
        if(args[0]==='apply') { assert.equal(${standalone},true); assert.ok(options.user); return ''; }
        if(args[0]==='bootstrap') {
          assert.equal(${standalone},true);
          assert.deepEqual(args,['bootstrap','--command-only','--host','linux']);
          assert.equal(options.user,'alice'); assert.equal(options.cwd,join(checkout,'winix'));
          return '';
        }
        if(${standalone}) assert.deepEqual(args,[]);
        preparedAt=options.cwd;return 'WINIX_PLAN:'+JSON.stringify({user:'alice',home,checkout,host:'linux'});
      }
      if(command==='npm') { assert.notEqual(options.user,undefined); return ''; }
      if(command==='nix') return 'alice';
      if(command==='nixos-rebuild') {
        const minimal = args[args.indexOf('--flake')+1].includes('/work/account#');
        if(minimal) {
          assert.equal(preparedAt,join(checkout,'winix'),'Account file paths must refer to the final checkout location');
          accountCalls++;
          if(['account-failure','placed-dirty'].includes(scenario)&&!failed){failed=true;dirty=scenario==='placed-dirty';throw new Error('simulated account interruption');}
          active=true;
        } else {
          fullCalls++;
          if((scenario==='full-failure'||scenario==='dirty')&&!failed){failed=true;dirty=scenario==='dirty';throw new Error('simulated full interruption');}
        }
        return '';
      }
      throw new Error('Unexpected real command: '+command);
    };
    const options = {standalone:${standalone},stateDirectory:join(directory,'state'),run:runner,isRoot:()=>true,
      readWslConfig:async()=>scenario==='wrong-section'&&wslReads++===0?'[network]\\ndefault=alice\\n':'[user]\\ndefault=alice\\n'};
    if(scenario!=='normal') {
      await assert.rejects(runWslSetup(request,options));
      assert.equal(syncfs.existsSync(join(directory,'state','complete')),false);
      assert.equal(syncfs.existsSync(join(directory,'state','run.lock')),false);
    }
    if(scenario==='collision') { assert.equal(await fs.readFile(join(checkout,'keep'),'utf8'),'important');assert.equal(accountCalls,0);continue; }
    if(scenario==='revision-drift') { assert.equal(checkoutCalls,0);assert.equal(accountCalls,0);continue; }
    if(scenario==='dirty'||scenario==='placed-dirty') {
      const before=accountCalls+fullCalls;
      await assert.rejects(runWslSetup(request,options),/dirty/);
      assert.equal(accountCalls+fullCalls,before);
      dirty=false;
    }
    await runWslSetup(request,options);
    assert.equal(checkoutCalls,1);
    const builds=accountCalls+fullCalls;
    await runWslSetup({...request,revision:'b'.repeat(40)},options);
    assert.equal(accountCalls+fullCalls,builds);
    assert.equal(await fs.readFile(join(directory,'state','complete'),'utf8'),'test-fingerprint\\nalice\\n'+checkout+'\\n');
    for(const call of calls.filter(call=>['git','npm',process.execPath].includes(call.command))) assert.ok(call.options.user);
    if(${standalone}) assert.equal(calls.some(call=>call.command==='npm'),false);
    assert.equal(calls.some(call=>call.args[0]==='bootstrap'),${standalone});
    await assert.rejects(runWslSetup({...request,fingerprint:'changed'},options),/Conflicting/);
  }
  const locked = join(root,'locked');
  await fs.mkdir(locked,{mode:0o711});
  await fs.writeFile(join(locked,'run.lock'),'123');
  await assert.rejects(runWslSetup({setup:{},revision:'${revision}',fingerprint:'test'},
    {stateDirectory:locked,isRoot:()=>true,run:()=>{throw new Error('Unexpected command');}}),/run.lock/);
  assert.equal(await fs.readFile(join(locked,'run.lock'),'utf8'),'123');
  console.log('WINIX_TEST_SUCCESS');
} finally { await fs.rm(root,{recursive:true,force:true}); }
`;
    const command = process.platform === "win32" ? "wsl.exe" : process.execPath;
    const args = process.platform === "win32" ? ["--", "node", "--input-type=module", "-"] : ["--input-type=module", "-"];
    const output = execFileSync(command, args, { input: source + "\n" + test, encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024 });
    expect(output).toContain("WINIX_TEST_SUCCESS");
  }, 65000);
});

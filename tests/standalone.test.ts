import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

const binary = process.env.WINIX_STANDALONE_TEST_BINARY;

describe.skipIf(!binary)("standalone executable without node_modules", { timeout: 30000 }, () => {
  const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
    execFileSync(resolve(binary!), args, {
      cwd, env: { ...process.env, ...env }, encoding: "utf8", timeout: 30000,
      stdio: ["ignore", "pipe", "pipe"],
    });

  it("loads local TypeScript, Node builtins, type-only subpaths and shared isActive context", async () => {
    const directory = await mkdtemp(join(tmpdir(), "winix-binary config "));
    try {
      await writeFile(join(directory, "feature.ts"), `
import { feature, platforms } from "@adrifer/winix";
import type { WinWslSetup } from "@adrifer/winix/types";
import { fileURLToPath } from "node:url";
export const base = feature("base", ({ nixos }) => { nixos.packages("git"); });
export const dependent = feature("dependent", ({ nixos }) => {
  if (!base.isActive || !platforms.nixos.isActive) throw new Error("SDK context was duplicated");
  nixos.networking({ hostName: "embedded-context" });
  nixos.environment({ variables: { CONFIG_SOURCE: fileURLToPath(import.meta.url) } });
});
`);
      await writeFile(join(directory, "winix.config.ts"), `
import { host, platforms, workspace } from "@adrifer/winix";
import { base, dependent } from "./feature.ts";
export default workspace({ inputs: {}, hosts: [
  host("test", platforms.nixos({ stateVersion: "25.05" }), [base(), dependent()])
] });
`);
      expect(run(directory, ["--version"]).trim()).toMatch(/^\d+\.\d+\.\d+(?:-preview\.\d+)?$/);
      expect(run(directory, ["check"])).toContain("Configuration valid");
      // Editor types are embedded and written without npm.
      expect(await readFile(join(directory, ".winix", "types", "node_modules", "@adrifer", "winix", "index.d.ts"), "utf8"))
        .toContain('export * from "./dist/index.js"');
      expect(await readFile(join(directory, ".winix", "types", "@types", "node", "index.d.ts"), "utf8")).toContain("node");
      const output = run(directory, ["apply", "--host", "test", "--dry"]);
      expect(output).toContain('hostName = "embedded-context"');
      expect(output).toContain("feature.ts");
      await expect(readFile(join(directory, ".winix", "out", "flake.nix"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(directory, "node_modules", "@adrifer", "winix", "package.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("fails on missing third-party imports instead of contacting a package registry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "winix-binary-missing-"));
    try {
      await writeFile(join(directory, ".npmrc"), "registry=http://127.0.0.1:9\n");
      await writeFile(join(directory, "package.json"), '{"dependencies":{"left-pad":"1.3.0"}}');
      await writeFile(join(directory, "winix.config.ts"), 'import "left-pad"; export default {};');
      let failure: unknown;
      try { run(directory, ["check"], { BUN_INSTALL_CACHE_DIR: join(directory, "cache") }); }
      catch (error) { failure = error; }
      expect(failure).toMatchObject({ status: 1 });
      expect(String((failure as { stderr: string }).stderr)).toContain("Cannot find package 'left-pad'");
      await expect(readFile(join(directory, "bun.lock"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("initializes a config without asking for npm installation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "winix-binary-init-"));
    try {
      const output = run(directory, ["init"]);
      expect(output).toContain("winix check");
      expect(output).not.toContain("npm install");
      expect(run(directory, ["check"])).toContain("Configuration valid");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("resolves missing and explicitly updated WSL image pins in the compiled process", async () => {
    const directory = await mkdtemp(join(tmpdir(), "winix-binary-images-"));
    try {
      await writeFile(join(directory, "winix.config.ts"), `
import { host, platforms, workspace } from "@adrifer/winix";
globalThis.fetch = async (url) => {
  if (String(url) !== "https://api.github.com/repos/nix-community/NixOS-WSL/releases/latest") {
    throw new Error("Unexpected network request: " + url);
  }
  return Response.json({ draft: false, prerelease: false, tag_name: "2605.7.2", assets: [
    ...["nixos.wsl", "nixos.aarch64.wsl"].map(name => ({
      name, digest: "sha256:" + "a".repeat(64),
      browser_download_url: "https://github.com/nix-community/NixOS-WSL/releases/download/2605.7.2/" + name
    }))
  ] });
};
export default workspace({ inputs: {}, hosts: [
  host("test", platforms.windows(), ({ windows }) => {
    windows.package({ id: "Microsoft.WSL", version: "2.6.1" });
    windows.wsl();
    windows.wsl.distro("NixOS", { source: "nixos-wsl", installLocation: "D:/WSL/WinixTest" });
  })
] });
`);
      const output = run(directory, ["apply", "--dry", "--host", "test"]);
      expect(output).toContain("2605.7.2");
      expect(output).toContain("nixos.aarch64.wsl");
      const preview = run(directory, ["update", "--windows", "nixos-wsl", "--dry"]);
      expect(preview).toContain("New (3)");
      for (const architecture of ["x64", "arm64"]) {
        expect(preview).toContain(`NixOS-WSL ${architecture} (new distros only)  2605.7.2`);
      }
      await expect(readFile(join(directory, "winix-windows.lock"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(directory, ".winix", "out", "test", "resources.json"))).rejects.toMatchObject({ code: "ENOENT" });
      const lockPath = join(directory, "winix-windows.lock");
      const previous = JSON.stringify({
        version: 1, generatedAt: "2026-01-01T00:00:00.000Z", packages: {},
        wslImages: Object.fromEntries(["x64", "arm64"].map(architecture => [`nixos-wsl/${architecture}`, {
          source: "nixos-wsl", architecture, version: "2405.1", sha256: "b".repeat(64),
          url: "https://github.com/nix-community/NixOS-WSL/releases/download/2405.1/" +
            (architecture === "x64" ? "nixos.wsl" : "nixos.aarch64.wsl"),
          resolvedAt: "2026-01-01T00:00:00.000Z",
        }])),
      });
      await writeFile(lockPath, previous);
      const changes = run(directory, ["update", "--windows", "nixos-wsl", "--dry"]);
      expect(changes).toContain("Updated (2)");
      expect(changes).toContain("2405.1 → 2605.7.2");
      expect(await readFile(lockPath, "utf8")).toBe(previous);
      run(directory, ["update", "--windows", "nixos-wsl"]);
      const updated = JSON.parse(await readFile(lockPath, "utf8"));
      for (const architecture of ["x64", "arm64"]) {
        expect(updated.wslImages[`nixos-wsl/${architecture}`]).toMatchObject({
          architecture, version: "2605.7.2", sha256: "a".repeat(64),
        });
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("installs the winix command, remembers the checkout, downloads changed pins, ignores node_modules and runs WINIX_SDK explicitly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "winix-binary-bootstrap-"));
    // The installation and the winix command go to a throwaway home, never the real one.
    const home = await mkdtemp(join(tmpdir(), "winix-binary-home-"));
    const env = { HOME: home, LOCALAPPDATA: home, XDG_DATA_HOME: "" };
    const windows = process.platform === "win32";
    const installation = windows ? join(home, "Winix") : join(home, ".local", "share", "winix");
    const command = windows ? join(home, "Winix", "bin", "winix.cmd") : join(home, ".local", "bin", "winix");
    try {
      const version = run(directory, ["--version"]).trim();
      await writeFile(join(directory, "package.json"), JSON.stringify({
        type: "module", dependencies: { "@adrifer/winix": version },
      }));
      await writeFile(join(directory, "winix.config.ts"), `
import { host, platforms, workspace } from "@adrifer/winix";
export default workspace({ inputs: {}, hosts: [
  host("test", platforms.nixos({ stateVersion: "25.05" }), [])
] });
`);
      expect(run(directory, ["bootstrap", "--host", "test", "--dry"], env)).toContain("No config was evaluated");
      await expect(readFile(command)).rejects.toMatchObject({ code: "ENOENT" });
      expect(run(directory, ["bootstrap", "--host", "test", "--prepare-only", "--yes"], env)).toContain("No host activation performed");
      // No launcher in the checkout: the per-user command routes.
      await expect(readFile(join(directory, ".winix", "bin", windows ? "winix.ps1" : "winix"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(command, "utf8")).toContain("Generated by Winix bootstrap");
      expect((await readFile(join(installation, "checkout"), "utf8")).trim()).toBe(directory);
      const viaCommand = windows
        ? execFileSync("cmd.exe", ["/d", "/c", command, "--version"], { cwd: directory, env: { ...process.env, ...env }, encoding: "utf8", timeout: 30000 })
        : execFileSync("bash", [command, "--version"], { cwd: directory, env: { ...process.env, ...env }, encoding: "utf8", timeout: 30000 });
      expect(viaCommand.trim()).toBe(version);
      expect(run(directory, ["run", "--version"], env).trim()).toBe(version);
      // A changed pin downloads that release; a release that does not exist fails clearly.
      await writeFile(join(directory, "package.json"), '{"dependencies":{"@adrifer/winix":"99.0.0"}}');
      expect(() => run(directory, ["run", "--version"], env)).toThrow(/Download failed \(404\).*v99\.0\.0/);
      // An installed node_modules SDK never changes what runs...
      const local = join(directory, "node_modules", "@adrifer", "winix");
      await mkdir(join(local, "dist", "cli"), { recursive: true });
      await writeFile(join(local, "package.json"), '{"name":"@adrifer/winix","version":"99.0.0","type":"module"}');
      await writeFile(join(local, "dist", "cli", "index.js"), 'console.log("CHECKOUT_LOCAL_SDK");');
      expect(() => run(directory, ["run", "--version"], env)).toThrow(/Download failed/);
      // ...only WINIX_SDK runs another Winix, explicitly.
      expect(run(directory, ["run", "--version"], { ...env, WINIX_SDK: local }).trim()).toBe("CHECKOUT_LOCAL_SDK");
    } finally {
      await rm(directory, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
    }
  });

  it("prepares the declarative WSL account using the embedded SDK without npm", async () => {
    const directory = await mkdtemp(join(tmpdir(), "winix-binary-account-"));
    try {
      await writeFile(join(directory, "flake.lock"), "{}");
      await writeFile(join(directory, "winix.config.ts"), `
import { account, host, input, nixos, platforms, workspace } from "@adrifer/winix";
export default workspace({ inputs: { nixosWsl: input("github:nix-community/NixOS-WSL") }, hosts: [
  host("linux", platforms.nixos({ stateVersion: "25.05", system: "${process.arch === "arm64" ? "aarch64-linux" : "x86_64-linux"}" }), [
    account.user("alice", () => ({ admin: true, shell: "zsh", stateVersion: "25.05" }))(),
    nixos.imports("inputs.nixos-wsl.nixosModules.wsl"), nixos({ wsl: { enable: true } })
  ])
] });
`);
      const accountDirectory = join(directory, "account");
      const output = run(directory, [], {
        WINIX_WSL_SETUP_PREPARE: JSON.stringify({
          config: directory, accountDirectory,
          setup: { repository: "https://example.com/dotfiles.git", configDirectory: ".", host: "linux", user: "alice" },
        }),
      });
      expect(output).toContain('WINIX_PLAN:{"user":"alice"');
      const module = await readFile(join(accountDirectory, "hosts", "linux.nix"), "utf8");
      expect(module).toContain('defaultUser = "alice"');
      expect(module).not.toContain("home-manager");
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

---
title: What Winix owns
description: Why Winix only removes what it created on Windows, how removals are confirmed, and the winix state commands.
sidebar:
  order: 5
---

# What Winix owns

On NixOS and macOS, deleting a declaration removes the thing: Nix rebuilds the
system without it. Windows has no such rebuild, and a PC is full of things
Winix didn't put there. So on Windows Winix follows one rule:

> **Winix only removes what it created.**

## Owned and adopted

When you declare something that isn't on the machine yet, Winix creates it and
records that it **owns** it. When you declare something that's already there,
such as an app you installed last year, Winix **adopts** it: it keeps it as
declared (upgrading it to the lock, say) but never takes the right to remove
it.

| | Declaration removed |
|---|---|
| Package Winix installed, version unchanged | Uninstalled, after you confirm |
| Package Winix installed, version changed since by something else | Refused ("externally modified"); `version: "any"` packages are uninstalled anyway |
| Package that was installed before Winix managed it | Never uninstalled |
| Startup app or shortcut Winix created, unchanged | Removed (a running program isn't stopped) |
| File or link Winix created (`windows.file.text`, `symlink`, `copy`), unchanged | Removed, after you confirm. For a link, only the link: what it points to stays |
| File or link Winix replaced (the original moved to `.bak`), unchanged | Removed, after you confirm; the `.bak` stays |
| File or link changed since by something else (other content, or the link points elsewhere) | Refused ("externally modified") |
| File or link that already matched its declaration before Winix managed it | Never removed (but see below for files from Winix 0.4.3 and earlier) |
| Elevated files, `recursive` links, copies of a folder, `.wslconfig`, PowerShell modules, registry values, PATH entries | Left in place; removal isn't tracked for these |
| A WSL distro | Never removed, nor its data |

Losing the record only loses removal rights: Winix never guesses ownership from
what's installed, from generated output or from the lock. The one exception is
below: files from before Winix tracked them.

### Files from before Winix tracked them

Winix 0.4.3 and earlier created files and links without recording them. On
the first switch with file tracking, a file or link with no record yet that is
already exactly as declared is recorded as created by Winix:

- a link pointing exactly at its declared source, inside this checkout's
  config folder;
- a text file with exactly the declared content (same bytes and encoding);
- a copy identical to its source file.

The switch says so once for each:

```text
Recorded Link C:\Users\me\.config\starship.toml as created by Winix (already exactly as declared, from before Winix tracked files).
```

This is a guess, so know its edge: if you had a file before using Winix and
copied it into your config unchanged, it's recorded too, and deleting its
declaration later removes it. Keep such a file with
`winix state forget file <path>` before deleting its declaration. Anything that
differs from its declaration (a link pointing elsewhere, other content) isn't
taken over; the switch replaces it, keeping the original in `.bak`, and owns
the result.

## Removals are confirmed

A plan lists what a switch would remove as `- remove` rows, and anything it
will leave alone with `i`:

```text
  - remove  Old.App (winget package)  no longer declared; uninstalls it
  i 1 resource no longer declared but not created by Winix, so left as it is: Old.Tool (winget package)
```

`winix switch` asks before applying anything:

```text
Remove the item(s) marked "- remove" and continue? [y/N]
```

Declining cancels the whole switch, with nothing applied or removed.
`winix switch --yes` accepts removals for scripts; a non-interactive switch with
removals requires it. Nothing is removed while another host or workspace on the
machine still declares it.

## Where the record lives

`%LOCALAPPDATA%\Winix\applied-<hash>.json`, per Windows user. It's local state:
not the lock, not something to commit or copy to another PC. It records each
owner (a checkout directory and a host name) and what that owner created.

## The state commands

**Keep something but stop owning it.** Before deleting a declaration for
something you want to keep, release it:

```powershell
winix state forget package winget Example.App
winix state forget startup komorebi
winix state forget startup-app komorebi
winix state forget file "%USERPROFILE%\.gitconfig"
```

It stays installed (or in place, for a file), and deleting its declaration then
leaves it alone.

**After moving the checkout**, or moving the config inside the repository
(`dotfiles\winix` to `dotfiles`), the old owner's records stay under the old
folder. The next `winix switch` notices: when exactly one owner has the same
host and a folder that no longer holds a config, `winix plan` shows the move
and `winix switch` asks once to take its resources over (`--yes` accepts it;
without a terminal it leaves them apart). Nothing else to run.

When that can't tell (two old folders, the old folder still holds a config, or
a **renamed host**), move the records yourself, from the new checkout:

```powershell
winix state owners                                   # list owners and their ids
winix state migrate-owner --dry                      # the checkout that moved here
winix state migrate-owner C:\Users\me\old-dotfiles --dry   # or its old folder
winix state migrate-owner <old-owner-id> --host DESKTOP --yes
winix plan
```

`--host` defaults to the host bootstrap remembered, else the PC's name. It
changes only the record, never the machine. Until you migrate, the old owner
still counts as declaring its resources, so a host rename never turns into a
mass uninstall.

## Things to know

- `winix apply`, or running the generated scripts yourself, doesn't record
  ownership or remove anything; only `winix switch` does.
- A switch that fails or is interrupted never grants new ownership. Removal
  progress is saved after each removal, so a retry continues where it stopped.
- Two hosts that share a package must use the same version policy for it.
- Ownership is per Windows user on one machine; other users' Winix runs keep
  their own records.
- Files are tracked by their path on the machine, so the same path declared by
  two hosts or checkouts must declare the same thing.
- Winix 0.4.3 and earlier refuse a record that lists files: once one checkout
  on the machine switches with a newer Winix, update the others too.

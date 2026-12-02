# One-line installer and the `usertasks` command

| File | What it is |
| --- | --- |
| `install.sh` | The one-line installer for Linux and macOS (`curl -fsSL https://usertasks.com/install.sh \| sh`) |
| `install.ps1` | The one-line installer for Windows: Docker Desktop, WSL 2 backend (`irm https://usertasks.com/install.ps1 \| iex`) |
| `usertasks` | The `usertasks` command of an install (POSIX sh), shipped in every release |
| `usertasks.ps1`, `usertasks.cmd` | The same command for Windows (Windows PowerShell 5.1 and PowerShell 7) |
| `RELEASE_NOTES.template.md` | The release notes `npm run release:bundle` fills in |
| `release-key.pub.pem` | The release signing key the installers embed |
| `test/` | Windows tests: Pester (`*.Tests.ps1`) and the end-to-end run (`win-e2e.ps1`) |

User docs: `/docs/self-hosting/install` and `/docs/self-hosting/upgrade`.

## Windows: rules for the PowerShell scripts

- **Windows PowerShell 5.1 first.** It is what every Windows machine has. No `??`, `?.`,
  ternaries, `&&`/`||` pipeline chains, `-AsHashtable`, `ForEach-Object -Parallel`.
- **Pure ASCII.** 5.1 reads a BOM-less UTF-8 script in the ANSI code page; a `—` or `…`
  becomes several characters, some of which are "smart quotes" that end a string.
- **Native programs and stderr.** Under `$ErrorActionPreference = 'Stop'`, 5.1 turns any
  stderr line of a native program whose output is redirected (`*> $null`, `2>&1`, `2>$null`)
  into a terminating error. Run `docker` and `tar` through the `docker` / `tar` functions
  (they run the program with `'Continue'`; decide on `$LASTEXITCODE`), and set `'Continue'`
  in any function that redirects another native program (`netsh`, `openssl`).
- `Get-Command docker` finds the `docker` function: use `-CommandType Application`.
- `tar` is Windows' own `System32\tar.exe`; a GNU tar from Git reads `C:\...` as `host:path`.

`__tests__/install-*.test.ts` (vitest) check these statically on every CI run; the
`Windows installer` workflow (`.github/workflows/installer-windows.yml`) parses the scripts in
both shells and runs the Pester tests on `windows-latest`.

## Pester tests

The tests dot-source `usertasks.ps1` (dot-sourcing defines its functions and runs no
command) and load `install.ps1`'s functions from its syntax tree. No Docker.

```powershell
Install-Module Pester -MinimumVersion 5.5.0 -Scope CurrentUser -SkipPublisherCheck   # once
Invoke-Pester -Path deploy\install\test -Output Detailed                             # in powershell.exe and in pwsh
```

They also run under `pwsh` on macOS/Linux (the Windows-only cases are skipped).

## Windows end-to-end run: `test/win-e2e.ps1`

The PowerShell twin of `scripts/install-e2e.sh`, run on a Windows machine (or VM) with
Docker Desktop in Linux-containers mode. It drives the real installer and the installed
`bin\usertasks.cmd` (each command in a fresh `powershell.exe`, or `pwsh` with `-Shell pwsh`)
and prints a PASS/FAIL table with timings; the same table, with the machine details, is saved
as markdown to `-Report`.

```powershell
# From a checkout (or copy deploy\install\install.ps1 and deploy\install\test\win-e2e.ps1):
powershell -ExecutionPolicy Bypass -File deploy\install\test\win-e2e.ps1 `
  -FromVersion 0.4.6 -ToVersion 0.4.7 -Report C:\e2e\report.md

# PowerShell 7, the upgrade through the one-line installer, a custom folder and port:
pwsh -File deploy\install\test\win-e2e.ps1 -Shell pwsh -UpgradeVia installer `
  -FromVersion 0.4.6 -ToVersion 0.4.7 -Dir 'C:\UT e2e\install' -Port 3591

# Some steps only (in order): install, rerun, commands, backup, upgrade, config, uninstall, reinstall, purge
powershell -ExecutionPolicy Bypass -File deploy\install\test\win-e2e.ps1 -Only install,commands -Keep
```

| Parameter | Default | |
| --- | --- | --- |
| `-FromVersion` | latest | the release installed first |
| `-ToVersion` | latest | the release the `upgrade` step moves to (skipped when it equals the installed one) |
| `-Dir` | `%TEMP%\ut e2e\install` | the install folder (the default has a space on purpose) |
| `-Port` | 3491 | the app port; Mailpit and the MinIO console get the next two |
| `-Shell` | `powershell` | `powershell` (5.1) or `pwsh` runs the installer and every command |
| `-Only` | all steps | a comma-separated list of steps |
| `-Report` | `%TEMP%\ut-win-e2e-<time>\report.md` | where the markdown report goes (the log is beside the default) |
| `-UpgradeVia` | `wrapper` | `wrapper`: `usertasks upgrade`; `installer`: `install.ps1 -Upgrade -Version` |
| `-Installer` | `..\install.ps1` | the installer to run: a path, or a URL (`https://usertasks.com/install.ps1`) |
| `-ReleaseBase`, `-ReleaseKeyFile` | GitHub releases, the embedded key | your own signed releases (below) |
| `-Project` | `ut-win-e2e` | the Docker Compose project |
| `-Keep` | | leave the install in place at the end (a full run purges it) |

Notes:

- The installer and the commands run with `USERTASKS_NONINTERACTIVE=1` and the
  "everything in containers" preset; the run needs network access for the images.
- The `upgrade` step first forces two failures, as `scripts/install-e2e.sh` does, with
  test images it builds from the installed image (`USERTASKS_IMAGE_OVERRIDE`): a failing
  migration (nothing is switched) and a server that exits at once (the code is rolled
  back). Then it upgrades for real. It needs `-FromVersion` older than `-ToVersion`; the
  two may use the same image.
- Checks that need a newer `usertasks` command than the installed one (stale-lock
  clearing) are reported as SKIP.
- To test unreleased installer changes, build signed releases on a development machine
  (`npx tsx scripts/release-bundle.ts keygen` / `create --local ...`, as in
  `scripts/install-e2e.sh`), serve them in GitHub's layout (`releases/download/v<version>/...`,
  `releases/latest/download/...`) and pass `-ReleaseBase http://<host>:<port>/releases
  -ReleaseKeyFile <the .pub.pem>`.

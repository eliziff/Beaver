# Build the grader and the addon's binaries on the desktop, from this checkout's working trees: each
# repo the build reads (this one's native consumers, legal-pdf-parser, legal-structure,
# common-law-cite) is packed from its tracked and changed files, unpacked into a mirror on the
# desktop, and built there into a target folder that stays, so each build after the first is
# incremental. The grader lands where prove.ps1 grades with it.
#
#   .\desktop-build.ps1                          # structure-gold, note_pairs
#   .\desktop-build.ps1 -Packages @('-p','structure-gold')
#   .\desktop-build.ps1 -Check                   # cargo check only: nothing built, the grader left as it is
#   .\desktop-build.ps1 -Sync                    # the mirror brought up to date, nothing checked or built
#   .\desktop-build.ps1 -Profile iterate         # the quick-rebuild profile: a grader for score checks, not for timing
#   .\desktop-build.ps1 -Profile profiling       # that Cargo profile (symbols, for a stack sample): the grader left as it is
#   .\desktop-build.ps1 -Committed legal-pdf-parser/legal-pdf-language   # that folder as committed: another's work in
#                                                  progress there left out of this build, its files untouched
param(
  [switch]$Check,
  [switch]$Sync,
  [string[]]$Packages = @('-p', 'structure-gold', '--bin', 'structure-gold', '-p', 'structure-tools', '--bin', 'note_pairs'),
  [string]$Desktop = 'oajd-desktop',
  [string]$Mirror = 'C:\Users\elias\build\MikeOSS',
  [string]$Fable = 'C:\Users\elias\fable',
  [string[]]$Committed = @(),
  [string]$Profile = 'release'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..\..\..").Path

function Remote([string]$Script) {
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Script))
  ssh -o BatchMode=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=40 $Desktop "powershell -NoProfile -NonInteractive -InputFormat None -OutputFormat Text -EncodedCommand $encoded" 2>$null
}

# What each repo contributes: its files git tracks or would track, within the paths the build reads: this repo's
# workspace and its members (as its Cargo.toml names them), the DOC fit's folder, and the repos the members read.
$members = [regex]::Matches((Get-Content "$root\Cargo.toml" -Raw), '(?s)members\s*=\s*\[(.*?)\]')[0].Groups[1].Value |
  Select-String -Pattern '"([^"]+)"' -AllMatches | ForEach-Object { $_.Matches } | ForEach-Object { $_.Groups[1].Value }
$parts = @(
  @{ Repo = '.'; Paths = @('Cargo.toml', 'Cargo.lock', '.cargo', 'scripts/cargo.mjs', 'scripts/background-work.mjs',
    'experiments/legal-structure-gold/doc') + $members },
  @{ Repo = 'legal-pdf-parser'; Paths = @('.') },
  @{ Repo = 'legal-structure'; Paths = @('.') },
  @{ Repo = 'common-law-cite'; Paths = @('.') },
  # The browser engine's build (it reads scripts/cargo.mjs above), so the desktop builds the page's engine too.
  @{ Repo = 'AuthoritiesHelper'; Paths = @('modern/html/build-engine.mjs') }
)
if (Test-Path "$root\benchmarks\local-data") {
  $localData = @('a2aj-gold', 'alberta-title-summary') | Where-Object { Test-Path "$root\benchmarks\local-data\$_" }
  if ($localData.Count) { $parts += @{ Repo = 'benchmarks/local-data'; Paths = $localData } }
}
$list = "$env:TEMP\desktop-build-files.txt"
$files = foreach ($part in $parts) {
  $prefix = if ($part.Repo -eq '.') { '' } else { "$($part.Repo)/" }
  git -C "$root\$($part.Repo)" ls-files -co --exclude-standard -- @($part.Paths) | Where-Object { $_ -notmatch '^(experiments|benchmarks|\.venv|build|dist|data)/' -or $part.Repo -eq '.' } |
    ForEach-Object { "$prefix$_" } | Where-Object { Test-Path -LiteralPath "$root\$_" -PathType Leaf }
}
# A folder named in -Committed comes from its repo's HEAD, not its working tree.
$inside = { param($file) $Committed | Where-Object { $file -like "$_/*" } }
$files = @($files | Where-Object { -not (& $inside $_) })
$staged = "$env:TEMP\desktop-build-committed"
Remove-Item -Recurse -Force $staged -ErrorAction SilentlyContinue
foreach ($folder in $Committed) {
  $repo = $parts | Where-Object { $_.Repo -ne '.' -and $folder -like "$($_.Repo)/*" } | Select-Object -First 1
  $relative = $folder.Substring($repo.Repo.Length + 1)
  New-Item -ItemType Directory -Force "$staged\$($repo.Repo)" | Out-Null
  git -C "$root\$($repo.Repo)" archive -o "$staged\committed.tar" HEAD -- $relative; tar -xf "$staged\committed.tar" -C "$staged\$($repo.Repo)"; Remove-Item "$staged\committed.tar"
  $files += git -C "$root\$($repo.Repo)" ls-files -- $relative | ForEach-Object { "$($repo.Repo)/$_" }
}
# Only what differs from the mirror goes: each file named with its content's hash, the desktop answering with those its
# copy lacks or holds otherwise. They land with the time they land at (tar -m), so Cargo sees exactly the files that
# changed as changed: never one a checkout or a stash only touched, never a changed one as older than its last build.
$source = { param($file) if (& $inside $file) { "$staged\$file" } else { "$root\$file" } }
[IO.File]::WriteAllLines($list, @($files | ForEach-Object { "$((Get-FileHash -Algorithm SHA256 -LiteralPath (& $source $_)).Hash)`t$_" }))
Remote "New-Item -ItemType Directory -Force '$Mirror' | Out-Null" | Out-Null
scp -q $list "${Desktop}:$($Mirror -replace '\\', '/').list"
# A file the working trees no longer hold leaves the mirror too (a module turned folder would
# otherwise build twice); the build's target folders stay.
$needed = @(Remote @"
`$listed = Get-Content '$Mirror.list' | ForEach-Object { `$hash, `$file = `$_ -split "``t", 2; [pscustomobject]@{ Hash = `$hash; File = `$file } }
`$keep = [System.Collections.Generic.HashSet[string]]::new([string[]](`$listed | ForEach-Object { `$_.File.Replace('/', '\').ToLowerInvariant() }))
Get-ChildItem '$Mirror' -Recurse -File | Where-Object { `$_.FullName -notmatch '\\target\\' -and `$_.Name -ne 'build.err' } | ForEach-Object {
  if (-not `$keep.Contains(`$_.FullName.Substring('$Mirror'.Length + 1).ToLowerInvariant())) { Remove-Item `$_.FullName -Force }
}
foreach (`$entry in `$listed) {
  `$copy = Join-Path '$Mirror' `$entry.File
  if (-not (Test-Path -LiteralPath `$copy) -or (Get-FileHash -Algorithm SHA256 -LiteralPath `$copy).Hash -ne `$entry.Hash) { "NEED `$(`$entry.File)" }
}
Remove-Item '$Mirror.list'
"@ | Where-Object { $_ -like 'NEED *' } | ForEach-Object { $_.Substring(5) })
if ($needed.Count) {
  # Windows' own tar, whatever shell runs this (a Unix tar reads C: as a host).
  $tarExe = "$env:SystemRoot\System32\tar.exe"
  $packed = "$env:TEMP\desktop-build-packed.txt"
  $tar = "$env:TEMP\desktop-build.tar"
  $working = @($needed | Where-Object { -not (& $inside $_) })
  if ($working.Count) { [IO.File]::WriteAllLines($packed, $working); Push-Location $root; & $tarExe -cf $tar -T $packed; Pop-Location }
  $fromHead = @($needed | Where-Object { & $inside $_ })
  if ($fromHead.Count) { [IO.File]::WriteAllLines($packed, $fromHead); Push-Location $staged; & $tarExe $(if ($working.Count) { '-rf' } else { '-cf' }) $tar -T $packed; Pop-Location }
  "sending {0} changed of {1} files, {2:N1} MB" -f $needed.Count, $files.Count, ((Get-Item $tar).Length / 1MB)
  scp -q $tar "${Desktop}:$($Mirror -replace '\\', '/').tar"
  Remote "tar -xmf '$Mirror.tar' -C '$Mirror'; Remove-Item '$Mirror.tar'" | Out-Null
} else { "mirror already holds all {0} files" -f $files.Count }
if ($Sync) { 'mirror in sync'; return }
$arguments = ($Packages | ForEach-Object { "'$_'" }) -join ','
$built = Remote @"
`$env:Path = "`$env:USERPROFILE\.cargo\bin;`$env:Path"
Set-Location '$Mirror'
`$started = Get-Date
`# Built as every build of the workspace is (scripts/cargo.mjs, its compiler flags); the desktop runs one job at a time:
`# ten of its twelve cores.
`$build = Start-Process node -ArgumentList (@('scripts/cargo.mjs', '$(if ($Check) { 'check' } else { 'build' })', '--profile', '$Profile', '-j', '10', '--message-format', 'short') + @($arguments)) -NoNewWindow -PassThru -RedirectStandardError '$Mirror\build.err'
`$null = `$build.Handle
`$build.WaitForExit()
"desktop build: exit `$(`$build.ExitCode), {0:N0}s" -f ((Get-Date) - `$started).TotalSeconds
if (`$build.ExitCode) { Get-Content '$Mirror\build.err' | Select-String -Pattern '^error|: error|^warning: unused|: warning: unused' -Context 0, 12 | ForEach-Object { `$_.Line; `$_.Context.PostContext } }
elseif ('$Check' -ne 'True' -and '$Profile' -ne 'profiling') {
  if (Test-Path '$Fable\grader.exe') { Move-Item -Force '$Fable\grader.exe' '$Fable\grader-prev.exe' }
  Copy-Item '$Mirror\native\legal-structure-node\target\$Profile\structure-gold.exe' '$Fable\grader.exe'
  'grader.exe in place'
}
"@
$built
# A failed build leaves the previous grader in place: stop, so nothing grades with it unawares.
if (-not ($built -match '^desktop build: exit 0,')) { throw 'desktop build failed' }

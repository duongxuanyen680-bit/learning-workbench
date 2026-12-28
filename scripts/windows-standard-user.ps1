# Only on the disposable GitHub-hosted VM. Grant the test identity access to the fixture, not the checkout.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:WB_RUNNER_KIND -ne 'github-hosted' -or !$IsWindows) {
  throw 'This test requires a hosted Windows Actions runner.'
}

$id = [guid]::NewGuid().ToString('N')
$name = 'wb' + $id.Substring(0, 12)
$root = Join-Path $env:ProgramData "wb-probe-$id"
$user = $null
$handle = $null
try {
  New-Item -ItemType Directory -Path $root | Out-Null
  $secret = ConvertTo-SecureString ('Wb!' + [guid]::NewGuid().ToString('N') + '5') -AsPlainText -Force
  $user = New-LocalUser -Name $name -Password $secret -AccountExpires (Get-Date).AddHours(1)
  $group = Get-LocalGroup -SID 'S-1-5-32-545'
  Add-LocalGroupMember -Group $group -Member $user
  $sid = '*' + $user.SID.Value
  icacls.exe $root /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' "${sid}:(OI)(CI)RX"
  if ($LASTEXITCODE) { throw 'Cannot isolate fixture' }
  New-Item -ItemType Directory -Path "$root\work","$root\readonly" | Out-Null
  icacls.exe "$root\work" /grant:r "${sid}:(OI)(CI)M"
  if ($LASTEXITCODE) { throw 'Cannot grant modify access to fixture' }
  Copy-Item (Get-Command node.exe).Source "$root\node.exe"
  .\node_modules\.bin\esbuild.cmd scripts/windows-write-probe.mjs --bundle --platform=node --format=esm "--outfile=$root\probe.mjs"
  if ($LASTEXITCODE) { throw 'Cannot bundle the probe' }
  [IO.File]::WriteAllText("$root\readonly\file", 'original')
  [IO.File]::WriteAllText("$root\work\held", 'original')
  # Deny delete sharing on this file for the lifetime of the probe.
  $handle = [IO.File]::Open("$root\work\held", 'Open', 'Read', 'ReadWrite')
  $credential = [pscredential]::new("$env:COMPUTERNAME\$name", $secret)
  $process = Start-Process -FilePath "$root\node.exe" -ArgumentList 'probe.mjs' -WorkingDirectory $root -Credential $credential -PassThru -Wait
  if (Test-Path "$root\work\result.txt") { Get-Content "$root\work\result.txt" }
  if ($process.ExitCode -ne 0 -or !(Test-Path "$root\work\result.txt")) { throw 'Standard-user probe failed' }
} finally {
  if ($handle) { $handle.Dispose() }
  if ($user) { Remove-LocalUser -SID $user.SID }
  if (Test-Path $root) { Remove-Item -LiteralPath $root -Force -Recurse }
}

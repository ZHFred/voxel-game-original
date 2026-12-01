# Prints "<process type> <working set bytes> <private bytes>" for the automation browser started by
# playwright (identified by its temporary profile directory) and its child processes.
$all = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"
$roots = $all | Where-Object { $_.CommandLine -match 'playwright' -and $_.CommandLine -notmatch '--type=' }
foreach ($r in $roots) {
  $procs = @($r) + @($all | Where-Object { $_.ParentProcessId -eq $r.ProcessId })
  foreach ($p in $procs) {
    $t = 'browser'
    if ($p.CommandLine -match '--type=([a-z-]+)') { $t = $Matches[1] }
    Write-Output ("{0} {1} {2}" -f $t, $p.WorkingSetSize, $p.PrivatePageCount)
  }
}

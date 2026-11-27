# Push-to-talk recording: starts at once, stops when a line arrives on standard input or the limit is reached.
param([Parameter(Mandatory = $true)][string]$Path, [int]$MaxSeconds = 60)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Marlow -Name Mci -MemberDefinition @'
[DllImport("winmm.dll", CharSet = CharSet.Unicode)]
public static extern int mciSendString(string command, System.Text.StringBuilder result, int length, System.IntPtr callback);
'@
function Invoke-Mci([string]$Command) {
    $code = [Marlow.Mci]::mciSendString($Command, $null, 0, [IntPtr]::Zero)
    if ($code -ne 0) { throw "The audio device refused the command (MCI error $code). Check that a microphone is available." }
}
Invoke-Mci 'open new type waveaudio alias marlow'
try {
    Invoke-Mci 'set marlow time format ms bitspersample 16 channels 1 samplespersec 16000 bytespersec 32000 alignment 2'
    Invoke-Mci 'record marlow'
    [Console]::Out.WriteLine('RECORDING')
    [Console]::Out.Flush()
    # Stops on input, when the parent goes away (end of input), or at the time limit.
    $read = [Console]::In.ReadLineAsync()
    $null = $read.Wait($MaxSeconds * 1000)
    Invoke-Mci 'stop marlow'
    Invoke-Mci "save marlow `"$Path`""
    [Console]::Out.WriteLine('SAVED')
}
finally { $null = [Marlow.Mci]::mciSendString('close marlow', $null, 0, [IntPtr]::Zero) }

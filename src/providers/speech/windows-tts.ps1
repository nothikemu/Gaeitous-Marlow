# Speaks the text received on standard input with a built-in Windows voice.
param([string]$Voice = '', [int]$Rate = 0, [string]$OutFile = '')
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$text = $reader.ReadToEnd()
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
try {
    if ($Voice) { $synth.SelectVoice($Voice) }
    $synth.Rate = $Rate
    if ($OutFile) { $synth.SetOutputToWaveFile($OutFile) } else { $synth.SetOutputToDefaultAudioDevice() }
    $synth.Speak($text)
}
finally { $synth.Dispose() }

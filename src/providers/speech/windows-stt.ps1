# Transcribes a WAV file with the offline Windows speech recogniser and prints the text.
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine
try {
    $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
    $engine.SetInputToWaveFile($Path)
    $parts = @()
    while ($true) {
        $result = $engine.Recognize()
        if ($null -eq $result) { break }
        $parts += $result.Text
    }
    $parts -join ' '
}
finally { $engine.Dispose() }

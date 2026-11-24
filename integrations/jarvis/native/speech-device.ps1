# Loaded only by an explicit non-fixture start. Keeping speech type literals
# here also prevents PowerShell's eager type resolution in fixture functions.
function Start-DeviceRecognition($Value) {
  Add-Type -AssemblyName System.Speech
  $script:recognizer=[System.Speech.Recognition.SpeechRecognitionEngine]::new([Globalization.CultureInfo]::GetCultureInfo($Value.recognizerCulture))
  $script:recognizer.LoadGrammar((New-JarvisGrammar -Culture $Value.recognizerCulture))
  $script:recognizer.EndSilenceTimeout=[TimeSpan]::FromMilliseconds($Value.endSilenceMilliseconds)
  $script:recognizer.EndSilenceTimeoutAmbiguous=[TimeSpan]::FromMilliseconds($Value.ambiguousSilenceMilliseconds)
  foreach($entry in @(@('SpeechRecognized',$eventNames[0]),@('SpeechDetected',$eventNames[1]),@('SpeechRecognitionRejected',$eventNames[2]),@('RecognizeCompleted',$eventNames[3]))){
    Register-ObjectEvent -InputObject $script:recognizer -EventName $entry[0] -SourceIdentifier $entry[1] | Out-Null
  }
  if($parent.HasExited -or $transport.Eof -or $transport.Failure){throw 'Transport closed'}
  $script:recognizer.SetInputToDefaultAudioDevice()
  $script:recognizer.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
}

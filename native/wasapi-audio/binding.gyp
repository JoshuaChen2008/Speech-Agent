{
  "targets": [
    {
      "target_name": "wasapi_audio_native",
      "sources": [ "wasapi_audio_native.cc" ],
      "defines": [
        "NAPI_VERSION=8",
        "WIN32_LEAN_AND_MEAN",
        "NOMINMAX",
        "_WIN32_WINNT=0x0A00"
      ],
      "msvs_settings": {
        "VCCLCompilerTool": {
          "ExceptionHandling": 1,
          "DebugInformationFormat": 0
        },
        "VCLinkerTool": {
          "AdditionalOptions": [ "/Brepro", "/DEBUG:NONE" ]
        }
      },
      "conditions": [
        [ "OS=='win'", {
          "libraries": [ "ole32.lib", "uuid.lib" ]
        } ]
      ]
    }
  ]
}

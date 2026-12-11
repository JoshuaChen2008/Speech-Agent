{
  "targets": [{
    "target_name": "wasapi_audio_native",
    "sources": ["wasapi_audio_native.cc"],
    "defines": ["NAPI_VERSION=8", "WIN32_LEAN_AND_MEAN", "NOMINMAX"],
    "msvs_settings": {"VCCLCompilerTool": {"ExceptionHandling": 1, "AdditionalOptions": ["/std:c++17"]}},
    "conditions": [["OS=='win'", {"libraries": ["ole32.lib", "uuid.lib"]}]]
  }]
}

# Claude-Code-Foreman v2.4

Source: https://github.com/BenderBlender/Claude-Code-Foreman/tree/v2.4
Commit: `1a19c20a00c3ffc046bee7d4a977401ebe38766e`
License: MIT (see LICENSE).

`foreman.py` is unmodified upstream source. SnarkRoute imports only the probe
and evidence stamp functions through `probe_bridge.py`; it never invokes the
upstream registry, inbox, model transports, installer or board server.
Python standard library only. Update this pin and run the integration tests
before updating the vendored file.

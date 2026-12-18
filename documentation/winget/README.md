# WinGet submission

Run `winget validate --manifest documentation/winget/manifests/a/AerialWindows/Aerial/2.0.2` from the repository root. Both architectures use the universal NSIS installer. Verify the SHA-256 against the release asset before copying the version directory to the corresponding path in microsoft/winget-pkgs.

After the community manifest is accepted, install with `winget install --id AerialWindows.Aerial --exact`.

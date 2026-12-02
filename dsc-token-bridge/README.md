# Sikka DSC Bridge

The self-contained Windows bridge runs on the user's PC. The browser uses `http://127.0.0.1:17843` for certificate discovery and `http://127.0.0.1:17844` for signing and PIN operations. The bridge listens on IPv4 loopback only. The Next.js server handles invoice preparation/finalization and audit records; it never receives the PIN.

The .NET bridge listens only on IPv4 loopback and accepts browser origins from `https://accounts.sikkaind.com`, `http://localhost:9002`, and `http://127.0.0.1:9002`. Set `DSC_ALLOWED_ORIGINS` to a comma-separated list of exact origins to customize that list; wildcards are not supported.

## Publish (Windows x64)

With the .NET 8 SDK installed, publish a self-contained, single-file executable:

```powershell
dotnet publish .\DscTokenBridge.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o .\publish
```

For distribution, copy `publish\DscTokenBridge.exe` and the two PowerShell scripts into a release folder or ZIP. Do not commit the executable or `bin`/`obj` output to the repository. The executable serves both ports when 17843 is free; if an older certificate bridge already occupies that port, it uses 17844 for signing and the existing process continues to serve certificate discovery. Close any old bridge before starting the packaged bridge if you want the single executable to serve both ports.

## Install and use (English)

1. Extract the release ZIP.
2. In that folder, right-click `install-dsc-bridge.ps1` and choose **Run with PowerShell**. This installs the bridge for the current Windows user, adds a Start Menu shortcut, and starts it automatically at that user's logon in the interactive session.
3. Plug in the DSC token.
4. Open `https://accounts.sikkaind.com` in Chrome or Edge.
5. Open **DSC Settings**, click **Check bridge**, then **Detect Certificates**.
6. If the browser asks for local network access, click **Allow** for `accounts.sikkaind.com`.

The bridge must remain running in the logged-in user's session. It cannot be started or restarted remotely by the website.

To uninstall, run `uninstall-dsc-bridge.ps1` from the extracted release folder. It removes the shortcuts and executable but leaves other per-user data untouched.

## Install and use (हिन्दी)

1. रिलीज़ ZIP को Extract करें।
2. उसी फ़ोल्डर में `install-dsc-bridge.ps1` पर right-click करके **Run with PowerShell** चुनें। Bridge वर्तमान Windows user के लिए install होगा, Start Menu shortcut बनेगा और उसी user के interactive session में login पर अपने-आप शुरू होगा।
3. DSC token लगाएँ।
4. Chrome या Edge में `https://accounts.sikkaind.com` खोलें।
5. **DSC Settings** खोलें, **Check bridge** दबाएँ, फिर **Detect Certificates** दबाएँ।
6. यदि browser local network access की अनुमति माँगे, तो `accounts.sikkaind.com` के लिए **Allow** चुनें।

Bridge को logged-in user के session में चालू रहना चाहिए। Website इसे दूर से start या restart नहीं कर सकती। यह certificate discovery के लिए port 17843 और signing/PIN operations के लिए port 17844 उपयोग करता है।

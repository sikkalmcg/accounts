# Windows DSC Certificate Bridges

The app uses two local bridges:

- Discovery: `npm run dsc-bridge` starts `dsc-bridge/windows-cert-bridge.js` on `http://127.0.0.1:17843`.
- Signing: the app's **Start DSC Bridge** control starts this .NET 8 service on `http://127.0.0.1:17844`.

The discovery bridge reads the current user's Windows Personal (`CurrentUser\My`) store and exposes `/health`, `/certificates` (usable certificates only), and `/certificates?all=1` (including hidden certificates and their exclusion reasons). It reports certificate metadata and private-key availability but never opens private keys.

The .NET signer exposes `/health` with `signing.windowsStore` capability, `/sign-pdf`, and local PIN-management endpoints. It runs only as a 64-bit x64 process in the logged-in user's interactive session, looks up the selected thumbprint only in `CurrentUser\My`, and requires the `Microsoft Smart Card Key Storage Provider`. Signing uses one CNG RSA key object for detached SHA-256 CMS over the prepared PDF ByteRange and includes the certificate chain. A framework `Pkcs9SigningTime` attribute ensures `SignedCms` emits the required `contentType` and `messageDigest` attributes; the bridge decodes, checks, and validates those attributes before returning a signature.

DSC Settings can save an optional smart-card PIN after the provider verifies it with one test signature. The bridge stores it at `%LOCALAPPDATA%\SikkaDscBridge\saved-pins.json`, encrypted with Windows DPAPI using the `CurrentUser` scope and thumbprint-derived entropy. `/pin/status` reports only whether a PIN is saved and its save time; no endpoint returns the PIN. Signing uses the saved PIN without automatic retries. If no PIN is saved, the provider can display its own PIN prompt. Provider diagnostics log exception type, HRESULT, provider name/type, and whether a PIN was supplied, never the PIN. The application server and browser storage do not receive saved PINs.

## Run the certificate discovery bridge

On Windows 10 / Windows 11, run:

```powershell
npm run dsc-bridge
```

The Windows Certificate Store bridge does not require USB token middleware to enumerate certificates. For certificates whose private keys are held by a hardware token, the corresponding vendor provider may still be needed by a signing implementation.

## Legacy USB signer fallback

The existing `SikkaDscBridge.cs`, executable, and launcher remain available as the legacy USB-token fallback. They are not started by `npm run dsc-bridge` or the app's two-bridge control flow. The SDK project excludes the legacy .NET Framework source so it can build the .NET 8 signer independently.

Additional allowed browser origins can be provided as a comma-separated `DSC_ALLOWED_ORIGINS` environment variable. Requests without an Origin header (for example, local command-line checks) are also accepted.

const { execFile } = require("node:child_process");
const http = require("node:http");

const HOST = "127.0.0.1";
const PORT = 17843;
const VERSION = "1.0.0";
const CERTIFICATE_SOURCE = "Windows Certificate Store";

const configuredOrigins = process.env.DSC_ALLOWED_ORIGINS ||
  "https://accounts.sikkaind.com,http://localhost:9002,http://127.0.0.1:9002";
const allowedOrigins = new Set(
  configuredOrigins.split(",").map((value) => {
    const origin = value.trim();
    const url = new URL(origin);
    if (
      origin.includes("*") ||
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      throw new Error("DSC_ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
    }
    return url.origin.toLowerCase();
  })
);

const powershellScript = String.raw`
$ErrorActionPreference = 'Stop'
$certificates = @(Get-ChildItem -LiteralPath 'Cert:\CurrentUser\My' | ForEach-Object {
  $certificate = $_
  $keyUsageExtension = $certificate.Extensions |
    Where-Object { $_ -is [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension] } |
    Select-Object -First 1
  $keyUsage = @()
  if ($keyUsageExtension) {
    $keyUsage = @($keyUsageExtension.KeyUsages.ToString().Split(',') | ForEach-Object { $_.Trim() })
  }
  [pscustomobject]@{
    id = $certificate.Thumbprint
    thumbprint = $certificate.Thumbprint
    serialNumber = $certificate.SerialNumber
    holder = $certificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
    subject = $certificate.Subject
    issuer = $certificate.Issuer
    issuerName = $certificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $true)
    validFrom = $certificate.NotBefore.ToUniversalTime().ToString('o')
    validTo = $certificate.NotAfter.ToUniversalTime().ToString('o')
    keyUsage = $keyUsage
    hasPrivateKey = $certificate.HasPrivateKey
    selfSigned = ($certificate.Subject -eq $certificate.Issuer)
  }
})
ConvertTo-Json -InputObject $certificates -Depth 4 -Compress
`;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash &&
      allowedOrigins.has(url.origin.toLowerCase());
  } catch {
    return false;
  }
}

function applyCors(request, response) {
  const origin = request.headers.origin;
  if (!isAllowedOrigin(origin)) return false;
  response.setHeader("Vary", "Origin");
  if (origin) {
    response.setHeader("Access-Control-Allow-Origin", origin);
  }
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Cache-Control, X-Sikka-Dsc-Client, X-Sikka-Bridge-Session"
  );
  if (request.method === "OPTIONS") {
    response.setHeader("Access-Control-Allow-Private-Network", "true");
  }
  return true;
}

function readWindowsCertificates() {
  return new Promise((resolve, reject) => {
    const encodedScript = Buffer.from(powershellScript, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodedScript,
      ],
      { windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(Array.isArray(parsed) ? parsed : parsed ? [parsed] : []);
        } catch (parseError) {
          reject(new Error(`Could not parse Windows certificate store response: ${parseError.message}`));
        }
      }
    );
  });
}

function assessCertificate(certificate, now) {
  const validFromTime = Date.parse(certificate.validFrom);
  const validToTime = Date.parse(certificate.validTo);
  const daysRemaining = Number.isFinite(validToTime)
    ? Math.floor((validToTime - now) / 86400000)
    : null;
  const reasons = [];
  const warnings = [];
  const keyUsage = Array.isArray(certificate.keyUsage)
    ? certificate.keyUsage.map((usage) => String(usage))
    : [];
  const allowsSigning = keyUsage.some((usage) =>
    ["digitalsignature", "nonrepudiation", "contentcommitment"].includes(
      usage.replace(/[\s_-]/g, "").toLowerCase()
    )
  );
  const expired = Number.isFinite(validToTime) && validToTime < now;
  const notYetValid = Number.isFinite(validFromTime) && validFromTime > now;

  if (expired) reasons.push("Certificate has expired.");
  if (notYetValid) reasons.push("Certificate is not yet valid.");
  if (certificate.selfSigned) reasons.push("Certificate is self-signed.");
  if (!certificate.hasPrivateKey) reasons.push("Certificate has no accessible private key.");
  if (!allowsSigning) reasons.push("Certificate key usage does not permit digital signing.");
  if (!Number.isFinite(validFromTime) || !Number.isFinite(validToTime)) {
    reasons.push("Certificate validity dates could not be read.");
  }
  if (daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= 30) {
    warnings.push(`Certificate expires in ${daysRemaining} day(s).`);
  }

  const usable = reasons.length === 0;
  const status = expired ? "expired" : usable ? "valid" : "invalid";
  return {
    id: certificate.id || certificate.thumbprint,
    thumbprint: certificate.thumbprint,
    serialNumber: certificate.serialNumber,
    holder: certificate.holder || certificate.subject,
    subject: certificate.subject,
    issuer: certificate.issuer,
    issuerName: certificate.issuerName || certificate.issuer,
    validFrom: certificate.validFrom,
    validTo: certificate.validTo,
    daysRemaining,
    keyUsage,
    hasPrivateKey: Boolean(certificate.hasPrivateKey),
    selfSigned: Boolean(certificate.selfSigned),
    status,
    usable,
    reasons,
    warnings,
  };
}

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

const server = http.createServer(async (request, response) => {
  if (request.headers.host !== `${HOST}:${PORT}`) {
    sendJson(response, 403, { success: false, error: "Host is not allowed." });
    return;
  }
  if (!applyCors(request, response)) {
    sendJson(response, 403, { success: false, error: "Origin is not allowed." });
    return;
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  const requestUrl = new URL(request.url, `http://${HOST}:${PORT}`);
  if (request.method === "GET" && requestUrl.pathname === "/health") {
    sendJson(response, 200, {
      success: true,
      status: "online",
      bridge: "online",
      version: VERSION,
      platform: process.platform,
      port: PORT,
      certificateSource: CERTIFICATE_SOURCE,
    });
    return;
  }
  if (request.method !== "GET" || requestUrl.pathname !== "/certificates") {
    sendJson(response, 404, { success: false, error: "Endpoint not found." });
    return;
  }

  try {
    const scannedAt = new Date();
    const certificates = (await readWindowsCertificates()).map((certificate) =>
      assessCertificate(certificate, scannedAt.getTime())
    );
    const usableCertificates = certificates.filter((certificate) => certificate.usable);
    const showAll = requestUrl.searchParams.get("all") === "1";
    sendJson(response, 200, {
      success: true,
      source: CERTIFICATE_SOURCE,
      store: "CurrentUser\\My",
      scannedAt: scannedAt.toISOString(),
      total: certificates.length,
      usableCount: usableCertificates.length,
      hiddenCount: certificates.length - usableCertificates.length,
      certificates: showAll ? certificates : usableCertificates,
    });
  } catch (error) {
    sendJson(response, 500, {
      success: false,
      error: `Could not read Windows CurrentUser\\My certificate store: ${error.message}`,
    });
  }
});

if (process.platform !== "win32") {
  console.error("The Windows Certificate Store bridge can only run on Windows.");
  process.exitCode = 1;
} else {
  server.on("error", (error) => {
    console.error(`Windows Certificate Store bridge failed: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    console.log(`Windows Certificate Store bridge listening on http://${HOST}:${PORT}`);
  });
}

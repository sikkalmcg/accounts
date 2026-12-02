using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.Pkcs;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace SikkaDscBridge
{
    class Program
    {
        private const int BridgePort = 17843;
        private const string BridgeUrl = "http://127.0.0.1:17843";
        private const string BridgeVersion = "2.0.0";
        private static readonly string BridgeSessionId = Guid.NewGuid().ToString("N");
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 64 * 1024 * 1024 };

        private static readonly string[] Pkcs11CandidateDlls = new[]
        {
            "CryptoIDA_pkcs11.dll",
            "eps2003csp11.dll",
            "eps2003csp11v2.dll",
            "ShuttleCsp11_3003.dll",
            "wdpkcs.dll",
            "SignatureP11.dll",
            "eTPKCS11.dll",
            "mtoken_pkcs11.dll",
            "gm3000_pkcs11.dll",
            "aetpkss1.dll",
            "bit4xpki.dll",
            "opensc-pkcs11.dll"
        };

        private static readonly string[] HardwareProviderMarkers = new[]
        {
            "smart card", "epass", "proxkey", "watchdata", "safenet", "aladdin",
            "etoken", "mtoken", "cryptoid", "trustkey", "feitian", "longmai",
            "gemalto", "entersafe", "hypersecu", "starcos", "bit4id", "token", "usb", "pkcs11"
        };

        private static readonly string[] IndianCcaMarkers = new[]
        {
            "e-mudhra", "emudhra", "capricorn", "pantasign", "vsign", "idsign",
            "safescrypt", "sify", "ncode", "(n)code", "cdac", "xtratrust",
            "speedsign", "care4sign", "verasys", "prodigisign", "cca india",
            "controller of certifying authorities", "mudhra"
        };

        static void Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            var listener = new TcpListener(IPAddress.Loopback, BridgePort);

            try
            {
                listener.Start();
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Failed to start Sikka DSC Token Bridge on " + BridgeUrl + ": " + ex.Message);
                Environment.Exit(1);
                return;
            }

            Console.WriteLine("============================================================");
            Console.WriteLine(" Sikka Accounts - Windows USB DSC Token Bridge v" + BridgeVersion);
            Console.WriteLine(" Listening on: " + BridgeUrl);
            Console.WriteLine(" Detected Middleware: " + string.Join(", ", DetectInstalledMiddleware().ToArray()));
            Console.WriteLine(" Press Ctrl+C to stop.");
            Console.WriteLine("============================================================");

            while (true)
            {
                try
                {
                    var client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(delegate { HandleTcpClient(client); });
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("[Bridge Loop Error] " + ex.Message);
                }
            }
        }

        private static bool IsAllowedOrigin(string origin)
        {
            if (string.IsNullOrEmpty(origin)) return true;
            Uri uri;
            if (!Uri.TryCreate(origin, UriKind.Absolute, out uri)) return false;

            if (uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || uri.Host == "127.0.0.1")
            {
                return true;
            }

            var extra = Environment.GetEnvironmentVariable("SIKKA_ALLOWED_ORIGINS");
            if (!string.IsNullOrEmpty(extra))
            {
                foreach (var raw in extra.Split(','))
                {
                    var trimmed = raw.Trim();
                    if (!string.IsNullOrEmpty(trimmed) && origin.Equals(trimmed, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
            }

            return false;
        }

        private static void HandleTcpClient(TcpClient client)
        {
            using (client)
            {
                client.ReceiveTimeout = 30000;
                client.SendTimeout = 30000;
                NetworkStream stream = client.GetStream();
                string method, path, bodyText;
                Dictionary<string, string> headers;
                if (!TryReadHttpRequest(stream, out method, out path, out headers, out bodyText))
                    return;

                string origin = headers.ContainsKey("origin") ? headers["origin"] : null;
                try
                {
                    if (!string.IsNullOrEmpty(origin) && !IsAllowedOrigin(origin))
                    {
                        WriteHttpJson(stream, 403, origin, new Dictionary<string, object> { { "error", "Origin not allowed by DSC Bridge." } });
                        return;
                    }
                    if (method == "OPTIONS")
                    {
                        WriteHttpEmpty(stream, 204, origin);
                        return;
                    }
                    string cleanPath = (path ?? "/").Split('?')[0].TrimEnd('/');
                    if (string.IsNullOrEmpty(cleanPath)) cleanPath = "/";
                    if (cleanPath == "/health" && method == "GET")
                    {
                        WriteHttpJson(stream, 200, origin, new Dictionary<string, object>
                        {
                            { "service", "Sikka DSC Token Bridge" },
                            { "version", BridgeVersion },
                            { "status", "ready" },
                            { "bridgeSessionId", BridgeSessionId },
                            { "os", Environment.OSVersion.VersionString },
                            { "is64Bit", Environment.Is64BitProcess },
                            { "detectedMiddleware", new string[0] }
                        });
                        return;
                    }
                    string clientHeader = headers.ContainsKey("x-sikka-dsc-client") ? headers["x-sikka-dsc-client"] : null;
                    string sessionHeader = headers.ContainsKey("x-sikka-bridge-session") ? headers["x-sikka-bridge-session"] : null;
                    if (!string.Equals(clientHeader, "Sikka-Accounts-VF03", StringComparison.Ordinal) ||
                        !string.Equals(sessionHeader, BridgeSessionId, StringComparison.Ordinal))
                    {
                        WriteHttpJson(stream, 401, origin, new Dictionary<string, object> { { "error", "Unauthorized local bridge request. Re-initialize DSC bridge session." } });
                        return;
                    }
                    if (cleanPath == "/certificates" && method == "GET")
                    {
                        HandleGetCertificates(stream, origin);
                        return;
                    }
                    if (cleanPath == "/test-connection" && method == "POST")
                    {
                        HandleTestConnection(bodyText, stream, origin);
                        return;
                    }
                    if (cleanPath == "/sign-pdf" && method == "POST")
                    {
                        HandleSignPdf(bodyText, stream, origin);
                        return;
                    }
                    WriteHttpJson(stream, 404, origin, new Dictionary<string, object> { { "error", "Endpoint not found." } });
                }
                catch (Exception ex)
                {
                    WriteHttpJson(stream, 500, origin, new Dictionary<string, object> { { "error", "Bridge internal error: " + ex.Message } });
                }
            }
        }

        private static bool TryReadHttpRequest(
            NetworkStream stream,
            out string method,
            out string path,
            out Dictionary<string, string> headers,
            out string bodyText)
        {
            method = "";
            path = "/";
            headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            bodyText = "";
            var requestLineBytes = new List<byte>();
            while (requestLineBytes.Count < 8192)
            {
                int read = stream.ReadByte();
                if (read < 0) return false;
                if (read == '\n') break;
                requestLineBytes.Add((byte)read);
            }
            string requestLineRaw = Encoding.ASCII.GetString(requestLineBytes.ToArray()).Trim();
            if (string.IsNullOrEmpty(requestLineRaw)) return false;
            string[] requestLine = requestLineRaw.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            if (requestLine.Length < 2) return false;
            method = requestLine[0].Trim().ToUpperInvariant();
            path = requestLine[1].Trim();

            var headerLines = new List<byte>();
            while (headerLines.Count < 65536)
            {
                int read = stream.ReadByte();
                if (read < 0) return false;
                headerLines.Add((byte)read);
                int n = headerLines.Count;
                if (n >= 4 &&
                    headerLines[n - 4] == '\r' && headerLines[n - 3] == '\n' &&
                    headerLines[n - 2] == '\r' && headerLines[n - 1] == '\n')
                    break;
            }

            string headerRaw = Encoding.ASCII.GetString(headerLines.ToArray());
            string[] lines = headerRaw.Split(new[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 1; i < lines.Length; i++)
            {
                string line = lines[i];
                int colon = line.IndexOf(':');
                if (colon > 0)
                {
                    string key = line.Substring(0, colon).Trim().ToLowerInvariant();
                    string val = line.Substring(colon + 1).Trim();
                    headers[key] = val;
                }
            }

            int contentLength = 0;
            if (headers.ContainsKey("content-length"))
            {
                int.TryParse(headers["content-length"], out contentLength);
            }

            if (contentLength > 0 && contentLength <= 64 * 1024 * 1024)
            {
                byte[] bodyBytes = new byte[contentLength];
                int offset = 0;
                while (offset < contentLength)
                {
                    int read = stream.Read(bodyBytes, offset, contentLength - offset);
                    if (read <= 0) break;
                    offset += read;
                }
                bodyText = Encoding.UTF8.GetString(bodyBytes, 0, offset);
            }

            return true;
        }

        private static string BuildCorsHeadersText(string origin)
        {
            var sb = new StringBuilder();
            if (!string.IsNullOrEmpty(origin) && IsAllowedOrigin(origin))
            {
                sb.Append("Access-Control-Allow-Origin: ").Append(origin).Append("\r\n");
                sb.Append("Vary: Origin\r\n");
            }
            sb.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
            sb.Append("Access-Control-Allow-Headers: Content-Type, Cache-Control, X-Sikka-Dsc-Client, X-Sikka-Bridge-Session\r\n");
            sb.Append("Cache-Control: no-store, no-cache, must-revalidate\r\n");
            sb.Append("Connection: close\r\n");
            return sb.ToString();
        }

        private static void WriteHttpEmpty(NetworkStream stream, int statusCode, string origin)
        {
            string header = string.Format("HTTP/1.1 {0} No Content\r\n{1}\r\n", statusCode, BuildCorsHeadersText(origin));
            byte[] buf = Encoding.ASCII.GetBytes(header);
            stream.Write(buf, 0, buf.Length);
            stream.Flush();
        }

        private static void WriteHttpJson(NetworkStream stream, int statusCode, string origin, object payload)
        {
            string json = Json.Serialize(payload);
            byte[] body = Encoding.UTF8.GetBytes(json);
            string reason = statusCode == 200 ? "OK" : (statusCode == 400 ? "Bad Request" : (statusCode == 401 ? "Unauthorized" : (statusCode == 403 ? "Forbidden" : (statusCode == 404 ? "Not Found" : "Internal Server Error"))));
            string header = string.Format(
                "HTTP/1.1 {0} {1}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {2}\r\n{3}\r\n",
                statusCode, reason, body.Length, BuildCorsHeadersText(origin));
            byte[] headerBytes = Encoding.ASCII.GetBytes(header);
            stream.Write(headerBytes, 0, headerBytes.Length);
            stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private static Dictionary<string, object> ParseJsonBody(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return new Dictionary<string, object>();
            var parsed = Json.DeserializeObject(raw) as Dictionary<string, object>;
            return parsed ?? new Dictionary<string, object>();
        }

        private static void HandleGetCertificates(NetworkStream stream, string origin)
        {
            var middleware = DetectInstalledMiddleware();
            var certs = GetHardwareCertificates();
            var list = new List<Dictionary<string, object>>();

            foreach (var cert in certs)
            {
                list.Add(BuildCertDto(cert));
            }

            string statusMsg;
            if (list.Count > 0)
            {
                int validCount = 0;
                foreach (var item in list)
                {
                    if (string.Equals(item["status"] as string, "valid", StringComparison.OrdinalIgnoreCase)) validCount++;
                }
                statusMsg = validCount > 0
                    ? string.Format("{0} DSC certificate(s) detected on connected USB hardware token(s).", list.Count)
                    : string.Format("{0} certificate(s) detected, but none are valid for document signing.", list.Count);
            }
            else if (middleware.Count == 0)
            {
                statusMsg = "No USB DSC token or vendor middleware detected. Please install your DSC token driver (ePass2003, Watchdata PROXKey, SafeNet eToken, mToken/CryptoID) and plug in the USB token.";
            }
            else
            {
                statusMsg = string.Format("Token middleware detected ({0}), but no connected USB DSC certificate was found. Please plug in your USB DSC dongle and click Detect Token.", string.Join(", ", middleware.ToArray()));
            }

            WriteHttpJson(stream, 200, origin, new Dictionary<string, object>
            {
                { "tokenConnected", list.Count > 0 },
                { "certificates", list.ToArray() },
                { "detectedMiddleware", middleware.ToArray() },
                { "statusMessage", statusMsg },
                { "source", "windows_hardware" },
                { "scannedAt", DateTime.Now.ToString("hh:mm:ss tt") }
            });
        }

        private static void HandleTestConnection(string bodyText, NetworkStream stream, string origin)
        {
            var body = ParseJsonBody(bodyText);
            string certId = body.ContainsKey("certificateId") ? Convert.ToString(body["certificateId"]) : "";
            if (string.IsNullOrEmpty(certId))
            {
                WriteHttpJson(stream, 400, origin, new Dictionary<string, object> { { "connected", false }, { "valid", false }, { "error", "certificateId is required." } });
                return;
            }

            var cert = FindCertificateByThumbprint(certId);
            if (cert == null)
            {
                WriteHttpJson(stream, 404, origin, new Dictionary<string, object>
                {
                    { "connected", false },
                    { "valid", false },
                    { "status", "Disconnected" },
                    { "message", "USB DSC token is disconnected or certificate is no longer present in Windows Certificate Store." }
                });
                return;
            }

            var dto = BuildCertDto(cert);
            string status = Convert.ToString(dto["status"]);
            bool isValid = string.Equals(status, "valid", StringComparison.OrdinalIgnoreCase);

            WriteHttpJson(stream, 200, origin, new Dictionary<string, object>
            {
                { "connected", true },
                { "valid", isValid },
                { "status", isValid ? "Valid" : (status == "expired" ? "Expired" : "Invalid") },
                { "message", Convert.ToString(dto["statusMessage"]) },
                { "certificate", dto }
            });
        }

        private static void HandleSignPdf(string bodyText, NetworkStream stream, string origin)
        {
            var body = ParseJsonBody(bodyText);
            string certId = body.ContainsKey("certificateId") ? Convert.ToString(body["certificateId"]) : "";
            string preparedPdfBase64 = body.ContainsKey("preparedPdfBase64") ? Convert.ToString(body["preparedPdfBase64"]) : "";
            string pin = body.ContainsKey("pin") ? Convert.ToString(body["pin"]) : "";

            try
            {
                if (string.IsNullOrEmpty(certId) || string.IsNullOrEmpty(preparedPdfBase64))
                {
                    WriteHttpJson(stream, 400, origin, new Dictionary<string, object> { { "error", "certificateId and preparedPdfBase64 are required." } });
                    return;
                }

                var cert = FindCertificateByThumbprint(certId);
                if (cert == null)
                {
                    WriteHttpJson(stream, 404, origin, new Dictionary<string, object> { { "error", "Selected USB DSC token is disconnected or certificate not found." } });
                    return;
                }

                var dto = BuildCertDto(cert);
                string status = Convert.ToString(dto["status"]);
                if (status == "expired")
                {
                    WriteHttpJson(stream, 400, origin, new Dictionary<string, object> { { "error", "Selected DSC certificate has expired and cannot be used for signing." } });
                    return;
                }
                if (status != "valid")
                {
                    WriteHttpJson(stream, 400, origin, new Dictionary<string, object> { { "error", Convert.ToString(dto["statusMessage"]) } });
                    return;
                }

                byte[] pdfBytes = Convert.FromBase64String(preparedPdfBase64);
                int firstLength, secondOffset, secondLength, contentsStart, contentsLength;
                ReadPdfSignatureLayout(pdfBytes, out firstLength, out secondOffset, out secondLength, out contentsStart, out contentsLength);

                byte[] bytesToSign = new byte[firstLength + secondLength];
                Buffer.BlockCopy(pdfBytes, 0, bytesToSign, 0, firstLength);
                Buffer.BlockCopy(pdfBytes, secondOffset, bytesToSign, firstLength, secondLength);

                byte[] cmsBytes = ComputeCmsSignatureWithHardwareToken(cert, bytesToSign, pin);

                // Verify CMS signature before embedding
                var verifyCms = new SignedCms(new ContentInfo(bytesToSign), true);
                verifyCms.Decode(cmsBytes);
                verifyCms.CheckSignature(true);

                string cmsHex = BytesToHex(cmsBytes);
                if (cmsHex.Length > contentsLength)
                {
                    WriteHttpJson(stream, 400, origin, new Dictionary<string, object>
                    {
                        { "error", string.Format("Token signature size ({0}) exceeds PDF signature container ({1}).", cmsHex.Length, contentsLength) }
                    });
                    return;
                }

                string paddedCms = cmsHex.PadRight(contentsLength, '0');
                byte[] hexAscii = Encoding.ASCII.GetBytes(paddedCms);
                Buffer.BlockCopy(hexAscii, 0, pdfBytes, contentsStart, contentsLength);

                WriteHttpJson(stream, 200, origin, new Dictionary<string, object>
                {
                    { "signedPdfBase64", Convert.ToBase64String(pdfBytes) },
                    { "certificateId", cert.Thumbprint },
                    { "serialNumber", cert.SerialNumber },
                    { "holderName", dto["holderName"] },
                    { "issuer", dto["issuer"] },
                    { "signatureVerified", true }
                });
            }
            catch (CryptographicException ex)
            {
                string msg = ex.Message ?? "Cryptographic signing failed.";
                bool isPinError = msg.IndexOf("PIN", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                  msg.IndexOf("password", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                  msg.IndexOf("wrong", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                  msg.IndexOf("cancel", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                  (ex.HResult == unchecked((int)0x8010006B)) ||
                                  (ex.HResult == unchecked((int)0x8010006E));

                WriteHttpJson(stream, 400, origin, new Dictionary<string, object>
                {
                    { "error", isPinError ? "Invalid USB token PIN or signing cancelled by user." : ("USB DSC token signing failed: " + msg) },
                    { "code", isPinError ? "INVALID_PIN_OR_CANCELLED" : "CRYPTO_ERROR" }
                });
            }
            finally
            {
                pin = null;
            }
        }

        private static byte[] ComputeCmsSignatureWithHardwareToken(X509Certificate2 cert, byte[] bytesToSign, string pin)
        {
            var certForSigning = cert;
            if (!string.IsNullOrEmpty(pin))
            {
                // Apply PIN transiently to CSP/CNG provider handle when supported by middleware;
                // never stored or logged anywhere.
                try
                {
                    var rsaCsp = cert.PrivateKey as RSACryptoServiceProvider;
                    if (rsaCsp != null)
                    {
                        var cspParams = new CspParameters(
                            rsaCsp.CspKeyContainerInfo.ProviderType,
                            rsaCsp.CspKeyContainerInfo.ProviderName,
                            rsaCsp.CspKeyContainerInfo.KeyContainerName);
                        cspParams.Flags = CspProviderFlags.UseExistingKey;
                        if (rsaCsp.CspKeyContainerInfo.MachineKeyStore)
                        {
                            cspParams.Flags |= CspProviderFlags.UseMachineKeyStore;
                        }
                        var securePin = new SecureString();
                        foreach (char ch in pin) securePin.AppendChar(ch);
                        securePin.MakeReadOnly();
                        cspParams.KeyPassword = securePin;

                        var pinnedRsa = new RSACryptoServiceProvider(cspParams);
                        certForSigning = new X509Certificate2(cert.RawData);
                        certForSigning.PrivateKey = pinnedRsa;
                    }
                    else
                    {
                        var rsaCng = cert.GetRSAPrivateKey() as RSACng;
                        if (rsaCng != null && rsaCng.Key != null)
                        {
                            byte[] pinBytes = Encoding.Unicode.GetBytes(pin + "\0");
                            rsaCng.Key.SetProperty(new CngProperty("SmartCardPin", pinBytes, CngPropertyOptions.None));
                            Array.Clear(pinBytes, 0, pinBytes.Length);
                        }
                    }
                }
                catch
                {
                    // Fall back to Windows/token native PIN dialog if provider handles PIN UI itself
                }
            }

            var contentInfo = new ContentInfo(bytesToSign);
            var cms = new SignedCms(contentInfo, true);
            var signer = new CmsSigner(SubjectIdentifierType.IssuerAndSerialNumber, certForSigning);
            signer.DigestAlgorithm = new Oid("2.16.840.1.101.3.4.2.1"); // SHA-256
            signer.IncludeOption = X509IncludeOption.WholeChain;
            cms.ComputeSignature(signer, false);
            return cms.Encode();
        }

        private static List<X509Certificate2> GetHardwareCertificates()
        {
            var results = new List<X509Certificate2>();
            var seenThumbprints = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var location in new[] { StoreLocation.CurrentUser, StoreLocation.LocalMachine })
            {
                var store = new X509Store(StoreName.My, location);
                try
                {
                    store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                    foreach (var cert in store.Certificates)
                    {
                        if (cert.HasPrivateKey && IsHardwareOrDscCertificate(cert))
                        {
                            if (!string.IsNullOrEmpty(cert.Thumbprint) && !seenThumbprints.Contains(cert.Thumbprint))
                            {
                                seenThumbprints.Add(cert.Thumbprint);
                                results.Add(cert);
                            }
                        }
                    }
                }
                catch
                {
                    // Ignore inaccessible store
                }
                finally
                {
                    store.Close();
                }
            }

            return results;
        }

        private static X509Certificate2 FindCertificateByThumbprint(string thumbprint)
        {
            string target = (thumbprint ?? "").Replace(" ", "").Trim();
            foreach (var cert in GetHardwareCertificates())
            {
                if (string.Equals(cert.Thumbprint, target, StringComparison.OrdinalIgnoreCase))
                {
                    return cert;
                }
            }
            return null;
        }

        private static bool IsHardwareOrDscCertificate(X509Certificate2 cert)
        {
            // Exclude obvious local dev / SSL server certificates
            string subject = cert.Subject ?? "";
            if (subject.IndexOf("CN=localhost", StringComparison.OrdinalIgnoreCase) >= 0) return false;

            string provider = GetProviderName(cert);
            string pLower = (provider ?? "").ToLowerInvariant();
            string issuerLower = (cert.Issuer ?? "").ToLowerInvariant();

            try
            {
                var rsa = cert.GetRSAPrivateKey();
                var csp = rsa as RSACryptoServiceProvider;
                if (csp != null && csp.CspKeyContainerInfo.HardwareDevice)
                {
                    return true;
                }
            }
            catch
            {
                // Continue checking provider and CCA markers
            }

            foreach (var marker in HardwareProviderMarkers)
            {
                if (pLower.Contains(marker)) return true;
            }

            bool isIndianCca = false;
            foreach (var marker in IndianCcaMarkers)
            {
                if (issuerLower.Contains(marker))
                {
                    isIndianCca = true;
                    break;
                }
            }

            if (isIndianCca && IsSuitableForDocumentSigning(cert))
            {
                return true;
            }

            return false;
        }

        private static string GetProviderName(X509Certificate2 cert)
        {
            try
            {
                var rsa = cert.GetRSAPrivateKey();
                var csp = rsa as RSACryptoServiceProvider;
                if (csp != null) return csp.CspKeyContainerInfo.ProviderName ?? "Windows CSP Token";
                var cng = rsa as RSACng;
                if (cng != null && cng.Key != null && cng.Key.Provider != null)
                {
                    return cng.Key.Provider.Provider ?? "Windows CNG Token";
                }
            }
            catch
            {
                // ignore
            }
            return "Windows Certificate Provider";
        }

        private static bool IsSuitableForDocumentSigning(X509Certificate2 cert)
        {
            bool hasKeyUsageExt = false;
            foreach (var ext in cert.Extensions)
            {
                var ku = ext as X509KeyUsageExtension;
                if (ku != null)
                {
                    hasKeyUsageExt = true;
                    if ((ku.KeyUsages & (X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.NonRepudiation)) != 0)
                    {
                        return IsCompatibleExtendedKeyUsage(cert);
                    }
                    return false;
                }
            }
            return !hasKeyUsageExt && IsCompatibleExtendedKeyUsage(cert);
        }

        private static bool IsCompatibleExtendedKeyUsage(X509Certificate2 cert)
        {
            foreach (var ext in cert.Extensions)
            {
                var eku = ext as X509EnhancedKeyUsageExtension;
                if (eku == null) continue;

                bool documentSigningCompatible = false;
                foreach (var oid in eku.EnhancedKeyUsages)
                {
                    string value = oid != null && oid.Value != null ? oid.Value : "";
                    if (value == "1.3.6.1.5.5.7.3.4" || // emailProtection
                        value == "1.3.6.1.5.5.7.3.2" || // clientAuth
                        value == "1.2.840.113549.1.9.16.1.1" || // id-smime-spq
                        value == "1.3.6.1.4.1.311.10.3.12") // Microsoft Document Signing
                    {
                        documentSigningCompatible = true;
                    }
                }

                return documentSigningCompatible;
            }
            return true;
        }

        private static List<string> GetExtendedKeyUsageList(X509Certificate2 cert)
        {
            var list = new List<string>();
            foreach (var ext in cert.Extensions)
            {
                var eku = ext as X509EnhancedKeyUsageExtension;
                if (eku == null) continue;
                foreach (var oid in eku.EnhancedKeyUsages)
                {
                    string name = oid.FriendlyName;
                    list.Add(string.IsNullOrEmpty(name) ? oid.Value : name);
                }
            }
            if (list.Count == 0) list.Add("Unspecified / permitted");
            return list;
        }

        private static string GetPublicKeyAlgorithm(X509Certificate2 cert)
        {
            try
            {
                var rsa = cert.GetRSAPublicKey();
                if (rsa != null) return "RSA";
            }
            catch { }
            if (cert.PublicKey != null && cert.PublicKey.Oid != null && !string.IsNullOrEmpty(cert.PublicKey.Oid.FriendlyName))
                return cert.PublicKey.Oid.FriendlyName;
            if (cert.SignatureAlgorithm != null && !string.IsNullOrEmpty(cert.SignatureAlgorithm.FriendlyName))
                return cert.SignatureAlgorithm.FriendlyName;
            return "Unknown";
        }

        private static int GetPublicKeySize(X509Certificate2 cert)
        {
            try
            {
                var rsa = cert.GetRSAPublicKey();
                if (rsa != null) return rsa.KeySize;
            }
            catch { }
            return 0;
        }

        private static List<string> GetKeyUsageList(X509Certificate2 cert)
        {
            var list = new List<string>();
            foreach (var ext in cert.Extensions)
            {
                var ku = ext as X509KeyUsageExtension;
                if (ku != null)
                {
                    if ((ku.KeyUsages & X509KeyUsageFlags.DigitalSignature) != 0) list.Add("Digital Signature");
                    if ((ku.KeyUsages & X509KeyUsageFlags.NonRepudiation) != 0) list.Add("Non-Repudiation");
                    if ((ku.KeyUsages & X509KeyUsageFlags.KeyEncipherment) != 0) list.Add("Key Encipherment");
                    if ((ku.KeyUsages & X509KeyUsageFlags.DataEncipherment) != 0) list.Add("Data Encipherment");
                }
            }
            if (list.Count == 0) list.Add("Unspecified");
            return list;
        }

        private static string GetCertificateType(X509Certificate2 cert)
        {
            string subject = cert.Subject ?? "";
            string issuer = cert.Issuer ?? "";
            string combined = (subject + " " + issuer).ToLowerInvariant();
            string classLabel = "Digital Signature Certificate";

            if (combined.Contains("class 3") || combined.Contains("class-3")) classLabel = "Class 3 DSC";
            else if (combined.Contains("class 2") || combined.Contains("class-2")) classLabel = "Class 2 DSC";

            string org = GetSubjectPart(subject, "O");
            string scope = !string.IsNullOrEmpty(org) ? "Organization" : "Individual";
            return string.Format("{0} ({1})", classLabel, scope);
        }

        private static Dictionary<string, object> BuildCertDto(X509Certificate2 cert)
        {
            DateTime nowUtc = DateTime.UtcNow;
            DateTime notBefore = cert.NotBefore.ToUniversalTime();
            DateTime notAfter = cert.NotAfter.ToUniversalTime();
            bool isExpired = nowUtc > notAfter || nowUtc < notBefore;
            bool suitable = IsSuitableForDocumentSigning(cert);
            bool hasPrivateKey = cert.HasPrivateKey;

            bool chainInvalid = false;
            bool untrustedRootOnly = false;
            var chainNotes = new List<string>();

            try
            {
                var chain = new X509Chain();
                chain.ChainPolicy.RevocationMode = X509RevocationMode.Online;
                chain.ChainPolicy.RevocationFlag = X509RevocationFlag.ExcludeRoot;
                chain.ChainPolicy.UrlRetrievalTimeout = TimeSpan.FromSeconds(3);
                bool built = chain.Build(cert);
                if (!built)
                {
                    foreach (var st in chain.ChainStatus)
                    {
                        if (st.Status == X509ChainStatusFlags.NoError) continue;
                        if (st.Status == X509ChainStatusFlags.Revoked)
                        {
                            chainInvalid = true;
                            chainNotes.Add("Certificate has been revoked.");
                        }
                        else if (st.Status == X509ChainStatusFlags.NotSignatureValid ||
                                 st.Status == X509ChainStatusFlags.InvalidBasicConstraints ||
                                 st.Status == X509ChainStatusFlags.InvalidExtension)
                        {
                            chainInvalid = true;
                            chainNotes.Add(st.StatusInformation.Trim());
                        }
                        else if (st.Status == X509ChainStatusFlags.UntrustedRoot ||
                                 st.Status == X509ChainStatusFlags.PartialChain)
                        {
                            untrustedRootOnly = true;
                            chainNotes.Add("CA root/intermediate trust warning: " + st.StatusInformation.Trim());
                        }
                    }
                }
            }
            catch
            {
                // Offline environment fallback
            }

            string status = "valid";
            string statusMessage = untrustedRootOnly
                ? "Valid DSC certificate detected (ensure CCA Root CA is trusted on this machine)."
                : "Valid DSC certificate detected and ready for document signing.";

            if (isExpired)
            {
                status = "expired";
                statusMessage = nowUtc < notBefore
                    ? "Certificate is not yet valid."
                    : string.Format("Certificate expired on {0:dd-MMM-yyyy}.", cert.NotAfter);
            }
            else if (!hasPrivateKey)
            {
                status = "invalid";
                statusMessage = "Private key is unavailable on the USB token.";
            }
            else if (!suitable)
            {
                status = "invalid";
                statusMessage = "Certificate key usage is not suitable for digital document signing (requires DigitalSignature / NonRepudiation).";
            }
            else if (chainInvalid)
            {
                status = "invalid";
                statusMessage = chainNotes.Count > 0 ? string.Join(" ", chainNotes.ToArray()) : "Certificate failed chain/revocation validation.";
            }

            string provider = GetProviderName(cert);
            string publicKeyAlgorithm = GetPublicKeyAlgorithm(cert);
            int keySize = GetPublicKeySize(cert);
            var keyUsageList = GetKeyUsageList(cert);
            var ekuList = GetExtendedKeyUsageList(cert);
            string holderName = cert.GetNameInfo(X509NameType.SimpleName, false);
            if (string.IsNullOrEmpty(holderName)) holderName = cert.Subject;
            string issuerName = cert.GetNameInfo(X509NameType.SimpleName, true);
            if (string.IsNullOrEmpty(issuerName)) issuerName = cert.Issuer;

            return new Dictionary<string, object>
            {
                { "id", cert.Thumbprint },
                { "thumbprint", cert.Thumbprint },
                { "holderName", holderName },
                { "holderOrg", GetSubjectPart(cert.Subject, "O") ?? "" },
                { "holderDepartment", GetSubjectPart(cert.Subject, "OU") ?? "" },
                { "issuer", issuerName },
                { "issuerFull", cert.Issuer },
                { "serialNumber", cert.SerialNumber },
                { "validFrom", notBefore.ToString("O") },
                { "validTo", notAfter.ToString("O") },
                { "isExpired", isExpired },
                { "isSuitableForSigning", suitable },
                { "chainValid", !chainInvalid },
                { "chainWarning", untrustedRootOnly ? string.Join("; ", chainNotes.ToArray()) : "" },
                { "certificateType", GetCertificateType(cert) },
                { "keyUsage", keyUsageList.ToArray() },
                { "extendedKeyUsage", ekuList.ToArray() },
                { "publicKeyAlgorithm", publicKeyAlgorithm },
                { "keySize", keySize },
                { "certificatePurpose", suitable ? "Document / PDF Signing" : "Not suitable for document signing" },
                { "tokenName", provider },
                { "providerName", provider },
                { "privateKeyAvailable", hasPrivateKey },
                { "tokenSerial", cert.Thumbprint },
                { "isTokenConnected", true },
                { "requiresPin", true },
                { "status", status },
                { "statusMessage", statusMessage }
            };
        }

        private static List<string> DetectInstalledMiddleware()
        {
            var found = new List<string>();
            var searchRoots = new List<string>();
            try { searchRoots.Add(Environment.GetFolderPath(Environment.SpecialFolder.System)); } catch { }
            try { searchRoots.Add(Environment.GetFolderPath(Environment.SpecialFolder.SystemX86)); } catch { }
            try { searchRoots.Add(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles)); } catch { }
            try { searchRoots.Add(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86)); } catch { }
            try { searchRoots.Add(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)); } catch { }
            try
            {
                string programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
                if (!string.IsNullOrEmpty(programData)) searchRoots.Add(programData);
            }
            catch { }

            var uniqueRoots = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var root in searchRoots)
            {
                if (string.IsNullOrEmpty(root) || !uniqueRoots.Add(root)) continue;
                foreach (var dll in Pkcs11CandidateDlls)
                {
                    try
                    {
                        if (File.Exists(Path.Combine(root, dll)))
                        {
                            found.Add(Path.Combine(root, dll));
                            continue;
                        }
                        foreach (var match in Directory.GetFiles(root, dll, SearchOption.AllDirectories))
                        {
                            found.Add(match);
                        }
                    }
                    catch { }
                }
            }

            try
            {
                using (var cspKey = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography\Calais\SmartCard"))
                {
                    if (cspKey != null)
                    {
                        foreach (var name in cspKey.GetSubKeyNames())
                        {
                            if (name.IndexOf("mtoken", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                name.IndexOf("cryptoid", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                name.IndexOf("longmai", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                found.Add("Smart Card provider: " + name);
                            }
                        }
                    }
                }
            }
            catch { }

            return found;
        }

        private static string[] SubArray(string[] source, int start)
        {
            var result = new string[source.Length - start];
            Array.Copy(source, start, result, 0, result.Length);
            return result;
        }

        private static string GetSubjectPart(string subject, string key)
        {
            if (string.IsNullOrEmpty(subject)) return null;
            foreach (var raw in subject.Split(','))
            {
                var part = raw.Trim();
                if (part.StartsWith(key + "=", StringComparison.OrdinalIgnoreCase))
                {
                    return part.Substring(key.Length + 1).Trim().Trim('"');
                }
            }
            return null;
        }

        private static void ReadPdfSignatureLayout(
            byte[] pdf,
            out int firstLength,
            out int secondOffset,
            out int secondLength,
            out int contentsStart,
            out int contentsLength)
        {
            string text = Encoding.ASCII.GetString(pdf);
            var match = Regex.Match(text, @"/ByteRange \[ 0 (\d+) (\d+) (\d+) \]");
            if (!match.Success) throw new InvalidOperationException("Prepared PDF has no valid ByteRange.");

            firstLength = int.Parse(match.Groups[1].Value);
            secondOffset = int.Parse(match.Groups[2].Value);
            secondLength = int.Parse(match.Groups[3].Value);

            int contents = text.IndexOf("/Contents <", StringComparison.Ordinal);
            if (contents < 0) throw new InvalidOperationException("Prepared PDF has no signature placeholder.");

            contentsStart = contents + "/Contents <".Length;
            contentsLength = secondOffset - firstLength - 2;
        }

        private static string BytesToHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (byte b in bytes) sb.Append(b.ToString("X2"));
            return sb.ToString();
        }
    }
}

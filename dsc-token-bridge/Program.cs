using System.Buffers;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.Pkcs;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

const string certificateBridgeUrl = "http://127.0.0.1:17843";
const string signingBridgeUrl = "http://127.0.0.1:17844";
const string clientId = "Sikka-Accounts-VF03";
const string bridgeVersion = "1.2.0";
const string smartCardKspName = "Microsoft Smart Card Key Storage Provider";
var defaultAllowedOrigins = new[]
{
    "https://accounts.sikkaind.com",
    "http://localhost:9002",
    "http://127.0.0.1:9002"
};
var allowedOrigins = GetAllowedOrigins(defaultAllowedOrigins);
var bridgeUrls = CanBindLoopbackPort(17843)
    ? new[] { certificateBridgeUrl, signingBridgeUrl }
    : new[] { signingBridgeUrl };
var bridgeSessionId = Guid.NewGuid().ToString("N");
using var currentProcess = Process.GetCurrentProcess();
var processSessionId = currentProcess.SessionId;
if (!Environment.UserInteractive || processSessionId == 0)
{
    throw new InvalidOperationException("The DSC signer must run in the logged-in user's interactive Windows session.");
}
if (RuntimeInformation.ProcessArchitecture != Architecture.X64)
{
    throw new InvalidOperationException("The DSC signer must run as a 64-bit x64 process.");
}

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls(bridgeUrls);
builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = 64 * 1024 * 1024);

var app = builder.Build();
app.Use(async (context, next) =>
{
    var host = context.Request.Host;
    if (!string.Equals(host.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase) ||
        host.Port is not (17843 or 17844))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        await context.Response.WriteAsJsonAsync(new { error = "Host is not allowed by the local DSC bridge." });
        return;
    }

    var origin = context.Request.Headers.Origin.ToString();
    if (!string.IsNullOrEmpty(origin) && !IsAllowedOrigin(origin, allowedOrigins))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        await context.Response.WriteAsJsonAsync(new { error = "Origin is not allowed by the local DSC bridge." });
        return;
    }

    context.Response.Headers["Vary"] = "Origin";
    if (!string.IsNullOrEmpty(origin))
    {
        context.Response.Headers["Access-Control-Allow-Origin"] = origin;
    }

    if (HttpMethods.IsOptions(context.Request.Method))
    {
        context.Response.Headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
        context.Response.Headers["Access-Control-Allow-Headers"] =
            "Content-Type, Cache-Control, X-Sikka-Dsc-Client, X-Sikka-Bridge-Session";
        context.Response.Headers["Access-Control-Allow-Private-Network"] = "true";
        context.Response.StatusCode = StatusCodes.Status204NoContent;
        return;
    }

    await next();
});
var pinStoreLock = new SemaphoreSlim(1, 1);

app.MapGet("/health", (HttpContext context) => Results.Ok(new
{
    success = true,
    service = "Sikka DSC Windows Certificate Store Signer",
    version = bridgeVersion,
    status = "online",
    bridgeSessionId,
    platform = "win32",
    processArchitecture = RuntimeInformation.ProcessArchitecture.ToString(),
    userInteractive = Environment.UserInteractive,
    sessionId = processSessionId,
    port = context.Request.Host.Port,
    certificateSource = "Windows Certificate Store",
    signing = new { windowsStore = true }
}));

app.MapGet("/certificates", (HttpContext context, bool? all) =>
{
    if (!IsAuthorizedBridgeRequest(context, clientId, bridgeSessionId))
    {
        return Results.Json(new { error = "Unauthorized local bridge request." }, statusCode: StatusCodes.Status401Unauthorized);
    }

    using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
    store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
    var scannedAt = DateTimeOffset.UtcNow;
    var certificates = new List<Dictionary<string, object?>>();
    foreach (var certificate in store.Certificates)
    {
        using (certificate)
        {
            certificates.Add(AssessCertificate(certificate, scannedAt));
        }
    }

    var allCertificates = certificates.ToArray();
    var usableCertificates = allCertificates
        .Where(certificate => certificate["usable"] is true)
        .ToArray();
    var includeAll = all == true;
    return Results.Ok(new
    {
        success = true,
        source = "Windows Certificate Store",
        store = "CurrentUser\\My",
        scannedAt = scannedAt.ToString("O"),
        total = allCertificates.Length,
        usableCount = usableCertificates.Length,
        hiddenCount = allCertificates.Length - usableCertificates.Length,
        certificates = includeAll ? allCertificates : usableCertificates
    });
});

app.MapGet("/pin/status", async (HttpContext context, string? thumbprint) =>
{
    if (!IsAuthorizedBridgeRequest(context, clientId, bridgeSessionId))
    {
        return Results.Json(new { error = "Unauthorized local bridge request." }, statusCode: StatusCodes.Status401Unauthorized);
    }

    var normalizedThumbprint = NormalizeThumbprint(thumbprint);
    if (normalizedThumbprint is null)
    {
        return Results.Json(new { error = "A valid certificate thumbprint is required." }, statusCode: StatusCodes.Status400BadRequest);
    }

    await pinStoreLock.WaitAsync(context.RequestAborted);
    try
    {
        var records = await ReadSavedPinsAsync();
        if (records.TryGetValue(normalizedThumbprint, out var savedPin))
        {
            return (IResult)Results.Ok(new { saved = true, savedAt = savedPin.SavedAt });
        }
        return (IResult)Results.Ok(new { saved = false, savedAt = (string?)null });
    }
    finally
    {
        pinStoreLock.Release();
    }
});

app.MapPost("/pin", async (HttpContext context) =>
{
    if (!IsAuthorizedBridgeRequest(context, clientId, bridgeSessionId))
    {
        return Results.Json(new { error = "Unauthorized local bridge request." }, statusCode: StatusCodes.Status401Unauthorized);
    }

    PinRequest? request;
    try
    {
        request = await JsonSerializer.DeserializeAsync<PinRequest>(
            context.Request.Body,
            new JsonSerializerOptions
            {
                PropertyNameCaseInsensitive = true,
                Converters = { new PinBufferJsonConverter() }
            },
            context.RequestAborted);
    }
    catch (JsonException)
    {
        return BadRequest("Invalid PIN save request.", "INVALID_REQUEST");
    }

    if (request is null)
    {
        return BadRequest("certificateId and pin are required.", "INVALID_REQUEST");
    }

    var thumbprint = NormalizeThumbprint(request.CertificateId);
    var pin = TrimPin(request.Pin);
    if (thumbprint is null || pin.Length == 0)
    {
        ClearPin(request.Pin);
        ClearPin(pin);
        return BadRequest("Select a certificate and enter a PIN before saving.", "INVALID_REQUEST");
    }
    if (pin.All(character => character is '*' or '\u2022' or '\u25CF'))
    {
        ClearPin(request.Pin);
        ClearPin(pin);
        return BadRequest("Type the actual smart-card PIN; a masked placeholder cannot be saved.", "INVALID_PIN_VALUE");
    }

    try
    {
        using var certificate = FindCurrentUserCertificate(thumbprint);
        if (certificate is null)
        {
            return Results.Json(new
            {
                error = "The selected certificate was not found in Windows CurrentUser\\My.",
                code = "CERTIFICATE_NOT_FOUND"
            }, statusCode: StatusCodes.Status404NotFound);
        }

        try
        {
            ValidateSigningCertificate(certificate);
        }
        catch (SigningValidationException exception)
        {
            return BadRequest(exception.Message, exception.Code);
        }
        var testContent = Encoding.UTF8.GetBytes($"Sikka DSC PIN verification:{thumbprint}");
        try
        {
            var testSignature = CreateCmsSignature(app.Logger, certificate, testContent, pin);
            CryptographicOperations.ZeroMemory(testSignature);
        }
        catch (CryptographicException exception)
        {
            var failure = GetSigningFailure(exception, pinWasProvided: true, isPinSave: true);
            return BadRequest(failure.Message, failure.Code);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(testContent);
        }

        var pinBytes = Encoding.Unicode.GetBytes(pin);
        var entropy = Encoding.UTF8.GetBytes(thumbprint);
        byte[] protectedPin;
        try
        {
            protectedPin = ProtectedData.Protect(pinBytes, entropy, DataProtectionScope.CurrentUser);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(pinBytes);
            CryptographicOperations.ZeroMemory(entropy);
        }

        try
        {
            await pinStoreLock.WaitAsync(context.RequestAborted);
            try
            {
                var records = await ReadSavedPinsAsync();
                var savedAt = DateTimeOffset.UtcNow.ToString("O");
                records[thumbprint] = new SavedPinRecord(Convert.ToBase64String(protectedPin), savedAt);
                await WriteSavedPinsAsync(records);
                return Results.Ok(new { saved = true, savedAt });
            }
            finally
            {
                pinStoreLock.Release();
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(protectedPin);
        }
    }
    catch (CryptographicException exception)
    {
        LogSigningFailure(app.Logger, exception, null, pinWasSupplied: true);
        return BadRequest("Windows could not securely save the PIN for this certificate.", "PIN_SAVE_FAILED");
    }
    finally
    {
        ClearPin(request.Pin);
        ClearPin(pin);
    }
})
.WithName("SaveCertificatePin")
.WithSummary("Verifies and securely saves a smart-card PIN for the selected certificate");

app.MapDelete("/pin", async (HttpContext context, string? certificateId) =>
{
    if (!IsAuthorizedBridgeRequest(context, clientId, bridgeSessionId))
    {
        return Results.Json(new { error = "Unauthorized local bridge request." }, statusCode: StatusCodes.Status401Unauthorized);
    }

    var thumbprint = NormalizeThumbprint(certificateId);
    if (thumbprint is null)
    {
        return Results.Json(new { error = "A valid certificate thumbprint is required." }, statusCode: StatusCodes.Status400BadRequest);
    }

    await pinStoreLock.WaitAsync(context.RequestAborted);
    try
    {
        var records = await ReadSavedPinsAsync();
        var removed = records.Remove(thumbprint);
        if (removed)
        {
            await WriteSavedPinsAsync(records);
        }
        return (IResult)Results.Ok(new { saved = false, savedAt = (string?)null });
    }
    finally
    {
        pinStoreLock.Release();
    }
});

async Task<IResult> SignPreparedPdf(HttpContext context)
{
    if (!IsAuthorizedBridgeRequest(context, clientId, bridgeSessionId))
    {
        return Results.Json(new
        {
            error = "Unauthorized local bridge request. Re-initialize the DSC bridge session.",
            code = "UNAUTHORIZED"
        }, statusCode: StatusCodes.Status401Unauthorized);
    }

    SignPdfRequest? request;
    try
    {
        request = await JsonSerializer.DeserializeAsync<SignPdfRequest>(
            context.Request.Body,
            new JsonSerializerOptions
            {
                PropertyNameCaseInsensitive = true,
            },
            context.RequestAborted);
    }
    catch (JsonException)
    {
        return BadRequest("Invalid signing request.", "INVALID_REQUEST");
    }

    if (request is null || string.IsNullOrWhiteSpace(request.CertificateId) ||
        string.IsNullOrWhiteSpace(request.PreparedPdfBase64))
    {
        return BadRequest("certificateId and preparedPdfBase64 are required.", "INVALID_REQUEST");
    }

    var thumbprint = NormalizeThumbprint(request.CertificateId);
        if (thumbprint is null)
        {
            return BadRequest("A valid certificate thumbprint is required.", "INVALID_REQUEST");
        }

        using var certificate = FindCurrentUserCertificate(thumbprint);
        if (certificate is null)
        {
            return Results.Json(new
            {
                error = "The selected certificate was not found in Windows CurrentUser\\My.",
                code = "CERTIFICATE_NOT_FOUND"
            }, statusCode: StatusCodes.Status404NotFound);
        }

        try
        {
            ValidateSigningCertificate(certificate);
        }
        catch (SigningValidationException exception)
        {
            return BadRequest(exception.Message, exception.Code);
        }

        byte[] pdf;
        try
        {
            pdf = Convert.FromBase64String(request.PreparedPdfBase64);
        }
        catch (FormatException)
        {
            return BadRequest("The prepared PDF is not valid Base64 data.", "INVALID_PDF");
        }

        PdfSignatureLayout layout;
        try
        {
            layout = ReadPdfSignatureLayout(pdf);
        }
        catch (InvalidDataException)
        {
            return BadRequest("The prepared PDF has an invalid signature placeholder.", "INVALID_PDF");
        }

        var bytesToSign = new byte[layout.FirstLength + layout.SecondLength];
        Buffer.BlockCopy(pdf, 0, bytesToSign, 0, layout.FirstLength);
        Buffer.BlockCopy(pdf, layout.SecondOffset, bytesToSign, layout.FirstLength, layout.SecondLength);

        char[]? savedPin = null;
        try
        {
            savedPin = await LoadSavedPinAsync(thumbprint, pinStoreLock);
        }
        catch (CryptographicException exception)
        {
            LogSigningFailure(app.Logger, exception, certificate, pinWasSupplied: false);
            return BadRequest("The saved PIN could not be decrypted. Remove it and save it again in DSC Settings.", "SAVED_PIN_UNAVAILABLE");
        }

        byte[] cmsBytes;
        try
        {
            cmsBytes = CreateCmsSignature(app.Logger, certificate, bytesToSign, savedPin ?? Array.Empty<char>());
        }
        catch (CmsSelfCheckException exception)
        {
            app.Logger.LogError(
                "Generated CMS self-check failed. Code={Code}, InnerExceptionType={InnerExceptionType}, HResult=0x{HResult:X8}",
                exception.Code,
                exception.InnerException?.GetType().Name ?? "None",
                unchecked((uint)(exception.InnerException?.HResult ?? exception.HResult)));
            return BadRequest(exception.Message, exception.Code);
        }
        catch (CryptographicException exception)
        {
            var failure = GetSigningFailure(exception, savedPin is { Length: > 0 }, isPinSave: false);
            return BadRequest(failure.Message, failure.Code);
        }
        finally
        {
            ClearPin(savedPin);
            CryptographicOperations.ZeroMemory(bytesToSign);
        }

        var cmsHex = Convert.ToHexString(cmsBytes);
        if (cmsHex.Length > layout.ContentsLength)
        {
            return BadRequest("The token signature is larger than the PDF signature placeholder.", "SIGNATURE_TOO_LARGE");
        }

        var paddedCms = Encoding.ASCII.GetBytes(cmsHex.PadRight(layout.ContentsLength, '0'));
        Buffer.BlockCopy(paddedCms, 0, pdf, layout.ContentsStart, layout.ContentsLength);
        CryptographicOperations.ZeroMemory(paddedCms);

    return Results.Ok(new
    {
        signedPdfBase64 = Convert.ToBase64String(pdf),
        certificateId = certificate.Thumbprint,
        serialNumber = certificate.SerialNumber,
        holderName = certificate.GetNameInfo(X509NameType.SimpleName, false),
        issuer = certificate.Issuer,
        signatureVerified = true
    });
}

app.MapPost("/sign", (Delegate)SignPreparedPdf)
    .WithName("SignPreparedPdf")
    .WithSummary("Signs a prepared PDF using a Windows Certificate Store private key")
    .WithDescription("Signs the prepared PDF ByteRange with detached SHA-256 CMS and embeds the signature in the PDF.")
    .Produces(StatusCodes.Status200OK)
    .Produces(StatusCodes.Status400BadRequest)
    .Produces(StatusCodes.Status401Unauthorized)
    .Produces(StatusCodes.Status404NotFound);
app.MapPost("/sign-pdf", (Delegate)SignPreparedPdf);

app.Run();

static IResult BadRequest(string message, string code) =>
    Results.Json(new { error = message, code }, statusCode: StatusCodes.Status400BadRequest);

static bool CanBindLoopbackPort(int port)
{
    try
    {
        using var listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        return true;
    }
    catch (SocketException)
    {
        return false;
    }
}

static string[] GetAllowedOrigins(string[] defaults)
{
    var configured = Environment.GetEnvironmentVariable("DSC_ALLOWED_ORIGINS");
    var origins = string.IsNullOrWhiteSpace(configured)
        ? defaults
        : configured.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    return origins.Select(origin =>
    {
        if (origin.Contains('*') ||
            !Uri.TryCreate(origin, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
            !string.IsNullOrEmpty(uri.UserInfo) ||
            uri.AbsolutePath != "/" ||
            !string.IsNullOrEmpty(uri.Query) ||
            !string.IsNullOrEmpty(uri.Fragment))
        {
            throw new InvalidOperationException("DSC_ALLOWED_ORIGINS must contain exact HTTP or HTTPS origins only.");
        }

        return uri.GetLeftPart(UriPartial.Authority);
    }).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
}

static bool IsAllowedOrigin(string origin, string[] allowedOrigins)
{
    if (!Uri.TryCreate(origin, UriKind.Absolute, out var uri) ||
        (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
        !string.IsNullOrEmpty(uri.UserInfo) ||
        uri.AbsolutePath != "/" ||
        !string.IsNullOrEmpty(uri.Query) ||
        !string.IsNullOrEmpty(uri.Fragment))
    {
        return false;
    }

    return allowedOrigins.Contains(uri.GetLeftPart(UriPartial.Authority), StringComparer.OrdinalIgnoreCase);
}

static Dictionary<string, object?> AssessCertificate(X509Certificate2 certificate, DateTimeOffset scannedAt)
{
    var validFrom = new DateTimeOffset(certificate.NotBefore.ToUniversalTime());
    var validTo = new DateTimeOffset(certificate.NotAfter.ToUniversalTime());
    var daysRemaining = (int)Math.Floor((validTo - scannedAt).TotalDays);
    var keyUsageExtension = certificate.Extensions.OfType<X509KeyUsageExtension>().FirstOrDefault();
    var keyUsage = keyUsageExtension?.KeyUsages.ToString()
        .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries) ?? [];
    var reasons = new List<string>();
    var warnings = new List<string>();
    var expired = validTo < scannedAt;
    var notYetValid = validFrom > scannedAt;
    var selfSigned = string.Equals(certificate.Subject, certificate.Issuer, StringComparison.OrdinalIgnoreCase);
    var hasPrivateKey = certificate.HasPrivateKey;
    var allowsSigning = AllowsDigitalSigning(certificate);

    if (expired) reasons.Add("Certificate has expired.");
    if (notYetValid) reasons.Add("Certificate is not yet valid.");
    if (selfSigned) reasons.Add("Certificate is self-signed.");
    if (!hasPrivateKey) reasons.Add("Certificate has no accessible private key.");
    if (!allowsSigning) reasons.Add("Certificate key usage does not permit digital signing.");
    if (daysRemaining is >= 0 and <= 30) warnings.Add($"Certificate expires in {daysRemaining} day(s).");

    var usable = reasons.Count == 0;
    return new Dictionary<string, object?>
    {
        ["id"] = certificate.Thumbprint,
        ["thumbprint"] = certificate.Thumbprint,
        ["serialNumber"] = certificate.SerialNumber,
        ["holder"] = certificate.GetNameInfo(X509NameType.SimpleName, false),
        ["subject"] = certificate.Subject,
        ["issuer"] = certificate.Issuer,
        ["issuerName"] = certificate.GetNameInfo(X509NameType.SimpleName, true),
        ["validFrom"] = validFrom.ToString("O", System.Globalization.CultureInfo.InvariantCulture),
        ["validTo"] = validTo.ToString("O", System.Globalization.CultureInfo.InvariantCulture),
        ["daysRemaining"] = daysRemaining,
        ["keyUsage"] = keyUsage,
        ["hasPrivateKey"] = hasPrivateKey,
        ["selfSigned"] = selfSigned,
        ["status"] = expired ? "expired" : usable ? "valid" : "invalid",
        ["usable"] = usable,
        ["reasons"] = reasons,
        ["warnings"] = warnings
    };
}

static bool IsAuthorizedBridgeRequest(HttpContext context, string expectedClientId, string expectedSessionId) =>
    string.Equals(context.Request.Headers["X-Sikka-Dsc-Client"], expectedClientId, StringComparison.Ordinal) &&
    string.Equals(context.Request.Headers["X-Sikka-Bridge-Session"], expectedSessionId, StringComparison.Ordinal);

static X509Certificate2? FindCurrentUserCertificate(string thumbprint)
{
    var target = thumbprint.Replace(" ", "", StringComparison.Ordinal).Trim();
    using var store = new X509Store(StoreName.My, StoreLocation.CurrentUser);
    store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);

    var certificates = store.Certificates;
    try
    {
        foreach (var certificate in certificates)
        {
            if (string.Equals(certificate.Thumbprint, target, StringComparison.OrdinalIgnoreCase))
            {
                return new X509Certificate2(certificate);
            }
        }
    }
    finally
    {
        foreach (var certificate in certificates)
        {
            certificate.Dispose();
        }
    }

    return null;
}

static bool AllowsDigitalSigning(X509Certificate2 certificate)
{
    var keyUsage = certificate.Extensions.OfType<X509KeyUsageExtension>().FirstOrDefault();
    return keyUsage is not null &&
        (keyUsage.KeyUsages & (X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.NonRepudiation)) != 0;
}

static void ValidateSigningCertificate(X509Certificate2 certificate)
{
    var now = DateTime.UtcNow;
    if (certificate.NotAfter.ToUniversalTime() <= now)
    {
        throw new SigningValidationException("The selected DSC certificate has expired.", "CERTIFICATE_EXPIRED");
    }
    if (certificate.NotBefore.ToUniversalTime() > now)
    {
        throw new SigningValidationException("The selected DSC certificate is not yet valid.", "CERTIFICATE_NOT_YET_VALID");
    }
    if (!certificate.HasPrivateKey)
    {
        throw new SigningValidationException("The selected certificate has no accessible private key.", "PRIVATE_KEY_UNAVAILABLE");
    }
    if (!AllowsDigitalSigning(certificate))
    {
        throw new SigningValidationException("The selected certificate key usage does not permit digital signing.", "KEY_USAGE_INVALID");
    }
}

static byte[] CreateCmsSignature(
    ILogger logger,
    X509Certificate2 certificate,
    byte[] bytesToSign,
    char[] pin)
{
    RSA? privateKey = null;
    try
    {
        privateKey = certificate.GetRSAPrivateKey();
        if (privateKey is null)
        {
            throw new CryptographicException("The selected certificate does not expose an RSA private key.");
        }

        if (privateKey is not RSACng cng)
        {
            throw new SigningProviderNotSupportedException(
                $"The selected key is not a CNG key. Signing requires {smartCardKspName}.");
        }
        var providerName = cng.Key.Provider?.Provider ?? "Unknown";
        if (!string.Equals(providerName, smartCardKspName, StringComparison.OrdinalIgnoreCase))
        {
            throw new SigningProviderNotSupportedException(
                $"The selected key provider is '{providerName}'. Signing requires {smartCardKspName}.");
        }

        if (pin.Length > 0)
        {
            var pinBytes = new byte[(pin.Length + 1) * sizeof(char)];
            try
            {
                Encoding.Unicode.GetBytes(pin.AsSpan(), pinBytes.AsSpan(0, pin.Length * sizeof(char)));
                cng.Key.SetProperty(new CngProperty("SmartCardPin", pinBytes, CngPropertyOptions.None));
            }
            finally
            {
                CryptographicOperations.ZeroMemory(pinBytes);
            }
        }

        var signer = new CmsSigner(
            SubjectIdentifierType.IssuerAndSerialNumber,
            certificate,
            privateKey)
        {
            DigestAlgorithm = new Oid("2.16.840.1.101.3.4.2.1"),
            IncludeOption = X509IncludeOption.WholeChain,
        };
        signer.SignedAttributes.Add(new Pkcs9SigningTime());

        var cms = new SignedCms(new ContentInfo(bytesToSign), detached: true);
        cms.ComputeSignature(signer, silent: pin.Length > 0);
        var encoded = cms.Encode();

        var verification = new SignedCms(new ContentInfo(bytesToSign), detached: true);
        verification.Decode(encoded);
        try
        {
            verification.CheckSignature(verifySignatureOnly: true);
        }
        catch (CryptographicException exception)
        {
            throw new CmsSelfCheckException(
                "Generated CMS self-check failed: detached signature verification did not pass.",
                "CMS_SELF_CHECK_SIGNATURE_FAILED",
                exception);
        }

        if (verification.SignerInfos.Count != 1)
        {
            throw new CmsSelfCheckException(
                "Generated CMS self-check failed: expected exactly one signer.",
                "CMS_SELF_CHECK_SIGNER_COUNT_INVALID");
        }

        var signedAttributeOids = verification.SignerInfos[0].SignedAttributes
            .Cast<CryptographicAttributeObject>()
            .Select(attribute => attribute.Oid?.Value)
            .ToHashSet(StringComparer.Ordinal);
        var requiredAttributeOids = new[]
        {
            "1.2.840.113549.1.9.3",
            "1.2.840.113549.1.9.4",
            "1.2.840.113549.1.9.5",
        };
        var missingAttributeOids = requiredAttributeOids
            .Where(oid => !signedAttributeOids.Contains(oid))
            .ToArray();
        if (missingAttributeOids.Length > 0)
        {
            throw new CmsSelfCheckException(
                $"Generated CMS self-check failed: missing signed attribute OID(s): {string.Join(", ", missingAttributeOids)}.",
                "CMS_SELF_CHECK_ATTRIBUTES_MISSING");
        }

        return encoded;
    }
    catch (CryptographicException exception)
    {
        LogSigningFailure(logger, exception, certificate, pin.Length > 0, privateKey);
        throw;
    }
    finally
    {
        privateKey?.Dispose();
    }
}

static SigningFailure GetSigningFailure(CryptographicException exception, bool pinWasProvided, bool isPinSave)
{
    var hResult = unchecked((uint)exception.HResult);
    var message = exception.Message.ToLowerInvariant();

    if (exception is SigningProviderNotSupportedException)
    {
        return new SigningFailure("KEY_PROVIDER_UNSUPPORTED", exception.Message);
    }
    if (hResult is 0x8010006E or 0x80100002 or 0x800704C7 ||
        message.Contains("cancelled") || message.Contains("canceled"))
    {
        return new SigningFailure("USER_CANCELLED_PIN", "The Windows PIN prompt was cancelled. No retry was attempted.");
    }
    if (hResult == 0x8010006C || message.Contains("pin blocked") || message.Contains("chv blocked"))
    {
        return new SigningFailure("PIN_BLOCKED", "The smart-card PIN is blocked. Do not retry; contact your certificate provider.");
    }
    if (hResult == 0x8010006B ||
        (pinWasProvided && (message.Contains("incorrect pin") || message.Contains("wrong pin") ||
            message.Contains("invalid pin") || message.Contains("bad pin"))))
    {
        return new SigningFailure(
            "PIN_INCORRECT",
            isPinSave
                ? "The PIN was rejected. Verify it and try saving again; no retry was attempted."
                : "The saved PIN was rejected. Update it in DSC Settings; no automatic retry was attempted.");
    }
    if (hResult is 0x8010000C or 0x80100017 or 0x8010002E ||
        message.Contains("no smart card") || message.Contains("not connected") ||
        message.Contains("reader unavailable"))
    {
        return new SigningFailure("TOKEN_NOT_CONNECTED", "The certificate's smart-card token is not connected or available.");
    }
    if (hResult == 0x80090016 || hResult == 0x8009000D ||
        message.Contains("keyset does not exist") || message.Contains("key not found") ||
        message.Contains("no private key"))
    {
        return new SigningFailure("KEY_CONTAINER_NOT_FOUND", "The private-key container for this certificate was not found. Confirm this is the token-backed certificate.");
    }
    if (hResult == 0x80090010)
    {
        return new SigningFailure("KEY_ACCESS_DENIED", "Windows denied access to the smart-card private key. Check the logged-in user session and certificate provider.");
    }
    if (hResult == 0x80090022 || message.Contains("silent context"))
    {
        return new SigningFailure(
            "PIN_SILENT_MODE_UNSUPPORTED",
            "This provider cannot use the saved PIN silently. Remove the saved PIN in DSC Settings and sign again to use the Windows prompt.");
    }
    if (pinWasProvided)
    {
        return new SigningFailure(
            "PIN_REJECTED",
            isPinSave
                ? "The smart-card provider could not verify this PIN. Check the PIN and provider, then try saving once more."
                : "The provider could not use the saved PIN. Change or remove it in DSC Settings; no automatic retry was attempted.");
    }
    return new SigningFailure("SIGNING_FAILED", "Windows could not sign with the selected certificate.");
}

static PdfSignatureLayout ReadPdfSignatureLayout(byte[] pdf)
{
    var text = Encoding.ASCII.GetString(pdf);
    var match = Regex.Match(text, @"/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)\s*\]");
    if (!match.Success ||
        !int.TryParse(match.Groups[1].Value, out var firstLength) ||
        !int.TryParse(match.Groups[2].Value, out var secondOffset) ||
        !int.TryParse(match.Groups[3].Value, out var secondLength))
    {
        throw new InvalidDataException();
    }

    var contentsTag = "/Contents <";
    var contentsPosition = text.IndexOf(contentsTag, match.Index, StringComparison.Ordinal);
    if (firstLength <= 0 || secondOffset <= firstLength || secondLength < 0 ||
        secondOffset > pdf.Length || secondLength > pdf.Length - secondOffset ||
        contentsPosition < 0)
    {
        throw new InvalidDataException();
    }

    var contentsStart = contentsPosition + contentsTag.Length;
    var contentsEnd = text.IndexOf('>', contentsStart);
    if (contentsEnd < contentsStart)
    {
        throw new InvalidDataException();
    }

    var contentsLength = contentsEnd - contentsStart;
    if (contentsLength <= 0 ||
        firstLength != contentsStart - 1 ||
        secondOffset != contentsEnd + 1 ||
        secondOffset + secondLength != pdf.Length)
    {
        throw new InvalidDataException();
    }

    return new PdfSignatureLayout(firstLength, secondOffset, secondLength, contentsStart, contentsLength);
}

static void ClearPin(char[]? pin)
{
    if (pin is { Length: > 0 })
    {
        CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(pin.AsSpan()));
    }
}

static char[] TrimPin(char[]? pin)
{
    if (pin is null || pin.Length == 0)
    {
        return Array.Empty<char>();
    }

    var start = 0;
    var end = pin.Length;
    while (start < end && char.IsWhiteSpace(pin[start])) start++;
    while (end > start && char.IsWhiteSpace(pin[end - 1])) end--;
    var trimmed = pin.AsSpan(start, end - start).ToArray();
    ClearPin(pin);
    return trimmed;
}

static string? NormalizeThumbprint(string? thumbprint)
{
    if (string.IsNullOrWhiteSpace(thumbprint)) return null;
    var normalized = thumbprint.Replace(" ", "", StringComparison.Ordinal).Trim().ToUpperInvariant();
    return normalized.Length is >= 40 and <= 128 &&
        normalized.Length % 2 == 0 &&
        Regex.IsMatch(normalized, "^[0-9A-F]+$", RegexOptions.CultureInvariant)
        ? normalized
        : null;
}

static string PinStorePath()
{
    var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    if (string.IsNullOrWhiteSpace(localAppData))
    {
        throw new IOException("Windows Local Application Data is unavailable.");
    }
    return Path.Combine(localAppData, "SikkaDscBridge", "saved-pins.json");
}

static async Task<Dictionary<string, SavedPinRecord>> ReadSavedPinsAsync()
{
    var path = PinStorePath();
    if (!File.Exists(path))
    {
        return new Dictionary<string, SavedPinRecord>(StringComparer.OrdinalIgnoreCase);
    }

    await using var stream = File.OpenRead(path);
    var persisted = await JsonSerializer.DeserializeAsync<Dictionary<string, SavedPinRecord>>(stream);
    return persisted is null
        ? new Dictionary<string, SavedPinRecord>(StringComparer.OrdinalIgnoreCase)
        : new Dictionary<string, SavedPinRecord>(persisted, StringComparer.OrdinalIgnoreCase);
}

static async Task WriteSavedPinsAsync(Dictionary<string, SavedPinRecord> pins)
{
    var path = PinStorePath();
    var directory = Path.GetDirectoryName(path) ??
        throw new IOException("Windows DSC PIN storage directory is unavailable.");
    Directory.CreateDirectory(directory);

    var temporaryPath = $"{path}.{Guid.NewGuid():N}.tmp";
    try
    {
        await File.WriteAllTextAsync(temporaryPath, JsonSerializer.Serialize(pins));
        File.Move(temporaryPath, path, overwrite: true);
    }
    finally
    {
        if (File.Exists(temporaryPath))
        {
            File.Delete(temporaryPath);
        }
    }
}

static async Task<char[]?> LoadSavedPinAsync(string thumbprint, SemaphoreSlim pinStoreLock)
{
    await pinStoreLock.WaitAsync();
    try
    {
        var records = await ReadSavedPinsAsync();
        if (!records.TryGetValue(thumbprint, out var savedPin))
        {
            return null;
        }

        var protectedPin = Convert.FromBase64String(savedPin.ProtectedPin);
        var entropy = Encoding.UTF8.GetBytes(thumbprint);
        byte[] pinBytes;
        try
        {
            pinBytes = ProtectedData.Unprotect(protectedPin, entropy, DataProtectionScope.CurrentUser);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(protectedPin);
            CryptographicOperations.ZeroMemory(entropy);
        }

        try
        {
            return Encoding.Unicode.GetChars(pinBytes);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(pinBytes);
        }
    }
    finally
    {
        pinStoreLock.Release();
    }
}

static void LogSigningFailure(
    ILogger logger,
    CryptographicException exception,
    X509Certificate2? certificate,
    bool pinWasSupplied,
    RSA? activeKey = null)
{
    var provider = "Unknown";
    var keyType = "Unknown";
    try
    {
        using var discoveredKey = activeKey is null ? certificate?.GetRSAPrivateKey() : null;
        var key = activeKey ?? discoveredKey;
        switch (key)
        {
            case RSACng cng:
                provider = cng.Key.Provider?.Provider ?? "Unknown";
                keyType = "CNG";
                break;
            case RSACryptoServiceProvider csp:
                provider = csp.CspKeyContainerInfo?.ProviderName ?? "Unknown";
                keyType = "Legacy CSP";
                break;
        }
    }
    catch
    {
        // Keep the original provider failure details without exposing request data.
    }

    logger.LogError(
        "DSC cryptographic operation failed. ExceptionType={ExceptionType} HResult=0x{HResult:X8} Provider={Provider} KeyType={KeyType} PinWasSupplied={PinWasSupplied}",
        exception.GetType().FullName,
        unchecked((uint)exception.HResult),
        provider,
        keyType,
        pinWasSupplied);
}

internal sealed record SignPdfRequest
{
    [JsonPropertyName("certificateId")]
    public required string CertificateId { get; init; }

    [JsonPropertyName("preparedPdfBase64")]
    public required string PreparedPdfBase64 { get; init; }

}

internal sealed record PinRequest
{
    [JsonPropertyName("certificateId")]
    public required string CertificateId { get; init; }

    [JsonPropertyName("pin")]
    [JsonConverter(typeof(PinBufferJsonConverter))]
    public char[]? Pin { get; init; }
}

internal sealed class PinBufferJsonConverter : JsonConverter<char[]>
{
    public override char[]? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.Null) return null;
        if (reader.TokenType != JsonTokenType.String) throw new JsonException("pin must be a string.");

        var maxLength = reader.HasValueSequence
            ? checked((int)reader.ValueSequence.Length)
            : reader.ValueSpan.Length;
        var rented = ArrayPool<char>.Shared.Rent(Math.Max(maxLength, 1));
        try
        {
            var length = reader.CopyString(rented);
            return rented.AsSpan(0, length).ToArray();
        }
        finally
        {
            Array.Clear(rented, 0, rented.Length);
            ArrayPool<char>.Shared.Return(rented);
        }
    }

    public override void Write(Utf8JsonWriter writer, char[] value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.AsSpan());
}

internal sealed record PdfSignatureLayout(
    int FirstLength,
    int SecondOffset,
    int SecondLength,
    int ContentsStart,
    int ContentsLength);

internal sealed record SigningFailure(string Code, string Message);

internal sealed record SavedPinRecord(
    [property: JsonPropertyName("protectedPin")] string ProtectedPin,
    [property: JsonPropertyName("savedAt")] string SavedAt);

internal sealed class SigningValidationException(string message, string code) : Exception(message)
{
    public string Code { get; } = code;
}

internal sealed class CmsSelfCheckException(
    string message,
    string code,
    Exception? innerException = null) : Exception(message, innerException)
{
    public string Code { get; } = code;
}

internal sealed class SigningProviderNotSupportedException(string message) : CryptographicException(message)
{
}

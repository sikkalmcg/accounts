"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Save,
  Search,
  Settings,
  ShieldAlert,
  TestTube2,
  Usb,
  X,
  XCircle,
} from "lucide-react";
import type { DscCertificate } from "@/lib/dsc-types";
import {
  detectLocalDscTokens,
  detectLocalDscSigningCapability,
  getSavedDscPinStatus,
  getSavedDscCertificateId,
  isUsableWindowsStoreCertificate,
  removeDscPin,
  saveDefaultDscCertificateId,
  saveDscPin,
  testDscCertificateConnection,
  type DscConnectionTestResult,
  type DscSavedPinStatus,
  type DscSigningCapability,
} from "@/lib/dsc-token-bridge";

interface DscSigningDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onCertificateUpdated?: (certificates: DscCertificate[], selectedCert: DscCertificate | null) => void;
}

const formatDate = (isoString?: string) => {
  if (!isoString) return "N/A";
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return isoString;
    return d.toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  } catch {
    return isoString;
  }
};

const formatDateTime = (isoString?: string | null) => {
  if (!isoString) return "N/A";
  const date = new Date(isoString);
  return Number.isNaN(date.getTime())
    ? isoString
    : date.toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
};

function matchesCertificateSearch(cert: DscCertificate, query: string): boolean {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return true;
  return (
    cert.holderName?.toLowerCase().includes(normalizedQuery) ||
    cert.serialNumber?.toLowerCase().includes(normalizedQuery) ||
    cert.issuer?.toLowerCase().includes(normalizedQuery) ||
    false
  );
}

export function isInvoiceIrnComplete(inv: any): { complete: boolean; reason?: string } {
  if (!inv) return { complete: false, reason: "Invoice not found." };
  if (String(inv.status || "").toLowerCase() === "cancelled") {
    return { complete: false, reason: "Invoice is Cancelled." };
  }
  if (String(inv.docType || "").trim().toUpperCase() === "NON-TAX INVOICE") {
    return { complete: false, reason: "Non-Tax invoices do not have an IRN." };
  }
  const irnStatus = String(inv.irnStatus || "").trim().toLowerCase();
  if (["pending", "failed", "incomplete", "cancelled"].includes(irnStatus)) {
    return { complete: false, reason: `IRN Status is ${inv.irnStatus}.` };
  }
  const irn = String(inv.irnNumber || "").trim();
  if (!irn || irn.length < 10) {
    return { complete: false, reason: "IRN Status is Pending / IRN is missing." };
  }
  if (!inv.invoiceNumber || !Array.isArray(inv.items) || inv.items.length === 0) {
    return { complete: false, reason: "Invoice document data is incomplete." };
  }
  return { complete: true };
}

export function getCertDisplayStatus(cert?: DscCertificate | null): "Valid" | "Expired" | "Invalid" {
  if (!cert) return "Invalid";
  const isWindowsStoreCertificate = cert.certificateSource === "windows_store";
  if (
    cert.isExpired ||
    cert.status === "expired" ||
    (isWindowsStoreCertificate &&
      Number.isFinite(Date.parse(cert.validTo)) &&
      Date.parse(cert.validTo) <= Date.now())
  ) return "Expired";
  if (isWindowsStoreCertificate) {
    return isUsableWindowsStoreCertificate(cert) ? "Valid" : "Invalid";
  }
  if (
    cert.status !== "valid" ||
    (cert.certificateSource !== "windows_store" && !cert.isTokenConnected) ||
    cert.privateKeyAvailable === false ||
    cert.isSuitableForSigning === false ||
    cert.chainValid === false
  ) {
    return "Invalid";
  }
  return "Valid";
}

export default function DscSigningDialog({
  isOpen,
  onClose,
  onCertificateUpdated,
}: DscSigningDialogProps) {
  const [loading, setLoading] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [savingPin, setSavingPin] = useState(false);
  const [removingPin, setRemovingPin] = useState(false);

  const [bridgeRunning, setBridgeRunning] = useState<boolean>(false);
  const [signingCapability, setSigningCapability] = useState<DscSigningCapability>({
    bridgeRunning: false,
    certificateBridgeRunning: false,
    windowsStore: null,
    message: "Signing bridge (port 17844) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.",
    certificateMessage: "Certificate bridge (port 17843) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.",
  });
  const [tokenConnected, setTokenConnected] = useState<boolean>(false);
  const [certificates, setCertificates] = useState<DscCertificate[]>([]);
  const [hiddenCertificates, setHiddenCertificates] = useState<DscCertificate[]>([]);
  const [usableCount, setUsableCount] = useState(0);
  const [hiddenCount, setHiddenCount] = useState(0);
  const [showHiddenCertificates, setShowHiddenCertificates] = useState(false);
  const [certificateSource, setCertificateSource] = useState("");
  const [detectedMiddleware, setDetectedMiddleware] = useState<string[]>([]);
  const [selectedCertId, setSelectedCertId] = useState<string>("");
  const [savedCertId, setSavedCertId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [lastScannedAt, setLastScannedAt] = useState<string>("");

  const [testResult, setTestResult] = useState<DscConnectionTestResult | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [bridgeControlLoading, setBridgeControlLoading] = useState(false);
  const [bridgeControlNotice, setBridgeControlNotice] = useState<string | null>(null);
  const [pinStatus, setPinStatus] = useState<DscSavedPinStatus | null>(null);
  const [pinEditing, setPinEditing] = useState(false);

  // PIN input is transient; persistence is handled only by the local Windows bridge.
  const [pin, setPin] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const onCertificateUpdatedRef = useRef(onCertificateUpdated);
  const showHiddenCertificatesRef = useRef(false);

  useEffect(() => {
    onCertificateUpdatedRef.current = onCertificateUpdated;
  }, [onCertificateUpdated]);

  const handleDetectTokens = useCallback(async (includeAll?: boolean) => {
    const shouldIncludeAll = includeAll ?? showHiddenCertificatesRef.current;
    setLoading(true);
    setError(null);
    setTestResult(null);
    let capability: DscSigningCapability | null = null;
    try {
      capability = await detectLocalDscSigningCapability();
      setSigningCapability(capability);
      setBridgeRunning(capability.certificateBridgeRunning);
      if (!capability.certificateBridgeRunning) {
        throw new Error(capability.certificateMessage);
      }

      const detected = await detectLocalDscTokens({ includeAll: shouldIncludeAll });
      let data = detected;
      if (!shouldIncludeAll && data.usableCount === 0 && (data.hiddenCount || 0) > 0) {
        data = await detectLocalDscTokens({ includeAll: true });
      }
      setBridgeRunning(data.bridgeRunning);
      setTokenConnected(data.tokenConnected);
      const found = data.certificates || [];
      setCertificates(found);
      setHiddenCertificates(data.hiddenCertificates || []);
      setUsableCount(data.usableCount ?? found.length);
      setHiddenCount(data.hiddenCount || 0);
      setCertificateSource(data.source === "windows_store" ? "Windows Certificate Store" : "");
      setDetectedMiddleware(data.detectedMiddleware || []);
      setStatusMessage(
        capability.bridgeRunning
          ? data.statusMessage || "Scan completed."
          : capability.message
      );
      setLastScannedAt(data.scannedAt || new Date().toLocaleTimeString("en-IN"));

      const currentSaved = getSavedDscCertificateId();
      setSavedCertId(currentSaved);

      const normalizedSavedThumbprint = currentSaved?.replace(/\s/g, "").toUpperCase();
      const chosen = normalizedSavedThumbprint
        ? found.find((cert) =>
          (cert.thumbprint || cert.id).replace(/\s/g, "").toUpperCase() === normalizedSavedThumbprint
        ) || null
        : null;
      setSelectedCertId(chosen?.id || "");

      onCertificateUpdatedRef.current?.(found, chosen);
    } catch (err: any) {
      setBridgeRunning(capability?.certificateBridgeRunning ?? false);
      if (capability) setSigningCapability(capability);
      setTokenConnected(false);
      setCertificates([]);
      setHiddenCertificates([]);
      setUsableCount(0);
      setHiddenCount(0);
      setCertificateSource("");
      setSelectedCertId("");
      setStatusMessage(
        capability && !capability.bridgeRunning
          ? capability.message
          : capability?.certificateMessage ||
            "Certificate bridge (port 17843) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge."
      );
      setError(err?.message || "Could not read certificates from the Windows Certificate Store bridge.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setError(null);
      setPin("");
      setSearchQuery("");
      setPinStatus(null);
      setPinEditing(false);
      setSaveNotice(null);
      setTestResult(null);
      setSavedCertId(getSavedDscCertificateId());
      void handleDetectTokens();
    } else {
      // Clear transient PIN immediately when closed
      setPin("");
    }
  }, [isOpen, handleDetectTokens]);

  const selectedCert = useMemo(
    () => certificates.find((c) => c.id === selectedCertId) || null,
    [certificates, selectedCertId]
  );

  const selectedCertStatus = getCertDisplayStatus(selectedCert);
  const bridgeOffline = !bridgeRunning || !signingCapability.bridgeRunning;
  const bridgeOfflineMessage = !bridgeRunning
    ? signingCapability.certificateMessage
    : signingCapability.message;
  const isWindowsStoreSource = certificateSource === "Windows Certificate Store";
  const selectedCertThumbprint = selectedCert?.thumbprint || selectedCert?.id || "";
  const normalizedSavedThumbprint = savedCertId?.replace(/\s/g, "").toUpperCase() || "";
  const isSelectedCertificateUsable = isWindowsStoreSource
    ? isUsableWindowsStoreCertificate(selectedCert)
    : selectedCertStatus === "Valid";

  useEffect(() => {
    if (!isOpen || !selectedCertThumbprint) {
      setPinStatus(null);
      setPin("");
      setPinEditing(false);
      return;
    }

    let active = true;
    setPinStatus(null);
    setPin("");
    setPinEditing(false);
    getSavedDscPinStatus(selectedCertThumbprint)
      .then((status) => {
        if (active) setPinStatus(status);
      })
      .catch((err: unknown) => {
        if (active) {
          setPinStatus(null);
          setError(err instanceof Error ? err.message : "Could not read saved PIN status.");
        }
      });

    return () => {
      active = false;
    };
  }, [isOpen, selectedCertThumbprint]);

  const filteredCertificates = useMemo(() => {
    return certificates.filter((cert) => matchesCertificateSearch(cert, searchQuery));
  }, [certificates, searchQuery]);

  const filteredHiddenCertificates = useMemo(
    () => hiddenCertificates.filter((cert) => matchesCertificateSearch(cert, searchQuery)),
    [hiddenCertificates, searchQuery]
  );

  const handleCheckBridge = async () => {
    setBridgeControlLoading(true);
    setBridgeControlNotice(null);
    setError(null);
    try {
      const capability = await detectLocalDscSigningCapability();
      setSigningCapability(capability);
      setBridgeRunning(capability.certificateBridgeRunning);
      if (capability.bridgeRunning && capability.certificateBridgeRunning) {
        setBridgeControlNotice("Both Sikka DSC bridges are online. Click Detect Certificates to load certificates.");
      } else {
        const message = !capability.certificateBridgeRunning
          ? capability.certificateMessage
          : capability.message;
        setStatusMessage(message);
        setError(message);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not check the local DSC bridge.");
    } finally {
      setBridgeControlLoading(false);
    }
  };

  const handleTestConnection = async () => {
    if (!selectedCert) {
      setError("Select a DSC certificate first to test connection.");
      return;
    }
    setTestingConn(true);
    setError(null);
    setTestResult(null);
    try {
      const res = await testDscCertificateConnection(selectedCert.thumbprint || selectedCert.id);
      setTestResult(res);
    } finally {
      setTestingConn(false);
    }
  };

  const handleSaveSelection = async () => {
    if (!selectedCert || !isSelectedCertificateUsable || !selectedCertThumbprint) {
      setError("Select a usable Windows certificate before saving the certificate selection.");
      return;
    }
    setSavingSelection(true);
    setError(null);
    try {
      saveDefaultDscCertificateId(selectedCertThumbprint);
      setSavedCertId(selectedCertThumbprint);
      setSaveNotice(`Certificate selection saved: ${selectedCert.holderName} (#${selectedCert.serialNumber})`);
      onCertificateUpdatedRef.current?.(certificates, selectedCert);
      window.dispatchEvent(
        new CustomEvent("sap-status", {
          detail: {
            text: `DSC certificate selection saved: ${selectedCert.holderName}`,
            isError: false,
          },
        })
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not save the selected certificate.");
    } finally {
      setSavingSelection(false);
    }
  };

  const handleSavePin = async () => {
    if (!selectedCertThumbprint) return;
    const trimmedPin = pin.trim();
    if (!trimmedPin) {
      setError("Enter the smart-card PIN before saving it.");
      return;
    }
    setSavingPin(true);
    setError(null);
    try {
      const saved = await saveDscPin(selectedCertThumbprint, trimmedPin);
      setPinStatus(saved);
      setPin("");
      setPinEditing(false);
      setSaveNotice("PIN saved securely in the local Windows DSC bridge.");
      window.dispatchEvent(
        new CustomEvent("sap-status", {
          detail: { text: "DSC PIN saved securely in the local bridge.", isError: false },
        })
      );
    } catch (err: unknown) {
      setPin("");
      setError(err instanceof Error ? err.message : "Could not verify and save the PIN.");
    } finally {
      setSavingPin(false);
    }
  };

  const handleRemovePin = async () => {
    if (!selectedCertThumbprint) return;
    setRemovingPin(true);
    setError(null);
    try {
      await removeDscPin(selectedCertThumbprint);
      setPinStatus({ saved: false, savedAt: null });
      setPin("");
      setPinEditing(false);
      setSaveNotice("Saved PIN removed from the local Windows DSC bridge.");
      window.dispatchEvent(
        new CustomEvent("sap-status", {
          detail: { text: "Saved DSC PIN removed.", isError: false },
        })
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not remove the saved PIN.");
    } finally {
      setRemovingPin(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="w-[calc(100vw-1rem)] max-w-[780px] min-w-0 max-h-[92vh] overflow-x-hidden overflow-y-auto p-0 rounded-none border border-slate-700 shadow-2xl bg-[#f8fafc]">
        {/* Top Header */}
        <div className="w-full min-w-0 max-w-full bg-[#1e293b] text-white p-3 flex justify-between items-center sticky top-0 z-50 border-b border-slate-700">
          <div className="min-w-0 flex items-center gap-2.5">
            <Settings className="h-5 w-5 text-sky-400" />
            <div className="min-w-0">
              <DialogTitle className="text-[13px] font-bold uppercase tracking-wider text-white">
                DSC Certificate Settings
              </DialogTitle>
              <p className="text-[10px] text-slate-300">
                Windows DSC Certificate Settings
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="h-7 w-7 flex items-center justify-center text-white bg-slate-700 hover:bg-red-600 border border-slate-500 rounded-sm transition-colors cursor-pointer"
          >
            <X className="h-4 w-4 stroke-[2.5]" />
          </button>
        </div>

        <div className="w-full min-w-0 max-w-full p-4 space-y-3.5">
            {/* Windows Certificate Detection and Signing Bridge */}
            <div className="min-w-0 border border-slate-300 bg-white">
              <div className="min-w-0 bg-[#e2e8f0] px-3.5 py-2 border-b border-slate-300 flex flex-wrap justify-between items-center gap-2">
                <div className="min-w-0 flex-1 flex items-center gap-2">
                  <Usb className="h-4 w-4 text-blue-900" />
                  <span className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                    Windows DSC Certificate Detection
                  </span>
                </div>
                <div className="min-w-0 flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCheckBridge()}
                    disabled={bridgeControlLoading}
                    className="h-7 text-[10px] font-bold rounded-none bg-white border-slate-400 hover:bg-slate-100 text-blue-900 gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 ${bridgeControlLoading ? "animate-spin" : ""}`} />
                    Check bridge
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleDetectTokens()}
                    disabled={loading}
                    className="h-7 text-[10px] font-bold rounded-none bg-white border-slate-400 hover:bg-slate-100 text-blue-900 gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
                    Detect Certificates
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleTestConnection}
                    disabled={testingConn || !selectedCert}
                    className="h-7 text-[10px] font-bold rounded-none bg-blue-50 border-blue-400 hover:bg-blue-100 text-blue-900 gap-1 cursor-pointer"
                  >
                    {testingConn ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <TestTube2 className="h-3 w-3" />
                    )}
                    Test Certificate Connection
                  </Button>
                </div>
              </div>

              <div className="p-3 space-y-2">
                <div
                  className={`p-2.5 border flex items-center justify-between gap-3 ${
                    bridgeOffline
                      ? "bg-red-50 border-red-300 text-red-900"
                      : selectedCertStatus === "Expired" || selectedCertStatus === "Invalid"
                        ? "bg-amber-50 border-amber-300 text-amber-900"
                        : "bg-emerald-50 border-emerald-300 text-emerald-900"
                  }`}
                >
                  <div className="flex items-start gap-2.5">
                    {bridgeOffline ? (
                      <AlertTriangle className="h-5 w-5 text-red-600 shrink-0 mt-0.5" />
                    ) : selectedCertStatus !== "Valid" ? (
                      <ShieldAlert className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                    ) : (
                      <CheckCircle2 className="h-5 w-5 text-emerald-600 shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="text-xs font-bold">
                        {bridgeOffline
                          ? !bridgeRunning
                            ? "Certificate bridge offline"
                            : "Signing bridge offline"
                          : selectedCert
                            ? `${certificateSource} • Selected Certificate: ${selectedCertStatus}`
                            : `${certificateSource} • Select a Certificate`}
                      </div>
                      <div className="text-[11px] opacity-95 mt-0.5">
                        {bridgeOffline ? bridgeOfflineMessage : statusMessage}
                      </div>
                      {bridgeOffline && (
                        <div className="text-[10px] mt-1 font-mono bg-white/80 border border-red-200 px-2 py-1 text-red-800">
                          Start <strong>Sikka DSC Bridge</strong> from the Start Menu, keep the token plugged in, then click{" "}
                          <em>Check bridge</em>. Use Chrome or Edge and allow local network access if prompted.
                        </div>
                      )}
                    </div>
                  </div>
                  <span
                    className={`text-[9px] font-black uppercase px-2 py-0.5 border shrink-0 ${
                      bridgeOffline
                        ? "bg-red-100 border-red-400 text-red-800"
                        : selectedCertStatus === "Valid"
                          ? "bg-emerald-100 border-emerald-400 text-emerald-800"
                          : "bg-amber-100 border-amber-400 text-amber-800"
                    }`}
                  >
                    {bridgeOffline
                      ? "BRIDGE OFFLINE"
                      : selectedCertStatus.toUpperCase()}
                  </span>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[10px] px-1">
                  <span>Certificate Bridge: <strong className={bridgeRunning ? "text-emerald-700" : "text-red-700"}>{bridgeRunning ? "Online" : "Offline"}</strong></span>
                  <span>Signing Bridge: <strong className={signingCapability.bridgeRunning ? "text-emerald-700" : "text-red-700"}>{signingCapability.bridgeRunning ? "Online" : "Offline"}</strong></span>
                  <span>Smart Card Status: <strong className="text-slate-600">{tokenConnected ? "Connected" : "Windows store"}</strong></span>
                  <span>Middleware Status: <strong className="text-slate-600">{detectedMiddleware.length > 0 ? "Detected" : "Provider-managed"}</strong></span>
                  <span>Certificate Status: <strong className={selectedCertStatus === "Valid" ? "text-emerald-700" : "text-amber-700"}>{selectedCertStatus}</strong></span>
                  <span className="col-span-2 md:col-span-4">
                    Certificate Source: <strong className="text-gray-700">{certificateSource || "Windows Certificate Store"}</strong>
                  </span>
                  <span className="col-span-2 md:col-span-4">
                    Signing Status: <strong className={selectedCertStatus === "Valid" && signingCapability.windowsStore === true ? "text-emerald-700" : "text-amber-700"}>
                      {!signingCapability.bridgeRunning
                        ? "Signing Bridge Offline"
                        : signingCapability.windowsStore === false
                          ? "Windows-store signing unsupported"
                          : isWindowsStoreSource && selectedCertStatus === "Valid" && signingCapability.windowsStore === true
                            ? "Ready"
                            : "Not Ready"}
                    </strong>
                    {" • "}Last Scanned: <strong className="text-gray-700">{lastScannedAt || "-"}</strong>
                  </span>
                </div>
                {signingCapability.bridgeRunning && signingCapability.windowsStore === false && (
                  <div className="mt-2 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 px-2.5 py-1.5 font-semibold">
                    The local signing bridge reports that Windows Certificate Store signing is unsupported.
                  </div>
                )}
              </div>
            </div>

            {/* Test Certificate Connection Result */}
            {testResult && (
              <div
                className={`border-l-4 p-2.5 text-xs flex items-start gap-2 ${
                  testResult.valid
                    ? "bg-emerald-50 border-emerald-600 text-emerald-900"
                    : "bg-red-50 border-red-600 text-red-900"
                }`}
              >
                {testResult.valid ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <XCircle className="h-4 w-4 text-red-600 shrink-0 mt-0.5" />
                )}
                <div>
                  <div className="font-bold">
                    Connection Test Result: {testResult.status}
                  </div>
                  <div className="text-[11px]">{testResult.message}</div>
                </div>
              </div>
            )}

            {error && (
              <div className="bg-red-50 border-l-4 border-red-600 p-2.5 text-xs text-red-800 flex items-center gap-2">
                <XCircle className="h-4 w-4 shrink-0 text-red-600" />
                <span>{error}</span>
              </div>
            )}

            {saveNotice && (
              <div className="bg-emerald-50 border-l-4 border-emerald-600 p-2.5 text-xs text-emerald-800 flex items-center gap-2">
                <Check className="h-4 w-4 shrink-0 text-emerald-600" />
                <span>{saveNotice}</span>
              </div>
            )}

            {bridgeControlNotice && (
              <div className="bg-blue-50 border-l-4 border-blue-600 p-2.5 text-xs text-blue-900 flex items-center gap-2">
                <Check className="h-4 w-4 shrink-0 text-blue-600" />
                <span>{bridgeControlNotice}</span>
              </div>
            )}

            {/* Available Certificates List */}
            <div className="border border-slate-300 bg-white">
              <div className="bg-[#e2e8f0] px-3.5 py-2 border-b border-slate-300 flex flex-wrap justify-between items-center gap-2">
                <span className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                  Available DSC Certificates ({usableCount})
                </span>
                <div className="flex min-w-0 w-full flex-wrap items-center justify-end gap-3 sm:w-auto">
                  <label className="flex items-center gap-1.5 text-[10px] text-slate-700 cursor-pointer select-none">
                    <input
                      id="dsc-show-hidden-certificates"
                      name="dsc-show-hidden-certificates"
                      type="checkbox"
                      autoComplete="off"
                      checked={showHiddenCertificates}
                      disabled={loading || !bridgeRunning}
                      onChange={(event) => {
                        const showAll = event.target.checked;
                        showHiddenCertificatesRef.current = showAll;
                        setShowHiddenCertificates(showAll);
                        void handleDetectTokens(showAll);
                      }}
                      className="h-3.5 w-3.5 cursor-pointer"
                    />
                    Show expired / invalid certificates
                  </label>
                  <div className="relative min-w-0 w-full sm:w-64">
                    <Search className="h-3.5 w-3.5 text-gray-400 absolute left-2 top-2" />
                    <Input
                      type="search"
                      id="dsc-cert-search"
                      name="dsc-cert-search"
                      autoComplete="off"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search holder, serial, issuer..."
                      className="h-7 pl-7 text-[11px] bg-white border-gray-400 rounded-none"
                    />
                  </div>
                </div>
              </div>

              <div className="p-3 space-y-2 max-h-[220px] overflow-y-auto">
                {filteredCertificates.length === 0 ? (
                  <div className="text-center py-6 text-gray-500 text-xs">
                    {loading && usableCount === 0 ? (
                      <p className="font-semibold">Reading Windows Certificate Store...</p>
                    ) : usableCount > 0 ? (
                      <p className="font-semibold">No certificates match your search.</p>
                    ) : hiddenCount > 0 ? (
                      <>
                        <p className="font-semibold text-amber-800">
                          Certificates found in Windows but none is usable
                        </p>
                        <div className="mt-2 space-y-1 text-left text-[10px]">
                          {filteredHiddenCertificates.map((cert) => (
                            <p key={cert.id} className="text-gray-500">
                              <strong>{cert.holderName}:</strong>{" "}
                              {cert.reasons?.join(" ") || "Certificate is not usable for signing."}
                            </p>
                          ))}
                        </div>
                      </>
                    ) : (
                      <>
                        <Usb className="h-8 w-8 text-gray-400 mx-auto mb-2 opacity-50" />
                        <p className="font-semibold">No certificates found in Windows Certificate Store.</p>
                      </>
                    )}
                  </div>
                ) : (
                  filteredCertificates.map((cert) => {
                    const isSelected = selectedCertId === cert.id;
                    const isSaved = normalizedSavedThumbprint === (cert.thumbprint || cert.id).replace(/\s/g, "").toUpperCase();
                    const certStat = getCertDisplayStatus(cert);
                    const badgeClass =
                      certStat === "Valid"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-300"
                        : certStat === "Expired"
                          ? "bg-red-50 text-red-700 border-red-300"
                          : "bg-amber-50 text-amber-800 border-amber-300";

                    return (
                      <div
                        key={cert.id}
                        onClick={() => {
                          setSelectedCertId(cert.id);
                          setTestResult(null);
                        }}
                        className={`p-2.5 border cursor-pointer transition-all ${
                          isSelected
                            ? "border-blue-600 bg-blue-50/50 ring-1 ring-blue-600"
                            : "border-gray-200 hover:border-blue-300 bg-white"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-start gap-2.5">
                            <input
                              id={`dsc-cert-${cert.id}`}
                              type="radio"
                              name="dsc-selected-certificate"
                              autoComplete="off"
                              checked={isSelected}
                              onChange={() => {
                                setSelectedCertId(cert.id);
                                setTestResult(null);
                              }}
                              className="mt-1 h-3.5 w-3.5 text-blue-600 cursor-pointer"
                            />
                            <div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold text-xs text-gray-900 uppercase">
                                  {cert.holderName}
                                </span>
                                {isSaved && (
                                  <span className="bg-blue-100 text-blue-800 text-[9px] font-bold px-1.5 py-0.2 border border-blue-300">
                                    Saved Selection
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-gray-600 mt-0.5 font-mono">
                                Serial: {cert.serialNumber.replace(/\s/g, "").slice(-8)} • Issued By: {cert.issuer}
                              </div>
                              <div className="text-[10px] text-gray-500 mt-0.5">
                                Valid till: {formatDate(cert.validTo)} •{" "}
                                {cert.daysRemaining === null || cert.daysRemaining === undefined
                                  ? "Days remaining: N/A"
                                  : `Days remaining: ${cert.daysRemaining}`}
                              </div>
                            </div>
                          </div>
                          <span className={`text-[9px] font-bold px-2 py-0.5 uppercase border shrink-0 ${badgeClass}`}>
                            {certStat}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
                {showHiddenCertificates && hiddenCertificates.length > 0 && (
                  <div className="border-t border-gray-200 pt-2 mt-3 space-y-2">
                    <div className="text-[10px] font-bold uppercase text-gray-500">
                      Hidden certificates ({hiddenCount}) — not selectable
                    </div>
                    {filteredHiddenCertificates.map((cert) => (
                      <div
                        key={cert.id}
                        aria-disabled="true"
                        className="p-2.5 border border-gray-200 bg-gray-100 text-gray-500"
                      >
                        <div className="font-bold text-xs">{cert.holderName}</div>
                        <div className="text-[10px] font-mono mt-0.5">
                          Serial: {cert.serialNumber.replace(/\s/g, "").slice(-8)} • Issued By: {cert.issuer}
                        </div>
                        <div className="text-[10px] mt-1">
                          {cert.reasons?.join(" ") || "Certificate is not usable for signing."}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Selected Certificate Details Panel (All 12 Fields) */}
            {selectedCert && (
              <div className="border border-slate-300 bg-white">
                <div className="bg-[#dae8f5] px-3.5 py-1.5 border-b border-slate-300 text-xs font-bold text-slate-800 uppercase">
                  Selected Certificate Details
                </div>
                <div className="p-3 grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 text-[11px]">
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Holder Name:</span>
                    <span className="font-bold text-gray-900 text-right">{selectedCert.holderName}</span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Issued By:</span>
                    <span className="font-semibold text-gray-800 text-right">{selectedCert.issuer}</span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Serial Number:</span>
                    <span className="font-mono text-blue-900 text-right">{selectedCert.serialNumber}</span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Type:</span>
                    <span className="font-semibold text-gray-800 text-right">
                      {selectedCert.certificateType || "Digital Signature Certificate"}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Valid From:</span>
                    <span className="font-mono text-gray-800">{formatDate(selectedCert.validFrom)}</span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Valid Until:</span>
                    <span className={`font-mono font-bold ${selectedCert.isExpired ? "text-red-600" : "text-gray-800"}`}>
                      {formatDate(selectedCert.validTo)}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Status:</span>
                    <span
                      className={`font-bold uppercase ${
                        selectedCertStatus === "Valid"
                          ? "text-emerald-700"
                          : selectedCertStatus === "Expired"
                            ? "text-red-600"
                            : "text-amber-700"
                      }`}
                    >
                      {selectedCertStatus}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Key Usage / Provider:</span>
                    <span className="text-gray-800 text-right truncate max-w-[220px]" title={selectedCert.providerName}>
                      {selectedCert.keyUsage?.join(", ")}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Public Key:</span>
                    <span className="text-gray-800 text-right">
                      {selectedCert.publicKeyAlgorithm || "Unknown"} {selectedCert.keySize ? `${selectedCert.keySize}-bit` : ""}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Certificate Purpose:</span>
                    <span className="text-gray-800 text-right">{selectedCert.certificatePurpose || (selectedCert.isSuitableForSigning ? "Document / PDF Signing" : "Not suitable for document signing")}</span>
                  </div>
                  <div className="flex justify-between border-b border-gray-100 pb-1">
                    <span className="text-gray-500 font-semibold">Extended Key Usage:</span>
                    <span className="text-gray-800 text-right truncate max-w-[220px]" title={selectedCert.extendedKeyUsage?.join(", ")}>
                      {selectedCert.extendedKeyUsage?.join(", ") || "Unspecified"}
                    </span>
                  </div>
                </div>
                {selectedCert.chainWarning && (
                  <div className="px-3 pb-2.5 text-[10px] text-amber-700">
                    Note: {selectedCert.chainWarning}
                  </div>
                )}
              </div>
            )}

            {selectedCert && (
              <div className="border border-slate-300 bg-white p-3.5 space-y-3">
                <div className="text-xs font-bold text-slate-800 uppercase tracking-wide border-b border-gray-200 pb-1.5">
                  Smart Card PIN
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-gray-700">
                    {pinStatus?.saved
                      ? `PIN saved ✓ (saved on ${formatDateTime(pinStatus.savedAt)}). Signing will use the saved PIN.`
                      : "Optional. Leave blank to use the Windows smart-card PIN prompt when signing."}
                  </p>
                  {pinStatus?.saved && (
                    <span className="text-[10px] font-bold text-emerald-800 border border-emerald-300 bg-emerald-50 px-2 py-1">
                      PIN saved
                    </span>
                  )}
                </div>
                {pinStatus?.saved && !pinEditing && (
                  <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="min-w-0 flex-1 space-y-1">
                      <label htmlFor="dsc-smartcard-pin" className="text-[11px] font-bold text-gray-700">
                        Saved smart-card PIN
                      </label>
                      <Input
                        id="dsc-smartcard-pin"
                        name="dsc-smartcard-pin"
                        type="password"
                        autoComplete="new-password"
                        value="••••••••"
                        readOnly
                        aria-label="Saved smart-card PIN"
                        className="h-8 min-w-0 text-xs font-mono rounded-none border-gray-400"
                      />
                    </div>
                    <div className="flex min-w-0 flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setPin("");
                          setPinEditing(true);
                        }}
                        className="h-7 min-w-0 rounded-none text-[11px] font-bold"
                      >
                        Change PIN
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleRemovePin()}
                        disabled={removingPin}
                        className="h-7 min-w-0 rounded-none text-[11px] font-bold border-red-300 text-red-700 hover:bg-red-50"
                      >
                        {removingPin && <Loader2 className="h-3 w-3 animate-spin" />}
                        Remove PIN
                      </Button>
                    </div>
                  </div>
                )}
                {(!pinStatus?.saved || pinEditing) && (
                  <div className="flex min-w-0 flex-col items-stretch gap-2 sm:flex-row sm:items-end">
                    <div className="min-w-0 flex-1 space-y-1">
                      <label htmlFor="dsc-smartcard-pin" className="text-[11px] font-bold text-gray-700">
                        {pinStatus?.saved ? "New smart-card PIN" : "Smart-card PIN"}
                      </label>
                      <Input
                        id="dsc-smartcard-pin"
                        name="dsc-smartcard-pin"
                        type="password"
                        autoComplete="new-password"
                        value={pin}
                        onChange={(event) => setPin(event.target.value)}
                        placeholder="Enter PIN"
                        className="h-8 min-w-0 w-full text-xs font-mono rounded-none border-gray-400"
                      />
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void handleSavePin()}
                      disabled={!isSelectedCertificateUsable || savingPin || !pin.trim()}
                      className="h-8 w-full min-w-0 shrink-0 rounded-none text-xs font-bold bg-blue-700 hover:bg-blue-800 text-white gap-1.5 sm:w-auto"
                    >
                      {savingPin ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                      Save PIN
                    </Button>
                  </div>
                )}
                <p className="text-[10px] text-gray-500">
                  The PIN is verified and stored only by the local Windows bridge, encrypted with CurrentUser DPAPI. It is never sent to the app server or returned by the bridge.
                </p>
              </div>
            )}

            {/* Footer Buttons */}
            <div className="min-w-0 pt-2 border-t flex flex-wrap justify-between items-stretch sm:items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleSaveSelection()}
                disabled={!selectedCert || !isSelectedCertificateUsable || savingSelection}
                className="min-w-0 max-w-full whitespace-normal rounded-none h-8 text-xs font-bold border-blue-600 text-blue-800 hover:bg-blue-50 gap-1.5 cursor-pointer"
              >
                {savingSelection ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                Save Certificate Selection
              </Button>

              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onClose}
                  className="min-w-0 rounded-none h-8 text-xs font-bold border-gray-400 text-gray-700 cursor-pointer"
                >
                  Close
                </Button>
              </div>
            </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

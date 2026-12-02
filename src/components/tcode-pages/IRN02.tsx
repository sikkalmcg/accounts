"use client";

import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { useDatabase, useCollection, useMemoDatabase, updateDocumentNonBlocking } from "@/database";
import { collection, query, where, getDocs, doc } from "@/database/mongo";
import { Search, Loader2, QrCode, FileEdit, Trash2, AlertTriangle, Lock, Save, RotateCcw, ArrowLeft, FileText, Upload, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import Image from "next/image";
import { toSAPDate, toInputDate } from "@/lib/date-utils";
import { SapDateInput } from "@/components/ui/sap-date-input";
import { cn } from "@/lib/utils";
import { validateDuplicateWithExclusion } from "@/lib/duplicate-validator";
import { matchesDateRange, IRNResultGrid } from "./IRNShared";
import { getRecordPlantIds } from "@/lib/plant-master";
import { formatAmount } from "@/lib/number-utils";
import PlantMultiSelect from "./PlantMultiSelect";

const sanitizeIrn = (val: string) => (val || "").replace(/[\s\-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "");

export default function IRN02() {
  const db = useDatabase();

  // 1. User Context
  const [isAdmin, setIsAdmin] = useState(false);
  const [assignedPlantIds, setAssignedPlantIds] = useState<string[]>([]);
  const [userName, setUserName] = useState("USER");

  // 2. Filter State
  const [filterPlants, setFilterPlants] = useState<string[]>([]);
  const [filterInvoiceNumber, setFilterInvoiceNumber] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [isExecuted, setIsExecuted] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  // Top global search bar (digits & text) across the results grid
  const [globalSearch, setGlobalSearch] = useState("");

  // 3. Result Data
  const [results, setResults] = useState<any[]>([]);

  // 4. Edit Mode State
  const [editingInvoice, setEditingInvoice] = useState<any>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [irnData, setIrnData] = useState({
    irnNumber: "",
    ackNo: "",
    ackDate: "",
    qrData: "",
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleProcessImageFile = useCallback((file: File) => {
    if (!file || !file.type.startsWith("image/")) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: "Error: Please upload a valid QR code image file (PNG, JPEG, WebP, SVG)", isError: true }
      }));
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target?.result as string;
      if (dataUrl) {
        setIrnData(prev => ({ ...prev, qrData: dataUrl }));
        window.dispatchEvent(new CustomEvent('sap-status', {
          detail: { text: "Original QR Code image preserved and loaded successfully", isError: false }
        }));
      }
    };
    reader.readAsDataURL(file);
  }, []);

  const handleQrPaste = useCallback((e: React.ClipboardEvent | ClipboardEvent) => {
    const clipboard = e.clipboardData;
    if (!clipboard) return;

    const items = Array.from(clipboard.items || []);
    for (const item of items) {
      if (item.type.indexOf("image") !== -1 || item.kind === "file") {
        const file = item.getAsFile();
        if (file && file.type.startsWith("image/")) {
          e.preventDefault();
          handleProcessImageFile(file);
          return;
        }
      }
    }

    const files = Array.from(clipboard.files || []);
    for (const file of files) {
      if (file.type.startsWith("image/")) {
        e.preventDefault();
        handleProcessImageFile(file);
        return;
      }
    }

    const pastedText = clipboard.getData("text")?.trim();
    if (pastedText && pastedText.startsWith("data:image/")) {
      e.preventDefault();
      setIrnData(prev => ({ ...prev, qrData: pastedText }));
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: "Original QR Code Data URL loaded successfully", isError: false }
      }));
    }
  }, [handleProcessImageFile]);

  // 5. Master Data
  const plantsQuery = useMemoDatabase(() => collection(db, "plants"), [db]);
  const { data: plants } = useCollection(plantsQuery);
  const customersQuery = useMemoDatabase(() => collection(db, "customers"), [db]);
  const { data: customers } = useCollection(customersQuery);
  const firmsQuery = useMemoDatabase(() => collection(db, "firms"), [db]);
  const { data: firms } = useCollection(firmsQuery);

  const customerMap = useMemo(() => {
    const map: Record<string, any> = {};
    customers?.forEach((c) => {
      map[c.customerId] = c;
    });
    return map;
  }, [customers]);

  useEffect(() => {
    const stored = localStorage.getItem("sikka_user");
    if (stored) {
      const parsed = JSON.parse(stored);
      const sysAdmin = parsed.username === "ajaysomra" || parsed.role === "admin";
      setIsAdmin(sysAdmin);
      setUserName(parsed.name || parsed.username || "USER");
      const plantIds = Array.isArray(parsed.assignedPlantIds) ? parsed.assignedPlantIds : [];
      setAssignedPlantIds(plantIds);
      if (!sysAdmin && plantIds.length > 0) setFilterPlants([...plantIds]);
    }
  }, []);

  const isLockedByTime = useMemo(() => {
    if (!editingInvoice?.irnUpdatedAt) return false;
    if (isAdmin) return false;
    const genTime = new Date(editingInvoice.irnUpdatedAt).getTime();
    const now = new Date().getTime();
    const diffHours = (now - genTime) / (1000 * 60 * 60);
    return diffHours > 24;
  }, [editingInvoice, isAdmin]);

  useEffect(() => {
    if (!editingInvoice || isLockedByTime) return;
    const onWindowPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement;
      const isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
      const hasImage = Array.from(e.clipboardData?.items || []).some(it => it.type.startsWith('image/'));
      if (isInput && !hasImage) return;

      handleQrPaste(e);
    };

    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [editingInvoice, isLockedByTime, handleQrPaste]);

  const allowedPlantIds = useMemo(() => {
    if (isAdmin) return undefined;
    return assignedPlantIds;
  }, [isAdmin, assignedPlantIds]);

// 6. Execute / Search Handler
  const handleExecute = useCallback(async () => {
    const invNo = filterInvoiceNumber.trim();
    if (filterPlants.length === 0 && !invNo) {
      window.dispatchEvent(new CustomEvent("sap-status", { detail: { text: "Error: Please enter an Invoice Number or select at least one Plant", isError: true } }));
      return;
    }

    setIsLoading(true);
    setIsExecuted(true);
    try {
      let q;
      if (filterPlants.length === 1) {
        q = query(collection(db, "sales_invoices"), where("plantId", "==", filterPlants[0]));
      } else if (filterPlants.length > 1) {
        q = query(collection(db, "sales_invoices"), where("plantId", "in", filterPlants));
      } else if (!isAdmin && assignedPlantIds.length > 0) {
        q = query(collection(db, "sales_invoices"), where("plantId", "in", assignedPlantIds));
      } else {
        q = collection(db, "sales_invoices");
      }

      const snap = await getDocs(q);
      const invNoLower = invNo.toLowerCase();
      const data = snap.docs
        .map((d) => ({ ...d.data(), id: d.id }))
        .filter((inv: any) => inv.irnNumber && inv.irnNumber.trim() !== "")
        .filter((inv: any) => matchesDateRange(inv.invoiceDate, fromDate, toDate))
        .filter((inv: any) => !invNoLower || inv.invoiceNumber?.toLowerCase().includes(invNoLower))
        .sort((a: any, b: any) => {
          const at = new Date(a.invoiceDate || 0).getTime();
          const bt = new Date(b.invoiceDate || 0).getTime();
          return bt - at; // Newest first
        });
      setResults(data);
      window.dispatchEvent(
        new CustomEvent("sap-status", { detail: { text: `IRN records found: ${data.length}`, isError: false } })
      );
    } catch (e) {
      window.dispatchEvent(new CustomEvent("sap-status", { detail: { text: "System Error: IRN search failed", isError: true } }));
    } finally {
      setIsLoading(false);
    }
  }, [db, filterPlants, filterInvoiceNumber, fromDate, toDate, isAdmin, assignedPlantIds]);

  // 7. Modify Entry
  const openEdit = (inv: any) => {
    setEditingInvoice(inv);
    setIrnData({
      irnNumber: inv.irnNumber || "",
      ackNo: inv.ackNo || "",
      ackDate: toInputDate(inv.ackDate) || new Date().toISOString().split("T")[0],
      qrData: inv.qrData || "",
    });
  };

  const cancelEdit = () => {
    setEditingInvoice(null);
    setIrnData({ irnNumber: "", ackNo: "", ackDate: "", qrData: "" });
  };

// 8. Save Modified IRN
const handleSave = useCallback(async () => {
    if (!editingInvoice || isLockedByTime) return;

    // Mandatory fields: IRN Number, ACK Number, ACK Date, QR Code
    const cleanIrn = sanitizeIrn(irnData.irnNumber);
    const missing: string[] = [];
    if (!cleanIrn) missing.push("IRN Number");
    if (!irnData.ackNo?.trim()) missing.push("ACK Number");
    if (!irnData.ackDate?.trim()) missing.push("ACK Date");
    if (!irnData.qrData?.trim()) missing.push("QR Code");
    if (missing.length > 0) {
      window.dispatchEvent(new CustomEvent("sap-status", {
        detail: { text: `Validation Error: Missing mandatory field(s): ${missing.join(", ")}`, isError: true },
      }));
      return;
    }

    setIsSaving(true);
    try {
      // Duplicate validation across all plants, excluding the current record
      const irnError = await validateDuplicateWithExclusion(db, "sales_invoices", "irnNumber", cleanIrn, editingInvoice.id);
      if (irnError) {
        window.dispatchEvent(new CustomEvent("sap-status", { detail: { text: irnError, isError: true } }));
        setIsSaving(false);
        return;
      }
      const ackError = await validateDuplicateWithExclusion(db, "sales_invoices", "ackNo", irnData.ackNo, editingInvoice.id);
      if (ackError) {
        window.dispatchEvent(new CustomEvent("sap-status", { detail: { text: ackError, isError: true } }));
        setIsSaving(false);
        return;
      }

      // Sync Invoice Date with ACK Date as per requirement (IRN Date and Invoice Date always identical)
      const syncedDate = toSAPDate(irnData.ackDate);

      updateDocumentNonBlocking(doc(db, "sales_invoices", editingInvoice.id), {
        irnNumber: cleanIrn,
        ackNo: irnData.ackNo.trim().toUpperCase(),
        ackDate: syncedDate,
        invoiceDate: syncedDate, // Ensure Invoice Date is updated to match ACK Date
        qrData: irnData.qrData,
        irnStatus: "Modified",
        irnUpdatedAt: new Date().toISOString(),
        irnModifiedBy: userName,
      });

      // Refresh grid row
      setResults((prev) =>
        prev.map((inv) =>
          inv.id === editingInvoice.id
            ? {
                ...inv,
                irnNumber: cleanIrn,
                ackNo: irnData.ackNo.trim().toUpperCase(),
                ackDate: syncedDate,
                invoiceDate: syncedDate, // Ensure Invoice Date is updated to match ACK Date
                qrData: irnData.qrData,
                irnStatus: "Modified",
                irnUpdatedAt: new Date().toISOString(),
                irnModifiedBy: userName,
              }
            : inv
        )
      );

      window.dispatchEvent(
        new CustomEvent("sap-status", {
          detail: { text: `IRN for invoice ${editingInvoice.invoiceNumber} updated successfully`, isError: false },
        })
      );
      setEditingInvoice(null);
    } catch (e) {
      window.dispatchEvent(new CustomEvent("sap-status", { detail: { text: "System Error: IRN modification failed", isError: true } }));
    } finally {
      setIsSaving(false);
    }
  }, [db, editingInvoice, irnData, isLockedByTime, userName]);

  useEffect(() => {
    const onExec = () => {
      if (editingInvoice) {
        handleSave();
      } else {
        handleExecute();
      }
    };
    window.addEventListener("sap-execute", onExec);
    return () => window.removeEventListener("sap-execute", onExec);
  }, [editingInvoice, handleSave, handleExecute]);

// 9. Reset Filters
  const handleReset = useCallback(() => {
    setFilterPlants([]);
    setFilterInvoiceNumber("");
    setToDate("");
    setFromDate("");
    setGlobalSearch("");
    setIsExecuted(false);
    setResults([]);
    cancelEdit();
  }, []);

useEffect(() => {
    const onCancel = () => handleReset();
    window.addEventListener("sap-cancel", onCancel);
    return () => window.removeEventListener("sap-cancel", onCancel);
  }, [handleReset]);

  // Global search across all grid fields (digits & text)
  const searchedResults = useMemo(() => {
    const q = globalSearch.trim().toLowerCase();
    if (!q) return results;
    return results.filter((inv: any) => {
      const firm = inv.snapshotFirm || firms?.find((f) => getRecordPlantIds(f).includes(inv.plantId)) || {};
      const billToCust = inv.snapshotBillTo || customerMap[inv.billTo] || {};
      const haystack = [
        inv.plantId,
        inv.invoiceNumber,
        inv.invoiceDate,
        inv.irnNumber,
        inv.ackNo,
        inv.ackDate,
        inv.docType,
        inv.inventoryType,
        inv.docCategory,
        inv.irnGeneratedBy,
        inv.irnModifiedBy,
        inv.consignorName,
        firm?.name,
        firm?.gstin,
        firm?.stateName,
        firm?.state,
        billToCust?.name,
        billToCust?.gstin,
        billToCust?.stateName,
        inv.totals?.taxableAmount,
        inv.totals?.cgst,
        inv.totals?.sgst,
        inv.totals?.igst,
        inv.totals?.grossAmount,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [results, globalSearch, firms, customerMap]);

  // 10. Render Edit Mode
  if (editingInvoice) {
    const consignee = customerMap[editingInvoice.billTo];
const firm = firms?.find((f) => getRecordPlantIds(f).includes(editingInvoice.plantId)) || editingInvoice.snapshotFirm;
    const totals = editingInvoice.totals || {};

    return (
      <div className="w-full flex flex-col bg-white min-h-full select-text">
        <div className="bg-[#dae8f5] px-4 py-1 border-b border-gray-300 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <button onClick={cancelEdit} className="p-1 hover:bg-black/5 rounded text-blue-800">
              <ArrowLeft className="h-4 w-4" />
            </button>
            <h2 className="text-[13px] font-bold text-gray-800 uppercase italic tracking-wider">
              IRN02 - Edit IRN: Invoice {editingInvoice.invoiceNumber}
            </h2>
          </div>
        </div>
        <div className="p-4 space-y-4">
          {isLockedByTime && (
            <Alert variant="destructive" className="rounded-none border-red-200 bg-red-50 py-2">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle className="text-xs font-black uppercase">Modification Restriction</AlertTitle>
              <AlertDescription className="text-[11px] font-bold">
                IRN cannot be modified after 24 hours from generation time. Current record is locked.
              </AlertDescription>
            </Alert>
          )}

          <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f9f9f9]">
            <div className="bg-[#dae8f5] px-3 py-0.5 border-b border-[#b5c7de] text-[11px] font-semibold text-gray-700 flex items-center gap-2">
              <FileText className="h-3.5 w-3.5" /> Invoice Information (Read-Only)
            </div>
            <div className="p-3 grid grid-cols-5 gap-x-6 gap-y-3 text-[11px]">
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Invoice No</label>
                <span className="font-bold text-blue-700">{editingInvoice.invoiceNumber}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Invoice Date</label>
                <span className="font-bold">{editingInvoice.invoiceDate}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Plant</label>
                <span className="font-bold">{editingInvoice.plantId}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Bill to Party</label>
                <span className="font-bold truncate">{consignee?.name || editingInvoice.snapshotBillTo?.name || editingInvoice.billTo}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Consignor</label>
                <span className="font-bold truncate">{firm?.name || editingInvoice.consignorName || "N/A"}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Document Type</label>
                <span className="font-bold uppercase">{editingInvoice.docType || "N/A"}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Invoice Type</label>
                <span className="font-bold uppercase">{editingInvoice.inventoryType || "N/A"}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Charge Type</label>
                <span className="font-bold uppercase">{editingInvoice.docCategory || "N/A"}</span>
              </div>
              <div>
                <label className="text-gray-500 block uppercase font-bold text-[9px]">Taxable Amount</label>
                <span className="font-bold">₹ {formatAmount(totals.taxableAmount)}</span>
              </div>
              <div className="bg-emerald-700 p-1.5 rounded-sm text-white flex justify-between items-center">
                <span className="uppercase font-bold text-[9px]">Gross Payable</span>
                <span className="font-black text-[12px]">₹ {formatAmount(totals.grossAmount)}</span>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-6">
            <div className="col-span-2 border border-[#b5c7de] rounded-sm overflow-hidden bg-white">
              <div className="bg-[#dae8f5] px-3 py-1 border-b border-[#b5c7de] text-[12px] font-bold text-blue-900 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <QrCode className="h-4 w-4" /> Maintain IRN Details
                </div>
                {isLockedByTime && (
                  <span className="text-[10px] text-red-600 font-black uppercase flex items-center gap-1">
                    <Lock className="h-3 w-3" /> System Locked
                  </span>
                )}
              </div>
              <div className="p-4 space-y-4">
                <div className="sap-selection-row">
                  <label className="sap-label w-40">IRN Number</label>
                  <Input
                    value={irnData.irnNumber}
                    onChange={(e) => setIrnData({ ...irnData, irnNumber: sanitizeIrn(e.target.value) })}
                    onPaste={(e) => {
                      if (isLockedByTime) return;
                      const pasted = e.clipboardData?.getData("text");
                      if (pasted) {
                        e.preventDefault();
                        setIrnData((prev) => ({ ...prev, irnNumber: sanitizeIrn(pasted) }));
                      }
                    }}
                    disabled={isLockedByTime}
                    placeholder="Enter or paste IRN Number"
                    className={cn("font-mono text-[11px] tracking-widest", isLockedByTime && "bg-gray-50")}
                  />
                </div>
                <div className="sap-selection-row">
                  <label className="sap-label w-40">ACK Number</label>
                  <Input
                    value={irnData.ackNo}
                    onChange={(e) => setIrnData({ ...irnData, ackNo: e.target.value })}
                    disabled={isLockedByTime}
                    className={cn("font-mono w-64", isLockedByTime && "bg-gray-50")}
                  />
                </div>
                <div className="sap-selection-row">
                  <label className="sap-label w-40">ACK Date</label>
                  <SapDateInput
                    value={irnData.ackDate}
                    onChange={(val) => setIrnData({ ...irnData, ackDate: val })}
                    disabled={isLockedByTime}
                    className={cn("w-48", isLockedByTime && "bg-gray-50")}
                  />
                </div>
              </div>
            </div>
            <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-white flex flex-col">
              <div className="bg-[#dae8f5] px-3 py-1 border-b border-[#b5c7de] text-[12px] font-bold text-gray-700 flex items-center justify-between">
                <span className="flex items-center gap-1.5"><QrCode className="h-4 w-4 text-blue-900" /> QR Code Image</span>
                {irnData.qrData && (
                  <span className="text-[10px] text-emerald-700 font-bold bg-emerald-50 px-2 py-0.5 border border-emerald-200 rounded-sm flex items-center gap-1">
                    <Check className="h-3 w-3" /> Master Preserved
                  </span>
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                disabled={isLockedByTime}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleProcessImageFile(file);
                  e.target.value = "";
                }}
              />
              <div
                onPaste={handleQrPaste}
                onDragOver={(e) => { if (!isLockedByTime) { e.preventDefault(); setIsDragging(true); } }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  if (isLockedByTime) return;
                  e.preventDefault();
                  setIsDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) handleProcessImageFile(file);
                }}
                className={cn(
                  "m-3 border-2 border-dashed rounded-sm flex flex-col items-center justify-center relative min-h-[190px] transition-colors",
                  isLockedByTime ? "bg-gray-100 cursor-not-allowed border-gray-300" : isDragging ? "border-blue-500 bg-blue-50/50" : "border-gray-300 bg-white"
                )}
              >
                {irnData.qrData ? (
                  <div className="flex flex-col items-center justify-center p-2 w-full h-full">
                    <div className="w-[140px] h-[140px] bg-white p-1.5 border border-gray-200 rounded-sm shadow-sm flex items-center justify-center">
                      <img
                        src={irnData.qrData}
                        alt="Original QR Code"
                        className="w-full h-full object-contain aspect-square select-none"
                        style={{ imageRendering: "pixelated" }}
                      />
                    </div>
                    {!isLockedByTime && (
                      <div className="mt-2 flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => fileInputRef.current?.click()}
                          className="h-6 text-[10px] rounded-none gap-1 font-bold"
                        >
                          <Upload className="h-3 w-3" /> Replace Image
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          onClick={() => setIrnData(prev => ({ ...prev, qrData: "" }))}
                          className="h-6 text-[10px] rounded-none gap-1 font-bold"
                        >
                          <Trash2 className="h-3 w-3" /> Remove
                        </Button>
                      </div>
                    )}
                    <p className="text-[9px] text-gray-500 mt-1 font-medium">Original image & scan data preserved 1:1</p>
                  </div>
                ) : (
                  <div
                    onClick={() => { if (!isLockedByTime) fileInputRef.current?.click(); }}
                    className={cn(
                      "p-4 text-center flex flex-col items-center justify-center w-full h-full transition-colors",
                      isLockedByTime ? "cursor-not-allowed" : "cursor-pointer hover:bg-gray-50/80"
                    )}
                  >
                    <QrCode className="h-10 w-10 text-gray-400 mb-2 stroke-[1.5]" />
                    <p className="text-[11px] font-bold text-gray-700 uppercase">
                      {isLockedByTime ? "Record Locked" : "Click to upload or drag & drop"}
                    </p>
                    {!isLockedByTime && (
                      <>
                        <p className="text-[10px] text-blue-700 font-semibold mt-0.5">or press Ctrl+V to paste QR code image</p>
                        <p className="text-[9px] text-gray-400 mt-2 italic">Preserves exact pixels & encoding without modification</p>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
        <div className="mt-auto border-t bg-[#e1e1e1] p-3 flex justify-end gap-3 shadow-inner">
          <Button onClick={cancelEdit} variant="outline" className="rounded-none h-8 uppercase text-xs font-bold">
            <RotateCcw className="h-3.5 w-3.5 mr-1" /> Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={isSaving || isLockedByTime}
            className="rounded-none bg-emerald-700 hover:bg-emerald-800 text-white h-8 gap-2 uppercase text-xs font-bold"
          >
            {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save Modification
          </Button>
        </div>
      </div>
    );
  }

  // 11. Render Filter + Grid
  return (
    <div className="w-full flex flex-col bg-white min-h-full select-text">
      <div className="sap-header-title">IRN02 - Change E-Invoicing Data</div>

      {/* Selection / Filter Bar */}
      <div className="bg-[#e7ebf1] border-b border-[#b5c7de] px-4 py-1.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {/* Invoice No. Search */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">Invoice No:</label>
            <Input
              value={filterInvoiceNumber}
              onChange={(e) => setFilterInvoiceNumber(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleExecute()}
              placeholder="Search Invoice..."
              className="h-7 w-36 text-xs bg-white border-gray-400 rounded-none px-2 shadow-inner focus:bg-[#fff9c4] font-mono uppercase"
            />
          </div>

          {/* Plant MultiSelect */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">Plant:</label>
            <div className="w-52">
              <PlantMultiSelect
                plants={plants || []}
                selected={filterPlants}
                onChange={setFilterPlants}
                placeholder="Select Plant(s)"
                allowedPlantIds={allowedPlantIds}
              />
            </div>
          </div>

          {/* From Date */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">From:</label>
            <Input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="h-7 w-36 text-xs bg-white border-gray-400 rounded-none px-2 shadow-inner focus:bg-[#fff9c4]"
            />
          </div>

          {/* To Date */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">To:</label>
            <Input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="h-7 w-36 text-xs bg-white border-gray-400 rounded-none px-2 shadow-inner focus:bg-[#fff9c4]"
            />
          </div>

          {/* Action Buttons: Execute & Reset */}
          <div className="flex items-center gap-1.5">
            <Button
              onClick={handleExecute}
              disabled={isLoading}
              className="h-7 rounded-none bg-blue-700 hover:bg-blue-800 text-white text-[10px] font-bold uppercase gap-1 px-3 shadow-sm"
            >
              {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FileEdit className="h-3.5 w-3.5" />} Execute (F8)
            </Button>
            <Button
              onClick={handleReset}
              variant="outline"
              className="h-7 rounded-none bg-white border-gray-400 text-gray-700 text-[10px] font-bold uppercase gap-1 px-2.5 shadow-sm hover:bg-gray-100"
            >
              <RotateCcw className="h-3 w-3" /> Reset
            </Button>
          </div>
        </div>

        {/* Global Filter & Record Count */}
        <div className="flex items-center gap-2.5">
          <div className="relative flex items-center bg-white border border-gray-400 h-7 w-60 px-1 group focus-within:border-blue-500 shadow-inner">
            <Search className="h-3.5 w-3.5 text-gray-400 mr-1 shrink-0" />
            <input
              value={globalSearch}
              onChange={(e) => setGlobalSearch(e.target.value)}
              className="w-full h-full text-xs outline-none bg-transparent"
              placeholder="Filter Results..."
            />
            {globalSearch && (
              <button
                onClick={() => setGlobalSearch("")}
                className="text-gray-400 hover:text-red-600 text-xs px-1"
                title="Clear search"
              >
                ✕
              </button>
            )}
          </div>

          <div className="text-[11px] font-bold text-blue-700 uppercase tracking-tight bg-blue-50 border border-blue-200 px-2.5 py-1 rounded-sm shadow-sm whitespace-nowrap flex items-center gap-1">
            <span>Records:</span>
            <span className="text-blue-900 font-black text-xs">{isExecuted ? searchedResults.length : 0}</span>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-auto no-scrollbar relative bg-[#f8f9fa]">
        {!isExecuted ? (
          <div className="flex flex-col items-center justify-center py-40 text-gray-400 opacity-40 select-none">
            <Search className="h-20 w-20 stroke-1 mb-4" />
            <p className="text-sm font-black uppercase tracking-[0.3em]">Enter invoice no, plant, or date criteria, then execute (F8)</p>
          </div>
        ) : (
          <IRNResultGrid
            invoices={searchedResults}
            firms={firms}
            customerMap={customerMap}
            isLoading={isLoading}
            renderAction={(inv) => (
              <Button
                onClick={() => openEdit(inv)}
                variant="ghost"
                size="sm"
                className="h-6 w-full text-[9px] font-black uppercase text-emerald-700 hover:bg-emerald-100 rounded-none border border-emerald-200"
              >
                Modify
              </Button>
            )}
          />
        )}
      </div>

      <div className="bg-[#333e4f] p-1 px-4 flex justify-between items-center text-white text-[10px] font-bold uppercase shadow-inner shadow-black/40">
        <div className="flex gap-10 items-center">
          <span>IRN02 - Change E-Invoicing Data</span>
          <span className="opacity-50">|</span>
          <span>Records: {results.length}</span>
          <span className="opacity-50">|</span>
<span>Plants: {filterPlants.length > 0 ? filterPlants.join(", ") : "NONE"}</span>
        </div>
      </div>
    </div>
  );
}


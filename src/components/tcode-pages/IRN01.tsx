"use client";

import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useDatabase, useCollection, useMemoDatabase, updateDocumentNonBlocking } from "@/database";
import { collection, query, orderBy, doc, DocumentReference } from "@/database/mongo";
import { Search, Loader2, QrCode, ArrowLeft, CheckCircle2, X, RotateCcw, Calendar, FileDown, ArrowUpDown, ChevronUp, ChevronDown, Upload, Trash2, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import Image from "next/image";
import { toSAPDate } from "@/lib/date-utils";
import { SapDateInput } from "@/components/ui/sap-date-input";
import { getRecordPlantIds } from "@/lib/plant-master";
import { formatAmount } from "@/lib/number-utils";
import { downloadCsv } from "@/lib/csv-export";
import { IRNPreviewDialog, matchesDateRange, sapDateToTime } from "./IRNShared";
import { validateDuplicate } from "@/lib/duplicate-validator";
import PlantMultiSelect from "./PlantMultiSelect";

const getInitialDates = () => {
  const now = new Date();
  const past7 = new Date();
  past7.setDate(now.getDate() - 7);
  const toISO = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  return {
    from: toISO(past7),
    to: toISO(now)
  };
};

const sanitizeIrn = (val: string) => (val || "").replace(/[\s\-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "");

export const deriveIrnDescription = (invoice: any): string => {
  if (!invoice) return "N/A";

  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const rawDescriptions = items
    .map((it: any) => {
      const val = it.descName || it.desc || it.activity || it.materialName || it.description;
      return typeof val === "string" ? val.trim() : String(val || "").trim();
    })
    .filter(Boolean);

  // Fallback if no line items or descriptions exist
  if (rawDescriptions.length === 0) {
    return invoice.description || "N/A";
  }

  // Rule 1: If there is only ONE invoice row, display the exact Description from the invoice
  if (rawDescriptions.length === 1) {
    return rawDescriptions[0];
  }

  // Rule 2: If there are MULTIPLE invoice rows, identify common description/category + "multiple category"
  // Step A: Strip row-specific location/item portion (e.g., " for DELHI", " - GREATER NOIDA", " to ROORKEE")
  const stripLocation = (text: string): string => {
    if (!text) return "";
    const forMatch = text.match(/^(.*?)\s+for\s+/i);
    if (forMatch && forMatch[1].trim()) return forMatch[1].trim();

    const toMatch = text.match(/^(.*?)\s+to\s+/i);
    if (toMatch && toMatch[1].trim()) return toMatch[1].trim();

    const sepMatch = text.match(/^(.*?)\s*[-–—:@/]\s+/);
    if (sepMatch && sepMatch[1].trim()) return sepMatch[1].trim();

    return text.trim();
  };

  const strippedBases: string[] = rawDescriptions.map(stripLocation);
  const firstBase = strippedBases[0];
  const allMatchBase = strippedBases.every(
    (b: string) => b.toLowerCase() === firstBase.toLowerCase()
  );

  if (allMatchBase && firstBase) {
    return `${firstBase} multiple category`;
  }

  // Step B: Longest common word prefix across all rows
  const wordArrays: string[][] = rawDescriptions.map((d: string) => d.split(/\s+/));
  const commonWords: string[] = [];
  const firstRowWords = wordArrays[0] || [];

  for (let i = 0; i < firstRowWords.length; i++) {
    const targetWord = firstRowWords[i];
    const allHaveWord = wordArrays.every(
      (words: string[]) => words[i] && words[i].toLowerCase() === targetWord.toLowerCase()
    );
    if (allHaveWord) {
      commonWords.push(targetWord);
    } else {
      break;
    }
  }

  while (
    commonWords.length > 0 &&
    /^(for|to|at|in|from|of|on|-|@|:)$/i.test(commonWords[commonWords.length - 1])
  ) {
    commonWords.pop();
  }

  const commonPrefix = commonWords.join(" ").trim();
  if (commonPrefix) {
    return `${commonPrefix} multiple category`;
  }

  // Step C: Fallback to Charge Type (docCategory) or first base
  const fallback = invoice.docCategory || strippedBases[0] || "Services";
  return `${fallback} multiple category`;
};

export default function IRN01() {
  const db = useDatabase();
  const [selectedInvoice, setSelectedInvoice] = useState<any>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  const [search, setSearch] = useState("");
  const [assignedPlantId, setAssignedPlantId] = useState("");
  const [assignedPlantIds, setAssignedPlantIds] = useState<string[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);

  // Date and Plant filters (Default 1 week)
  const initialDates = useMemo(() => getInitialDates(), []);
  const [fromDate, setFromDate] = useState(initialDates.from);
  const [toDate, setToDate] = useState(initialDates.to);
  const [filterPlants, setFilterPlants] = useState<string[]>([]);

  const [irnData, setIrnData] = useState({
    irnNumber: "",
    ackNo: "",
    ackDate: new Date().toISOString().split('T')[0],
    qrData: "",
  });

  const [userName, setUserName] = useState("USER");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Preserve original QR code image without compression, resizing, or recreation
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

    // 1. Check clipboard items for image file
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

    // 2. Check clipboard files
    const files = Array.from(clipboard.files || []);
    for (const file of files) {
      if (file.type.startsWith("image/")) {
        e.preventDefault();
        handleProcessImageFile(file);
        return;
      }
    }

    // 3. Check if text starts with data:image/
    const pastedText = clipboard.getData("text")?.trim();
    if (pastedText && pastedText.startsWith("data:image/")) {
      e.preventDefault();
      setIrnData(prev => ({ ...prev, qrData: pastedText }));
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: "Original QR Code Data URL loaded successfully", isError: false }
      }));
    }
  }, [handleProcessImageFile]);

  // Global paste handler when selectedInvoice modal is open
  useEffect(() => {
    if (!selectedInvoice) return;
    const onWindowPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement;
      const isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
      const hasImage = Array.from(e.clipboardData?.items || []).some(it => it.type.startsWith('image/'));
      if (isInput && !hasImage) return;

      handleQrPaste(e);
    };

    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [selectedInvoice, handleQrPaste]);

  useEffect(() => {
    const stored = localStorage.getItem("sikka_user");
    if (stored) {
      const parsed = JSON.parse(stored);
      const sysAdmin = parsed.username === "ajaysomra" || parsed.role === 'admin';
      setIsAdmin(sysAdmin);
      const plantIds = Array.isArray(parsed.assignedPlantIds)
        ? parsed.assignedPlantIds
        : (parsed.assignedPlantId ? [parsed.assignedPlantId] : []);
      setAssignedPlantIds(plantIds);
      setAssignedPlantId(parsed.assignedPlantId || "");
      setUserName(parsed.name || parsed.username || "USER");
      if (!sysAdmin && plantIds.length > 0) {
        setFilterPlants([...plantIds]);
      }
    }
  }, []);

  const allowedPlantIds = useMemo(() => {
    if (isAdmin) return undefined;
    return assignedPlantIds.length > 0 ? assignedPlantIds : (assignedPlantId ? [assignedPlantId] : undefined);
  }, [isAdmin, assignedPlantIds, assignedPlantId]);

  const invoicesQuery = useMemoDatabase(() => query(collection(db, "sales_invoices"), orderBy("createdAt", "desc")), [db]);
  const { data: allInvoices, isLoading } = useCollection(invoicesQuery);
  const plantsQuery = useMemoDatabase(() => collection(db, "plants"), [db]);
  const { data: plants } = useCollection(plantsQuery);
  const customersQuery = useMemoDatabase(() => collection(db, "customers"), [db]);
  const { data: customers } = useCollection(customersQuery);
  const firmsQuery = useMemoDatabase(() => collection(db, "firms"), [db]);
  const { data: firms } = useCollection(firmsQuery);

  const customerMap = useMemo(() => {
    const map: Record<string, any> = {};
    customers?.forEach(c => { map[c.customerId] = c; });
    return map;
  }, [customers]);

  const filteredInvoices = useMemo(() => {
    if (!allInvoices) return [];
    let base = allInvoices;

    // 1. Plant authorization for non-admin
    if (!isAdmin) {
      const allowed = assignedPlantIds.length > 0 ? assignedPlantIds : (assignedPlantId ? [assignedPlantId] : []);
      if (allowed.length > 0) {
        base = base.filter(i => allowed.includes(i.plantId));
      }
    }

    // 2. Filter by user-selected Plant(s)
    if (filterPlants.length > 0) {
      base = base.filter(i => filterPlants.includes(i.plantId));
    }

    // 3. Exclude Cancelled, Non-Tax Invoices, and those with IRN already
    base = base.filter(i =>
      (!i.irnNumber || i.irnNumber.trim() === "") &&
      i.status !== "Cancelled" &&
      i.docType?.toUpperCase() !== "NON-TAX INVOICE"
    );

    // 4. Date Range Filter
    if (fromDate || toDate) {
      base = base.filter(i => {
        const invDate = i.invoiceDate || i.createdAt;
        return matchesDateRange(invDate, fromDate, toDate);
      });
    }

    // 5. Search query filter
    if (search.trim()) {
      const q = search.toLowerCase().trim();
      base = base.filter(i =>
        i.invoiceNumber?.toLowerCase().includes(q) ||
        i.plantId?.toLowerCase().includes(q) ||
        customerMap[i.billTo]?.name?.toLowerCase().includes(q) ||
        customerMap[i.shipTo]?.name?.toLowerCase().includes(q) ||
        customerMap[i.billTo]?.gstin?.toLowerCase().includes(q) ||
        customerMap[i.shipTo]?.gstin?.toLowerCase().includes(q) ||
        i.docCategory?.toLowerCase().includes(q) ||
        i.billMonth?.toLowerCase().includes(q) ||
        i.billYear?.toLowerCase().includes(q)
      );
    }

    return base;
  }, [allInvoices, search, isAdmin, assignedPlantId, assignedPlantIds, filterPlants, fromDate, toDate, customerMap]);

  const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' } | null>(null);

  const handleSort = (key: string) => {
    let direction: 'asc' | 'desc' = 'asc';
    if (sortConfig && sortConfig.key === key && sortConfig.direction === 'asc') {
      direction = 'desc';
    }
    setSortConfig({ key, direction });
  };

  const sortedInvoices = useMemo(() => {
    if (!filteredInvoices) return [];
    if (!sortConfig) return filteredInvoices;

    return [...filteredInvoices].sort((a, b) => {
      let aVal: any;
      let bVal: any;

      if (sortConfig.key === 'invoiceDate') {
        aVal = sapDateToTime(a.invoiceDate || a.createdAt);
        bVal = sapDateToTime(b.invoiceDate || b.createdAt);
      } else if (sortConfig.key === 'consignee') {
        const aConsignee = customerMap[a.shipTo]?.name || customerMap[a.billTo]?.name || a.billTo || "";
        const aState = customerMap[a.shipTo]?.stateName || customerMap[a.billTo]?.stateName || "";
        aVal = (aState && aState !== "-" ? `${aConsignee} - ${aState}` : aConsignee).toLowerCase();

        const bConsignee = customerMap[b.shipTo]?.name || customerMap[b.billTo]?.name || b.billTo || "";
        const bState = customerMap[b.shipTo]?.stateName || customerMap[b.billTo]?.stateName || "";
        bVal = (bState && bState !== "-" ? `${bConsignee} - ${bState}` : bConsignee).toLowerCase();
      } else if (sortConfig.key === 'docCategory') {
        aVal = (a.docCategory ? (a.billMonth ? `${a.docCategory} - ${a.billMonth}` : a.docCategory) : (a.billMonth || "")).toLowerCase();
        bVal = (b.docCategory ? (b.billMonth ? `${b.docCategory} - ${b.billMonth}` : b.docCategory) : (b.billMonth || "")).toLowerCase();
      } else if (sortConfig.key.startsWith('totals.')) {
        const sub = sortConfig.key.split('.')[1];
        aVal = Number(a.totals?.[sub] || 0);
        bVal = Number(b.totals?.[sub] || 0);
      } else {
        aVal = a[sortConfig.key] || "";
        bVal = b[sortConfig.key] || "";
      }

      if (typeof aVal === 'number' && typeof bVal === 'number') {
        return sortConfig.direction === 'asc' ? aVal - bVal : bVal - aVal;
      }

      const aStr = String(aVal).toLowerCase();
      const bStr = String(bVal).toLowerCase();
      if (aStr < bStr) return sortConfig.direction === 'asc' ? -1 : 1;
      if (aStr > bStr) return sortConfig.direction === 'asc' ? 1 : -1;
      return 0;
    });
  }, [filteredInvoices, sortConfig, customerMap]);

  const handleCsvExport = useCallback(() => {
    if (sortedInvoices.length === 0) {
      window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: "No records to export", isError: true } }));
      return;
    }
    const headers = [
      "#",
      "Plant",
      "Invoice Number",
      "Invoice Date",
      "Working Month",
      "Consignee",
      "Charge Type",
      "Taxable Amount",
      "CGST",
      "SGST",
      "IGST",
      "Gross Amount"
    ];
    const rows = sortedInvoices.map((inv, i) => {
      const consigneeName = customerMap[inv.shipTo]?.name || customerMap[inv.billTo]?.name || inv.billTo || "-";
      const stateName = customerMap[inv.shipTo]?.stateName || customerMap[inv.billTo]?.stateName || "";
      const displayConsignee = stateName && stateName !== "-" ? `${consigneeName} - ${stateName}` : consigneeName;
      const displayChargeType = inv.docCategory ? (inv.billMonth ? `${inv.docCategory} - ${inv.billMonth}` : inv.docCategory) : (inv.billMonth || "-");
      return [
        i + 1,
        inv.plantId || "-",
        inv.invoiceNumber || "-",
        inv.invoiceDate || "-",
        inv.billMonth || "-",
        displayConsignee,
        displayChargeType,
        inv.totals?.taxableAmount || 0,
        inv.totals?.cgst || 0,
        inv.totals?.sgst || 0,
        inv.totals?.igst || 0,
        inv.totals?.grossAmount || 0
      ];
    });
    downloadCsv("IRN01_Pending_IRN", headers, rows);
  }, [sortedInvoices, customerMap]);

  const handleExecute = useCallback(async () => {
    if (!selectedInvoice) {
      window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: "Error: No invoice selected", isError: true } }));
      return;
    }

    // Mandatory fields: IRN Number, ACK Number, ACK Date, QR Code
    const cleanIrn = sanitizeIrn(irnData.irnNumber);
    const missing: string[] = [];
    if (!cleanIrn) missing.push("IRN Number");
    if (!irnData.ackNo?.trim()) missing.push("ACK Number");
    if (!irnData.ackDate?.trim()) missing.push("ACK Date");
    if (!irnData.qrData?.trim()) missing.push("QR Code");
    if (missing.length > 0) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: `Validation Error: Missing mandatory field(s): ${missing.join(", ")}`, isError: true }
      }));
      return;
    }

    setIsGenerating(true);
    try {
      // Duplicate validation across all plants (collection-level, regardless of selected plant)
      const irnError = await validateDuplicate(db, "sales_invoices", "irnNumber", cleanIrn);
      if (irnError) {
        window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: irnError, isError: true } }));
        setIsGenerating(false);
        return;
      }
      const ackError = await validateDuplicate(db, "sales_invoices", "ackNo", irnData.ackNo);
      if (ackError) {
        window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: ackError, isError: true } }));
        setIsGenerating(false);
        return;
      }

      // Sync Invoice Date with ACK Date as per requirement
      const syncedDate = toSAPDate(irnData.ackDate);

      updateDocumentNonBlocking(doc(db, "sales_invoices", selectedInvoice.id), {
        irnNumber: cleanIrn,
        ackNo: irnData.ackNo.trim().toUpperCase(),
        ackDate: syncedDate,
        invoiceDate: syncedDate, // Ensure Invoice Date is updated to match ACK Date
        qrData: irnData.qrData,
        irnStatus: "Generated",
        irnUpdatedAt: new Date().toISOString(),
        irnGeneratedBy: userName
      });

      window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: `IRN generated for invoice ${selectedInvoice.invoiceNumber}`, isError: false } }));
      setTimeout(() => {
        setSelectedInvoice(null);
        setIrnData({ irnNumber: "", ackNo: "", ackDate: new Date().toISOString().split('T')[0], qrData: "" });
        setIsGenerating(false);
      }, 500);
    } catch (e) {
      window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: "System Error: IRN generation failed", isError: true } }));
      setIsGenerating(false);
    }
  }, [db, selectedInvoice, irnData, userName]);

  const SortIcon = ({ column }: { column: string }) => {
    if (sortConfig?.key !== column) return <ArrowUpDown className="h-3 w-3 ml-1 opacity-30 shrink-0 inline-block" />;
    return sortConfig.direction === 'asc' ? <ChevronUp className="h-3 w-3 ml-1 text-blue-700 shrink-0 inline-block" /> : <ChevronDown className="h-3 w-3 ml-1 text-blue-700 shrink-0 inline-block" />;
  };

  if (selectedInvoice) {
    const consignee = customerMap[selectedInvoice.billTo];
    const shipTo = customerMap[selectedInvoice.shipTo] || consignee;
    const totals = selectedInvoice.totals || {};
    const item1 = selectedInvoice.items?.[0] || {};
    const gstPct = totals.avgGst || 0;
    const isInterstate = totals.isInterstate;
    const firm = firms?.find(f => getRecordPlantIds(f).includes(selectedInvoice.plantId));

    const description = deriveIrnDescription(selectedInvoice);
    const totalQuantity = selectedInvoice.totals?.totalQty || 0;
    const quantityWithUom = totalQuantity ? `${Number(totalQuantity).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 3 })} ${item1.uom || "PCS"}` : "0 PCS";
    const invoiceDate = selectedInvoice.invoiceDate || selectedInvoice.createdAt || "";

    return (
      <div className="w-full flex flex-col bg-white min-h-full select-text animate-in slide-in-from-right duration-300">
        <div className="bg-[#dae8f5] px-4 py-1 border-b border-gray-300 flex items-center justify-between">
          <div className="flex items-center gap-4">
            <button onClick={() => setSelectedInvoice(null)} className="p-1 hover:bg-black/5 rounded text-blue-800"><ArrowLeft className="h-4 w-4" /></button>
            <h2 className="text-[13px] font-bold text-gray-800 uppercase italic tracking-wider">Generate IRN: Invoice {selectedInvoice.invoiceNumber}</h2>
          </div>
        </div>
        <div className="p-4 space-y-4">
          <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f9f9f9]">
            <div className="bg-[#dae8f5] px-3 py-0.5 border-b border-[#b5c7de] text-[11px] font-semibold text-gray-700">Invoice Context</div>
            <div className="p-3 grid grid-cols-4 gap-x-6 gap-y-4 text-[11px]">
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Plant</label><span className="font-bold">{selectedInvoice.plantId}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Consignor Name</label><span className="font-bold truncate">{firm?.name || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Consignor GSTIN</label><span className="font-bold font-mono">{firm?.gstin || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Consignor State</label><span className="font-bold">{firm?.stateName || firm?.state || "N/A"}</span></div>

              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Bill-to Party Name</label><span className="font-bold truncate">{consignee?.name || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Bill-to Party GSTIN</label><span className="font-bold font-mono">{consignee?.gstin || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Bill-to Party State</label><span className="font-bold">{consignee?.stateName || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Invoice No.</label><span className="font-bold text-blue-700">{selectedInvoice.invoiceNumber}</span></div>

              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Invoice Date</label><span className="font-bold">{invoiceDate}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Inventory Type</label><span className="font-bold uppercase">{selectedInvoice.inventoryType || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Document Type</label><span className="font-bold uppercase">{selectedInvoice.docType || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Charge Type</label><span className="uppercase">{selectedInvoice.docCategory ? (selectedInvoice.billMonth ? `${selectedInvoice.docCategory} - ${selectedInvoice.billMonth}` : selectedInvoice.docCategory) : "N/A"}</span></div>

              <div className="col-span-2"><label className="text-gray-500 block uppercase font-bold text-[9px]">Description</label><span className="font-bold truncate block">{description}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Total Quantity with UOM</label><span className="font-bold">{quantityWithUom}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">HSN/SAC Code</label><span className="font-bold">{item1.hsn || "N/A"}</span></div>
              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">Taxable Amount</label><span className="font-bold">₹ {formatAmount(totals.taxableAmount)}</span></div>

              <div><label className="text-gray-500 block uppercase font-bold text-[9px]">GST Rate (%)</label><span className="font-bold">{gstPct.toFixed(2)}</span></div>
              {!isInterstate ? (
                <>
                  <div><label className="text-gray-500 block uppercase font-bold text-[9px]">CGST Amount</label><span className="font-bold">₹ {formatAmount(totals.cgst)}</span></div>
                  <div><label className="text-gray-500 block uppercase font-bold text-[9px]">SGST Amount</label><span className="font-bold">₹ {formatAmount(totals.sgst)}</span></div>
                </>
              ) : (
                <>
                  <div className="col-span-2"><label className="text-gray-500 block uppercase font-bold text-[9px]">IGST Amount</label><span className="font-bold">₹ {formatAmount(totals.igst)}</span></div>
                </>
              )}

              <div className="bg-emerald-700 p-1.5 rounded-sm text-white col-span-4 flex justify-between items-center mt-2 shadow-sm">
                <span className="uppercase font-bold text-[9px] tracking-widest">Gross Payable Amount (Final Settlement)</span>
                <span className="font-black text-[13px]">₹ {formatAmount(selectedInvoice.totals?.grossAmount)}</span>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-6">
            <div className="col-span-2 border border-[#b5c7de] rounded-sm overflow-hidden bg-[#f0f4f8]">
              <div className="bg-[#dae8f5] px-3 py-1 border-b border-[#b5c7de] text-[12px] font-bold text-blue-900 flex items-center gap-2"><QrCode className="h-4 w-4" /> IRN Data Entry</div>
              <div className="p-4 space-y-4">
                <div className="sap-selection-row">
                  <label className="sap-label w-40">IRN Number</label>
                  <Input
                    value={irnData.irnNumber}
                    onChange={e => setIrnData(prev => ({ ...prev, irnNumber: sanitizeIrn(e.target.value) }))}
                    onPaste={e => {
                      const pasted = e.clipboardData?.getData("text");
                      if (pasted) {
                        e.preventDefault();
                        setIrnData(prev => ({ ...prev, irnNumber: sanitizeIrn(pasted) }));
                      }
                    }}
                    placeholder="Enter or paste IRN Number"
                    className="font-mono text-[11px] tracking-widest"
                  />
                </div>
                <div className="sap-selection-row"><label className="sap-label w-40">ACK Number</label><Input value={irnData.ackNo} onChange={e => setIrnData({ ...irnData, ackNo: e.target.value })} className="font-mono w-64" /></div>
                <div className="sap-selection-row"><label className="sap-label w-40">ACK Date</label><SapDateInput value={irnData.ackDate} onChange={val => setIrnData({ ...irnData, ackDate: val })} className="w-48" /></div>
              </div>
            </div>
            <div className="border border-[#b5c7de] rounded-sm overflow-hidden bg-white flex flex-col">
              <div className="bg-[#dae8f5] px-3 py-1 border-b border-[#b5c7de] text-[12px] font-bold text-gray-700 flex items-center justify-between">
                <span className="flex items-center gap-1.5"><QrCode className="h-4 w-4 text-blue-900" /> Original QR Code</span>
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
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleProcessImageFile(file);
                  e.target.value = "";
                }}
              />
              <div
                onPaste={handleQrPaste}
                onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) handleProcessImageFile(file);
                }}
                className={`m-3 border-2 border-dashed rounded-sm flex flex-col items-center justify-center relative min-h-[190px] transition-colors ${
                  isDragging ? "border-blue-500 bg-blue-50/50" : "border-gray-300 bg-white"
                }`}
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
                    <p className="text-[9px] text-gray-500 mt-1 font-medium">Original image & scan data preserved 1:1</p>
                  </div>
                ) : (
                  <div
                    onClick={() => fileInputRef.current?.click()}
                    className="p-4 text-center cursor-pointer flex flex-col items-center justify-center w-full h-full hover:bg-gray-50/80 transition-colors"
                  >
                    <QrCode className="h-10 w-10 text-gray-400 mb-2 stroke-[1.5]" />
                    <p className="text-[11px] font-bold text-gray-700 uppercase">Click to upload or drag & drop</p>
                    <p className="text-[10px] text-blue-700 font-semibold mt-0.5">or press Ctrl+V to paste QR code image</p>
                    <p className="text-[9px] text-gray-400 mt-2 italic">Preserves exact pixels & encoding without modification</p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
        <div className="mt-auto border-t bg-[#e1e1e1] p-3 flex justify-end gap-3 shadow-inner">
          <Button onClick={() => setSelectedInvoice(null)} variant="outline" className="rounded-none h-8 uppercase text-xs font-bold">Cancel</Button>
          <Button onClick={handleExecute} disabled={isGenerating} className="rounded-none bg-emerald-700 hover:bg-emerald-800 text-white h-8 gap-2 uppercase text-xs font-bold">{isGenerating ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />} Generate IRN</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full flex flex-col bg-white min-h-full select-text">
      <div className="sap-header-title">IRN01 - E-Invoicing Control Center (Pending IRN)</div>

      {/* Selection / Filter Bar */}
      <div className="bg-[#e7ebf1] border-b border-[#b5c7de] px-4 py-1.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {/* Plant MultiSelect */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">Plant:</label>
            <div className="w-56">
              <PlantMultiSelect
                plants={plants || []}
                selected={filterPlants}
                onChange={setFilterPlants}
                placeholder="All Authorized Plants"
                allowedPlantIds={allowedPlantIds}
              />
            </div>
          </div>

          {/* From Date */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">From Date:</label>
            <Input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="h-7 w-36 text-xs bg-white border-gray-400 rounded-none px-2 shadow-inner focus:bg-[#fff9c4]"
            />
          </div>

          {/* To Date */}
          <div className="flex items-center gap-1.5">
            <label className="text-[11px] font-bold text-gray-700 uppercase whitespace-nowrap">To Date:</label>
            <Input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="h-7 w-36 text-xs bg-white border-gray-400 rounded-none px-2 shadow-inner focus:bg-[#fff9c4]"
            />
          </div>

          {/* Quick Presets */}
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                const init = getInitialDates();
                setFromDate(init.from);
                setToDate(init.to);
              }}
              className="h-7 text-[10px] font-bold uppercase rounded-none bg-white border-gray-400 text-gray-700 hover:bg-gray-100 px-2"
              title="Filter to Last 7 Days (1 Week)"
            >
              1 Week
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setFromDate("");
                setToDate("");
              }}
              className="h-7 text-[10px] font-bold uppercase rounded-none bg-white border-gray-400 text-gray-700 hover:bg-gray-100 px-2"
              title="Show All Dates"
            >
              All Dates
            </Button>
            {(fromDate || toDate || filterPlants.length > 0 || search) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  const init = getInitialDates();
                  setFromDate(init.from);
                  setToDate(init.to);
                  setFilterPlants(isAdmin ? [] : (assignedPlantIds.length > 0 ? [...assignedPlantIds] : []));
                  setSearch("");
                }}
                className="h-7 text-[10px] font-bold uppercase text-red-600 hover:bg-red-50 hover:text-red-700 px-2 flex items-center gap-1"
                title="Reset all filters to default"
              >
                <RotateCcw className="h-3 w-3" /> Reset
              </Button>
            )}
          </div>
        </div>

        {/* Search, Export & Pending Count */}
        <div className="flex items-center gap-2.5">
          <div className="relative flex items-center bg-white border border-gray-400 h-7 w-60 px-1 group focus-within:border-blue-500 shadow-inner">
            <Search className="h-3.5 w-3.5 text-gray-400 mr-1 shrink-0" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-full text-xs outline-none bg-transparent"
              placeholder="Search Invoices..."
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                className="text-gray-400 hover:text-red-600 text-xs px-1"
                title="Clear search"
              >
                ✕
              </button>
            )}
          </div>

          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleCsvExport}
                  className="h-7 text-[10px] font-bold uppercase rounded-none bg-white border-gray-400 text-emerald-800 hover:bg-emerald-50 hover:text-emerald-900 px-2 flex items-center gap-1 shadow-sm"
                  title="Export to Excel / CSV"
                >
                  <FileDown className="h-3.5 w-3.5 text-emerald-700" />
                  <span>Export Excel</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent>Export filtered records to Excel (CSV)</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <div className="text-[11px] font-bold text-red-700 uppercase tracking-tight bg-red-50 border border-red-200 px-2.5 py-1 rounded-sm shadow-sm whitespace-nowrap flex items-center gap-1.5">
            <span>Pending:</span>
            <span className="text-red-900 font-black text-xs">{sortedInvoices.length}</span>
          </div>
        </div>
      </div>
      <div className="flex-1 overflow-auto no-scrollbar">
        <Table className="min-w-[1800px] sap-alv-grid">
          <TableHeader className="sap-alv-header">
            <TableRow className="h-9">
              <TableHead className="text-[10px] font-bold border-r w-12 text-center text-black bg-[#e1e1e1]">#</TableHead>
              <TableHead className="text-[10px] font-bold border-r w-32 text-center text-black bg-[#e1e1e1]">Action</TableHead>
              <TableHead onClick={() => handleSort('plantId')} className="text-[10px] font-bold border-r w-24 text-center text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-center">Plant <SortIcon column="plantId" /></div></TableHead>
              <TableHead onClick={() => handleSort('invoiceNumber')} className="text-[10px] font-bold border-r w-40 text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center">Invoice Number <SortIcon column="invoiceNumber" /></div></TableHead>
              <TableHead onClick={() => handleSort('invoiceDate')} className="text-[10px] font-bold border-r w-32 text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center">Date <SortIcon column="invoiceDate" /></div></TableHead>
              <TableHead onClick={() => handleSort('billMonth')} className="text-[10px] font-bold border-r w-36 text-center text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-center">Working Month <SortIcon column="billMonth" /></div></TableHead>
              <TableHead onClick={() => handleSort('consignee')} className="text-[10px] font-bold border-r w-80 text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center">Consignee <SortIcon column="consignee" /></div></TableHead>
              <TableHead onClick={() => handleSort('docCategory')} className="text-[10px] font-bold border-r w-40 text-center text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-center">Charge Type <SortIcon column="docCategory" /></div></TableHead>
              <TableHead onClick={() => handleSort('totals.taxableAmount')} className="text-[10px] font-bold border-r w-36 text-right text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-end">Taxable Amount <SortIcon column="totals.taxableAmount" /></div></TableHead>
              <TableHead onClick={() => handleSort('totals.cgst')} className="text-[10px] font-bold border-r w-32 text-right text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-end">CGST <SortIcon column="totals.cgst" /></div></TableHead>
              <TableHead onClick={() => handleSort('totals.sgst')} className="text-[10px] font-bold border-r w-32 text-right text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-end">SGST <SortIcon column="totals.sgst" /></div></TableHead>
              <TableHead onClick={() => handleSort('totals.igst')} className="text-[10px] font-bold border-r w-32 text-right text-black cursor-pointer hover:bg-gray-200 select-none"><div className="flex items-center justify-end">IGST <SortIcon column="totals.igst" /></div></TableHead>
              <TableHead onClick={() => handleSort('totals.grossAmount')} className="text-[10px] font-bold text-right pr-6 text-black bg-blue-50/50 w-40 cursor-pointer hover:bg-blue-100 select-none"><div className="flex items-center justify-end">Gross Amount <SortIcon column="totals.grossAmount" /></div></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow><TableCell colSpan={13} className="text-center py-24 text-[14px] text-black opacity-40">RETRIEVING RECORDS...</TableCell></TableRow>
            ) : sortedInvoices.map((inv, i) => {
              const consigneeName = customerMap[inv.shipTo]?.name || customerMap[inv.billTo]?.name || inv.billTo || "-";
              const stateName = customerMap[inv.shipTo]?.stateName || customerMap[inv.billTo]?.stateName || "";
              const displayConsignee = stateName && stateName !== "-" ? `${consigneeName} - ${stateName}` : consigneeName;
              
              return (
                <TableRow key={inv.id} className="h-9 hover:bg-blue-50/50 border-b border-gray-200 group text-[14px] text-black">
                  <TableCell className="p-0 text-center text-black text-[14px] border-r">{i + 1}</TableCell>
                  <TableCell className="p-0 border-r text-center px-1">
                    <Button onClick={() => setSelectedInvoice(inv)} variant="ghost" size="sm" className="h-6 w-full text-[10px] font-black uppercase text-emerald-700 hover:bg-emerald-100 rounded-none border border-emerald-200">Generate IRN</Button>
                  </TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-center text-black font-semibold">{inv.plantId}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-black font-semibold">
                    <IRNPreviewDialog
                      invoice={inv}
                      firms={firms}
                      customerMap={customerMap}
                      trigger={
                        <span className="cursor-pointer hover:underline text-black font-semibold text-[10px]">
                          {inv.invoiceNumber}
                        </span>
                      }
                    />
                  </TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-black">{inv.invoiceDate}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-center uppercase text-black font-semibold">{inv.billMonth || "-"}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r truncate text-black font-semibold uppercase" title={displayConsignee}>
                    {displayConsignee}
                  </TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-center uppercase text-black font-semibold">
                    {inv.docCategory ? (inv.billMonth ? `${inv.docCategory} - ${inv.billMonth}` : inv.docCategory) : (inv.billMonth || "-")}
                  </TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-right text-black font-semibold">₹ {formatAmount(inv.totals?.taxableAmount)}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-right text-black font-semibold">₹ {formatAmount(inv.totals?.cgst)}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-right text-black font-semibold">₹ {formatAmount(inv.totals?.sgst)}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-right text-black font-semibold">₹ {formatAmount(inv.totals?.igst)}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] text-right text-black font-bold pr-6 bg-blue-50/30 group-hover:bg-blue-50/50 transition-colors">₹ {formatAmount(inv.totals?.grossAmount)}</TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

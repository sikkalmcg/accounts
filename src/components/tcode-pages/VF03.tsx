"use client";

import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useDatabase, useCollection, useMemoDatabase } from "@/database";
import { collection, query, orderBy } from "@/database/mongo";
import { Search, Filter, Download, Printer, ArrowUpDown, ChevronUp, ChevronDown, PrinterIcon, X, Clock, CheckCircle2, FileDown, RotateCcw, ShieldCheck, Settings, History, AlertCircle, XCircle, Loader2 } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogClose } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import dynamic from "next/dynamic";
import { cn } from "@/lib/utils";
import PlantMultiSelect from "./PlantMultiSelect";
import { downloadCsv, formatSapDateTime } from "@/lib/csv-export";
import { getRecordPlantIds } from "@/lib/plant-master";
import { matchesDateRange } from "./IRNShared";
import DscSigningDialog, { getCertDisplayStatus, isInvoiceIrnComplete } from "./DscSigningDialog";
import { DscAuditLog, DscCertificate, DscRowStatus, DscSignatureMetadata, formatDscSignatureDate } from "@/lib/dsc-types";
import { computeItemTableColumns, getInvoiceItemCellValue, type ItemTableColumnInput } from "@/lib/invoice-items-table";
import InvoiceCompanyHeader from "./InvoiceCompanyHeader";
import {
  detectLocalDscSigningCapability,
  detectLocalDscTokens,
  fetchDscAuditHistory,
  getSavedDscCertificateId,
  isUsableWindowsStoreCertificate,
  signInvoiceWithHardwareDscToken,
  type DscSigningCapability,
} from "@/lib/dsc-token-bridge";

const LazySignedInvoicePdfPreview = dynamic(() => import("./SignedInvoicePdfPreview"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full min-h-[240px] w-full items-center justify-center text-sm text-gray-600">
      Loading signed PDF preview…
    </div>
  ),
});

function SignedInvoicePreviewPanel({
  pdfData,
  invoiceNumber,
}: {
  pdfData: string;
  invoiceNumber: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pdfObjectUrl, setPdfObjectUrl] = useState<string | null>(null);
  const timeoutRef = useRef<number | null>(null);

  const clearTimeoutRef = useCallback(() => {
    if (timeoutRef.current !== null) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    setLoadError(null);
    clearTimeoutRef();
    timeoutRef.current = window.setTimeout(() => {
      setLoadError("The signed PDF preview did not become ready. Retry or open the PDF in a new tab.");
    }, 16000);
    return clearTimeoutRef;
  }, [pdfData, attempt, clearTimeoutRef]);

  useEffect(() => {
    if (!loadError) {
      setPdfObjectUrl(null);
      return;
    }
    const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i.exec(pdfData);
    if (!match) {
      setPdfObjectUrl(null);
      return;
    }
    try {
      const binary = atob(match[1].replace(/\s/g, ""));
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes.buffer], { type: "application/pdf" }));
      setPdfObjectUrl(url);
      return () => URL.revokeObjectURL(url);
    } catch {
      setPdfObjectUrl(null);
    }
  }, [pdfData, loadError]);

  if (loadError) {
    return (
      <div role="alert" className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-sm text-red-700">
        <p>{loadError}</p>
        <div className="flex items-center gap-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              clearTimeoutRef();
              setLoadError(null);
              setAttempt((value) => value + 1);
            }}
          >
            Retry
          </Button>
          {pdfObjectUrl && (
            <a href={pdfObjectUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline">
              Open signed PDF in new tab
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <LazySignedInvoicePdfPreview
      key={`${invoiceNumber}-${attempt}`}
      pdfData={pdfData}
      invoiceNumber={invoiceNumber}
      onPreviewSettled={clearTimeoutRef}
    />
  );
}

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

// Utility to convert number to Indian words
const numberToWords = (num: number): string => {
  const a = ['', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ', 'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const n = ('000000000' + Math.floor(num)).substr(-9).match(/^(\d{2})(\d{2})(\d{2})(\d{1})(\d{2})$/);
  if (!n) return '';
  let str = '';
  str += (Number(n[1]) != 0) ? (a[Number(n[1])] || b[Number(n[1][0])] + ' ' + a[Number(n[1][1])]) + 'Crore ' : '';
  str += (Number(n[2]) != 0) ? (a[Number(n[2])] || b[Number(n[2][0])] + ' ' + a[Number(n[2][1])]) + 'Lakh ' : '';
  str += (Number(n[3]) != 0) ? (a[Number(n[3])] || b[Number(n[3][0])] + ' ' + a[Number(n[3][1])]) + 'Thousand ' : '';
  str += (Number(n[4]) != 0) ? (a[Number(n[4])] || b[Number(n[4][0])] + ' ' + a[Number(n[4][1])]) + 'Hundred ' : '';
  str += (Number(n[5]) != 0) ? ((str != '') ? 'And ' : '') + (a[Number(n[5])] || b[Number(n[5][0])] + ' ' + a[Number(n[5][1])]) : '';
  return `Rupees ${str.trim()} Only`;
};
export const InvoicePreview = ({ invoice, copyLabel, firms, customerMap }: { invoice: any; copyLabel: string, firms: any[] | null, customerMap: Record<string, any> }) => {
  const firm = invoice.snapshotFirm || firms?.find(f => getRecordPlantIds(f).includes(invoice.plantId)) || {};
  const billToCust = invoice.snapshotBillTo || customerMap[invoice.billTo] || {};
  const shipToCust = invoice.snapshotShipTo || customerMap[invoice.shipTo] || billToCust || {};

  const totals = invoice.totals || {};
  const taxable = totals.taxableAmount || 0;
  const cgst = totals.cgst || 0;
  const sgst = totals.sgst || 0;
  const igst = totals.igst || 0;
  const isInterstate = totals.isInterstate || false;
  const avgGst = totals.avgGst || 0;

  const rawTotal = taxable + cgst + sgst + igst;
  const roundedTotal = Math.round(rawTotal);
  const roundOff = (roundedTotal - rawTotal).toFixed(2);

  const isNonTax = invoice.docType?.toUpperCase() === "NON-TAX INVOICE";
  const customHeaders = invoice.customHeaders || [];
  const items = invoice.items || [];
  const itemTableMeasureRef = useRef<HTMLDivElement>(null);
  const [itemTableMeasure, setItemTableMeasure] = useState({ width: 714, fontFamily: "sans-serif" });

  useEffect(() => {
    const container = itemTableMeasureRef.current;
    if (!container) return;

    const updateMeasurement = () => {
      const table = container.querySelector("table");
      const computedFont = window.getComputedStyle(table || container).fontFamily || "sans-serif";
      const width = container.getBoundingClientRect().width;
      if (width <= 0) return;

      setItemTableMeasure((current) =>
        current.width === width && current.fontFamily === computedFont
          ? current
          : { width, fontFamily: computedFont }
      );
    };

    const observer = new ResizeObserver(updateMeasurement);
    observer.observe(container);
    updateMeasurement();
    return () => observer.disconnect();
  }, []);

  // Determine whether the Activity column should be printed (only if any item has a non-blank Activity value)
  const showActivityColumn = items.some((item: any) => item?.activity && String(item.activity).trim() !== "");

  // Filter custom Billing Item columns: keep only columns where at least one item has a non-blank value
  const visibleCustomHeaders = useMemo<Array<{ label: string; index: number }>>(
    () => customHeaders
      .map((label: string, index: number) => ({ label, index }))
      .filter(({ index }: { label: string; index: number }) =>
        items.some((item: any) => item?.customValues?.[index] !== undefined && String(item.customValues[index]).trim() !== "")
      ),
    [customHeaders, items]
  );

  const itemTableLayout = useMemo(() => {
    const columns: ItemTableColumnInput[] = [
      {
        key: "index",
        label: "#",
        kind: "compact",
        values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, "index", index)),
      },
      {
        key: "description",
        label: "Item Description",
        kind: "flexible",
        values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, "description", index)),
      },
    ];
    if (showActivityColumn) {
      columns.push({
        key: "activity",
        label: "Activity",
        kind: "flexible",
        values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, "activity", index)),
      });
    }
    visibleCustomHeaders.forEach(({ label, index }) => {
      const key = `custom-${index}`;
      columns.push({
        key,
        label,
        kind: "compact",
        values: items.map((item: any, rowIndex: number) => getInvoiceItemCellValue(item, key, rowIndex)),
      });
    });
    [
      { key: "hsn", label: "HSN/SAC" },
      { key: "qty", label: "Qty" },
      { key: "uom", label: "UOM" },
      { key: "rate", label: "Rate" },
      { key: "amount", label: "Amount" },
    ].forEach(({ key, label }) => {
      columns.push({
        key,
        label,
        kind: "compact",
        values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, key, index)),
      });
    });

    const canvas = typeof document === "undefined" ? null : document.createElement("canvas");
    const context = canvas?.getContext("2d") ?? null;
    const measureText = (text: string, fontSize: number, bold = false) => {
      if (!context) return text.length * fontSize * (bold ? 0.58 : 0.55);
      context.font = `${bold ? "700 " : ""}${fontSize}px ${itemTableMeasure.fontFamily}`;
      return context.measureText(text).width;
    };

    return computeItemTableColumns(columns, measureText, itemTableMeasure.width, {
      fontSize: 10,
      minFontSize: 10 * 7 / 7.5,
      padding: 4,
      minPadding: 1,
    });
  }, [items, itemTableMeasure, showActivityColumn, visibleCustomHeaders]);
  const itemTableWidthTotal = itemTableLayout.columns.reduce(
    (total, column) => total + column.width,
    0
  ) || 1;

  const docTypeLabel = useMemo(() => {
    const t = invoice.docType?.toUpperCase() || "";
    if (t.includes("CREDIT NOTE")) return { no: "Credit Note Number", header: "CREDIT NOTE" };
    if (t.includes("DEBIT NOTE")) return { no: "Debit Note Number", header: "DEBIT NOTE" };
    if (t.includes("DELIVERY CHALLAN")) return { no: "Delivery Challan Number", header: "DELIVERY CHALLAN" };
    return { no: "Invoice Number", header: isNonTax ? "NON-TAX INVOICE" : "TAX INVOICE" };
  }, [invoice.docType, isNonTax]);

  // Logic: Hide Ship To if identical to Bill To
  const isShipToApplicable = invoice.shipTo && invoice.shipTo !== invoice.billTo;

  return (
    <div className="bg-white p-10 font-sans text-[11px] text-black border-2 border-black max-w-[800px] mx-auto overflow-visible invoice-container relative min-h-[1100px] flex flex-col">
      {invoice.status === "Cancelled" && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none opacity-[0.1] z-0 select-none">
          <h1 className="text-[200px] font-black text-red-600 rotate-[-45deg] whitespace-nowrap uppercase tracking-tighter watermark-text">CANCEL</h1>
        </div>
      )}
      <div className="relative z-10 flex-1 flex flex-col">
        <div className="py-1.5 flex justify-between px-2 font-bold text-[16px] text-black mb-3">
          <span className="text-center flex-1 uppercase tracking-[0.2em]">
            <span className="border-b-2 border-black pb-1 inline-block">
              {docTypeLabel.header}
            </span>
          </span>
        </div>

        <div className="flex justify-between items-start mb-4">
          <InvoiceCompanyHeader
            firm={firm}
            fallbackAddress="PLOT NO. C-17, INDUSTRIAL AREA, SSGT ROAD, GHAZIABAD 201009"
          />
          <div className="text-right flex flex-col items-end">
            <h2 className="text-[10px] font-bold uppercase mb-2">{copyLabel}</h2>
            <h3 className="text-[10px] font-bold text-center uppercase mb-1 w-[140px]">e-Invoice</h3>
            <div className="w-[140px] h-[140px] bg-white border border-gray-300 ml-auto flex flex-col items-center justify-center text-center p-2 qr-container box-border overflow-hidden">
              {invoice.qrData ? (
                <img
                  src={invoice.qrData}
                  alt="e-Invoice QR Code"
                  className="qr-code-image w-full h-full object-contain aspect-square select-none"
                  style={{
                    imageRendering: "pixelated",
                    display: "block",
                    margin: "0 auto",
                    maxWidth: "100%",
                    maxHeight: "100%",
                  }}
                  loading="eager"
                  decoding="sync"
                />
              ) : (
                <span className="text-[8px] text-gray-400 text-center px-1 uppercase font-bold opacity-40">QR Code</span>
              )}
            </div>
          </div>
        </div>

        {!isNonTax && invoice.irnNumber && (
          <div className="border-y-2 border-black mb-3 p-2 space-y-1.5 bg-gray-50">
            <p className="break-all leading-tight text-left">
              <span className="text-[11px] text-gray-500 font-bold block">IRN: {invoice.irnNumber || "N/A"}</span>
            </p>
            <div className="grid grid-cols-2 gap-x-4 text-[11px]">
              <p className="text-left">
                <span className="text-[10px] text-gray-500 font-bold uppercase">Ack No:</span> <span className="font-mono font-bold ml-1">{invoice.ackNo || "N/A"}</span>
              </p>
              <p className="text-left"><span className="text-[10px] text-gray-500 font-bold uppercase">Ack Date:</span> <span className="font-bold ml-1">{invoice.ackDate || "N/A"}</span></p>
            </div>
          </div>
        )}

        <div className="mb-3 px-2">
          <div className="flex justify-between items-center mb-2">
            <div className="flex-1">
              <p className="text-[11px] font-black"><span className="text-[10px] text-gray-500 font-bold uppercase">{docTypeLabel.no}:</span> {invoice.invoiceNumber}</p>
            </div>
            <div className="flex-1 text-center">
              <p className="text-[11px] font-bold"><span className="text-[9px] text-gray-500 font-bold uppercase">Date:</span> {invoice.invoiceDate}</p>
            </div>
            <div className="flex-1 text-right">
              <p className="text-[11px] font-bold uppercase"><span className="text-[9px] text-gray-500 font-bold uppercase">Working Month:</span> {invoice.billMonth}</p>
            </div>
          </div>
          {!isNonTax && (
            <div className="grid grid-cols-2 gap-x-0 text-[10px] border-t border-gray-100 pt-2 mt-2">
              <p className="text-left"><span className="text-[8px] text-gray-500 font-bold uppercase">Plant:</span> <span className="font-mono font-bold ml-1">{invoice.plantId}</span></p>
              <p className="text-left"><span className="text-[8px] text-gray-500 font-bold uppercase">Charge Type:</span> <span className="font-bold ml-1 uppercase">{invoice.docCategory}</span></p>
            </div>
          )}
        </div>

        <div className={cn("grid gap-0 border-y-2 border-black mb-3", isShipToApplicable ? "grid-cols-2" : "grid-cols-1")}>
          <div className={cn("p-3 pb-6", isShipToApplicable && "border-r border-black")}>
            <h3 className="font-bold mb-2 text-[10px] uppercase underline">Bill to Party</h3>
            <p className="font-black text-[12px] mb-1">{billToCust?.name?.toUpperCase()}</p>
            <p className={cn("whitespace-pre-wrap", isShipToApplicable ? "max-w-[280px]" : "max-w-full")}>{billToCust?.address}</p>
            <p>State: {billToCust?.stateName?.toUpperCase() || "N/A"} (Code: {billToCust?.stateCode || ""})</p>
            <p className="font-bold mt-1 uppercase">GSTIN: {billToCust?.gstin} {billToCust?.pan && `| PAN: ${billToCust.pan}`}</p>
          </div>
          {isShipToApplicable && (
            <div className="p-3 pb-6 pl-4">
              <h3 className="font-bold mb-2 text-[10px] uppercase underline">SHIP TO</h3>
              <p className="font-black text-[12px] mb-1">{shipToCust?.name?.toUpperCase()}</p>
              <p className="max-w-[280px] whitespace-pre-wrap">{shipToCust?.address}</p>
              <p>State: {shipToCust?.stateName?.toUpperCase() || "N/A"} (Code: {shipToCust?.stateCode || ""})</p>
              <p className="font-bold mt-1 uppercase">GSTIN: {shipToCust?.gstin} {shipToCust?.pan && `| PAN: ${shipToCust.pan}`}</p>
            </div>
          )}
        </div>

        <div ref={itemTableMeasureRef} className="w-full min-w-0 overflow-x-auto">
        <table
          className="w-full table-fixed border-x border-black"
          style={{ fontSize: `${itemTableLayout.fontSize}px` }}
        >
          <colgroup>
            {itemTableLayout.columns.map((column) => (
              <col
                key={column.key}
                style={{ width: `${column.width / itemTableWidthTotal * 100}%` }}
              />
            ))}
          </colgroup>
          <thead style={{ display: "table-header-group" }}>
            <tr className="bg-white font-bold border-b-2 border-black">
              {itemTableLayout.columns.map((column, index) => (
                <th
                  key={column.key}
                  className={cn(
                    "py-2",
                    column.kind === "flexible" && itemTableLayout.wrapText
                      ? "[white-space:normal] [overflow-wrap:normal] [word-break:normal]"
                      : "whitespace-nowrap",
                    itemTableLayout.breakWords && column.kind === "flexible" && "[overflow-wrap:anywhere] [word-break:break-word]",
                    index < itemTableLayout.columns.length - 1 && "border-r border-black",
                    ["index", "hsn", "uom"].includes(column.key) && "text-center",
                    ["qty", "rate", "amount"].includes(column.key) && "text-right",
                    column.key === "description" || column.key === "activity" ? "text-left" : "",
                    column.kind === "flexible" && "break-words"
                  )}
                  style={{ paddingLeft: itemTableLayout.padding, paddingRight: itemTableLayout.padding }}
                >
                  {column.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {invoice.items?.map((item: any, idx: number) => (
              <tr
                key={idx}
                className="border-b border-gray-200 font-normal [&>td]:align-top [&>td]:py-2 [break-inside:avoid] [page-break-inside:avoid]"
                style={{ breakInside: "avoid", pageBreakInside: "avoid" }}
              >
                {itemTableLayout.columns.map((column, columnIndex) => {
                  const value = getInvoiceItemCellValue(item, column.key, idx);
                  return (
                    <td
                      key={column.key}
                      className={cn(
                        column.kind === "flexible" && itemTableLayout.wrapText
                          ? "[white-space:normal] [overflow-wrap:normal] [word-break:normal]"
                          : "whitespace-nowrap",
                        itemTableLayout.breakWords && column.kind === "flexible" && "[overflow-wrap:anywhere] [word-break:break-word]",
                        columnIndex < itemTableLayout.columns.length - 1 && "border-r border-black",
                        ["index", "hsn", "uom"].includes(column.key) && "text-center",
                        ["qty", "rate", "amount"].includes(column.key) && "text-right",
                        column.key === "description" || column.key === "activity" ? "text-left leading-tight" : "",
                        column.kind === "flexible" && "break-words"
                      )}
                      style={{ paddingLeft: itemTableLayout.padding, paddingRight: itemTableLayout.padding }}
                    >
                      {value}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        </div>

        <div className="flex border-x border-b border-black">
          <div className="flex-1 border-r border-black p-2"></div>
          <div className="w-[300px]">
            {!isNonTax ? (
              <>
                <div className="flex justify-between px-2 py-1.5 font-bold border-b border-gray-200 bg-gray-50/30">
                  <span>Taxable Amount</span>
                  <span>{taxable.toFixed(2)}</span>
                </div>
                {isInterstate ? (
                  <div className="flex justify-between px-2 py-1.5 border-b border-gray-200 italic text-gray-700">
                    <span>IGST @ {avgGst}%</span>
                    <span>{igst.toFixed(2)}</span>
                  </div>
                ) : (
                  <>
                    <div className="flex justify-between px-2 py-1.5 border-b border-gray-200">
                      <span className="font-medium">CGST @ {avgGst / 2}%</span>
                      <span>{cgst.toFixed(2)}</span>
                    </div>
                    <div className="flex justify-between px-2 py-1.5 border-b border-gray-200">
                      <span className="font-medium">SGST @ {avgGst / 2}%</span>
                      <span>{sgst.toFixed(2)}</span>
                    </div>
                  </>
                )}
                <div className="flex justify-between px-2 py-1.5 border-b border-gray-200 text-gray-500">
                  <span>Round Off</span>
                  <span>{roundOff}</span>
                </div>
              </>
            ) : (
              <div className="px-2 py-4 text-center border-b border-gray-200 text-gray-400 italic">
                No taxes applicable for Non-Tax Invoice
              </div>
            )}
            <div className="flex justify-between px-2 py-2.5 font-black text-[13px] bg-gray-100 border-t-2 border-black uppercase">
              <span>{isNonTax ? "Net Total Amount" : "Net Payable Amount"}</span>
              <span>₹ {roundedTotal.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>
            </div>
          </div>
        </div>

        <div className="border-x border-b-2 border-black p-3 bg-white font-bold italic">
          Amount in Words: {numberToWords(roundedTotal)}
        </div>

        {invoice.note && (
          <div className="border-x border-b-2 border-black p-3 bg-white font-bold italic">
            Note: <span className="font-normal not-italic uppercase">{invoice.note}</span>
          </div>
        )}

        <div
          className="invoice-footer mt-auto flex justify-between items-end pb-2 pt-6 [break-inside:avoid] [page-break-inside:avoid]"
          style={{ breakInside: "avoid", pageBreakInside: "avoid" }}
        >
          <div className="flex-1">
            {firm?.bankName && firm?.accountNumber && (
              <div className="border-2 border-black p-3 relative h-28 w-64">
                <h4 className="text-[10px] font-bold uppercase underline">Bank Details:</h4>
                <p className="mt-1 font-bold">Bank: <span className="font-normal uppercase">{firm.bankName}</span></p>
                <p className="font-bold">A/c No: <span className="font-normal uppercase">{firm.accountNumber}</span></p>
                <p className="font-bold">IFSC: <span className="font-normal uppercase">{firm.ifscCode}</span></p>
              </div>
            )}
          </div>
          <div className="text-right pr-4 flex flex-col items-end">
            <div className="w-72 max-w-full flex items-end justify-end mb-1.5">
              {invoice.isDscSigned && invoice.dscSignature && invoice.dscSignature.validationStatus === "Valid" && (
                <div className="relative flex w-full flex-col items-center justify-center gap-1 text-center select-none">
                  <div className="w-full min-w-0">
                    <p className="font-bold text-[10px] leading-tight text-emerald-700">Signature valid</p>
                    <p className="mt-1 max-w-full whitespace-normal break-words text-[9px] leading-tight text-gray-800">
                      Digitally signed by: {invoice.dscSignature.certificateHolder}
                    </p>
                    <p className="mt-1 whitespace-normal break-words text-[8px] leading-tight text-gray-700">
                      Date: {formatDscSignatureDate(invoice.dscSignature.signedAt, invoice.dscSignature.signedAtFormatted)}
                    </p>
                  </div>
                </div>
              )}
            </div>
            <p className="font-bold text-[10px] uppercase border-t border-black pt-1 inline-block min-w-[160px] text-center tracking-wider">Authorized Signature</p>
          </div>
        </div>
      </div>
    </div>
  );
};

/** Downloads only the stored, cryptographically signed invoice PDF. */
const downloadInvoice = (invoice: any) => {
  if (!(invoice.isDscSigned || invoice.dscStatus === "Signed") || !invoice.signedPdfData) {
    window.dispatchEvent(new CustomEvent('sap-status', {
      detail: { text: 'A signed invoice PDF is not available for download.', isError: true }
    }));
    return;
  }

  const link = document.createElement('a');
  link.href = invoice.signedPdfData;
  link.download = `${invoice.invoiceNumber}_signed.pdf`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.dispatchEvent(new CustomEvent('sap-status', {
    detail: { text: `Digitally Signed Invoice ${invoice.invoiceNumber} downloaded`, isError: false }
  }));
};

export default function VF03() {
  const db = useDatabase();
  const [search, setSearch] = useState("");
  const [sortConfig, setSortConfig] = useState<{ key: string; direction: 'asc' | 'desc' } | null>(null);
  const [authorizedPlantIds, setAuthorizedPlantIds] = useState<string[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [userCanSignDsc, setUserCanSignDsc] = useState(false);
  const [selectedInvoice, setSelectedInvoice] = useState<any>(null);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [filterPlants, setFilterPlants] = useState<string[]>([]);
  const [isDscDialogOpen, setIsDscDialogOpen] = useState(false);
  const [activeCert, setActiveCert] = useState<DscCertificate | null>(null);
  const [signingCapability, setSigningCapability] = useState<DscSigningCapability>({
    bridgeRunning: false,
    certificateBridgeRunning: false,
    windowsStore: null,
    message: "Signing bridge (port 17844) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.",
    certificateMessage: "Certificate bridge (port 17843) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.",
  });
  const [signingInvoiceId, setSigningInvoiceId] = useState<string | null>(null);
  const signingInvoiceIdRef = useRef<string | null>(null);
  const [signedOverrides, setSignedOverrides] = useState<Record<string, any>>({});
  const [auditInvoice, setAuditInvoice] = useState<any>(null);
  const [auditLogs, setAuditLogs] = useState<DscAuditLog[]>([]);
  const [isAuditLoading, setIsAuditLoading] = useState(false);
  const [auditLoadError, setAuditLoadError] = useState<string | null>(null);

  const refreshDscTokenState = useCallback(async () => {
    let capability: DscSigningCapability | null = null;
    try {
      capability = await detectLocalDscSigningCapability();
      setSigningCapability(capability);
      if (!capability.certificateBridgeRunning) {
        setActiveCert(null);
        return;
      }

      const detection = await detectLocalDscTokens();
      const certs = detection.certificates || [];
      const savedId = getSavedDscCertificateId();
      const normalizedSaved = savedId?.replace(/\s/g, "").toUpperCase();
      const chosen = normalizedSaved
        ? certs.find((cert) =>
          (cert.thumbprint || cert.id).replace(/\s/g, "").toUpperCase() === normalizedSaved
        ) || null
        : null;
      setActiveCert(chosen);
    } catch {
      setActiveCert(null);
      if (!capability) {
        setSigningCapability({
          bridgeRunning: false,
          certificateBridgeRunning: false,
          windowsStore: null,
          message: "Signing bridge (port 17844) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.",
          certificateMessage: "Certificate bridge (port 17843) is not running on this PC. Start Sikka DSC Bridge, keep the token plugged in, then click Check bridge.",
        });
      }
    }
  }, []);

  useEffect(() => {
    void refreshDscTokenState();
  }, [refreshDscTokenState]);

  const handleDscSuccess = (sig: DscSignatureMetadata, targetInv: any) => {
    const inv = targetInv;
    if (!inv) return;
    const invKey = inv.id || inv._id;
    if (invKey) {
      setSignedOverrides((prev) => ({
        ...prev,
        [invKey]: {
          isDscSigned: true,
          dscStatus: "Signed",
          dscLastError: null,
          dscSignature: sig,
          signedPdfData: sig.signedPdfData,
        },
      }));
    }
    if (selectedInvoice && (selectedInvoice.id === inv.id || selectedInvoice._id === inv._id)) {
      setSelectedInvoice((prev: any) => ({
        ...prev,
        isDscSigned: true,
        dscStatus: "Signed",
        dscSignature: sig,
        signedPdfData: sig.signedPdfData,
      }));
    }
  };

  const getRowDscState = useCallback(
    (inv: any): {
      status: DscRowStatus;
      eligible: boolean;
      irnComplete: boolean;
      reason: string;
    } => {
      if (inv.isDscSigned || inv.dscStatus === "Signed") {
        return {
          status: "Signed",
          eligible: false,
          irnComplete: true,
          reason: `Signed by ${inv.dscSignature?.certificateHolder || "Authorized Signatory"}`,
        };
      }

      const irnCheck = isInvoiceIrnComplete(inv);
      const certStatus = activeCert ? getCertDisplayStatus(activeCert) : null;
      const normalizedSavedCertId = getSavedDscCertificateId()?.replace(/\s/g, "").toUpperCase();
      const normalizedActiveCertId = activeCert
        ? (activeCert.thumbprint || activeCert.id).replace(/\s/g, "").toUpperCase()
        : "";

      if (!userCanSignDsc) {
        return {
          status: inv.dscStatus === "Failed" ? "Failed" : "Pending",
          eligible: false,
          irnComplete: irnCheck.complete,
          reason: "User does not have DSC invoice signing permission.",
        };
      }

      if (!irnCheck.complete) {
        return {
          status: inv.dscStatus === "Failed" ? "Failed" : "Pending",
          eligible: false,
          irnComplete: false,
          reason: irnCheck.reason || "IRN Status must be Complete.",
        };
      }

      const docValid = Boolean(
        inv.invoiceNumber &&
        inv.plantId &&
        Array.isArray(inv.items) &&
        inv.items.length > 0
      );
      if (!docValid) {
        return {
          status: "Pending",
          eligible: false,
          irnComplete: true,
          reason: "Invoice PDF data is incomplete or not ready for signing.",
        };
      }

      if (!signingCapability.certificateBridgeRunning) {
        return {
          status: "Pending",
          eligible: false,
          irnComplete: true,
          reason: signingCapability.certificateMessage,
        };
      }

      if (!signingCapability.bridgeRunning) {
        return {
          status: "Pending",
          eligible: false,
          irnComplete: true,
          reason: signingCapability.message,
        };
      }

      if (!activeCert) {
        return {
          status:
            inv.dscStatus === "Certificate Expired" ||
            inv.dscStatus === "Certificate Invalid" ||
            inv.dscStatus === "Failed"
              ? inv.dscStatus
              : "Pending",
          eligible: false,
          irnComplete: true,
          reason: "No usable saved Windows DSC certificate is selected. Open DSC Settings and save a certificate selection.",
        };
      }

      if (
        activeCert.certificateSource !== "windows_store" ||
        !isUsableWindowsStoreCertificate(activeCert) ||
        normalizedSavedCertId !== normalizedActiveCertId
      ) {
        return {
          status: certStatus === "Expired" ? "Certificate Expired" : "Certificate Invalid",
          eligible: false,
          irnComplete: true,
          reason: activeCert.statusMessage || "The selected Windows certificate is expired, unavailable, or not valid for signing.",
        };
      }

      if (certStatus === "Expired") {
        return {
          status: "Certificate Expired",
          eligible: false,
          irnComplete: true,
          reason: activeCert.statusMessage || "Selected DSC certificate has expired.",
        };
      }

      if (certStatus === "Invalid") {
        return {
          status: "Certificate Invalid",
          eligible: false,
          irnComplete: true,
          reason: activeCert.statusMessage || "Selected DSC certificate is invalid for signing.",
        };
      }

      if (signingCapability.windowsStore === false) {
        return {
          status: "Pending",
          eligible: false,
          irnComplete: true,
          reason: "The local bridge reports that Windows Certificate Store signing is unsupported.",
        };
      }
      if (signingCapability.windowsStore !== true) {
        return {
          status: "Pending",
          eligible: false,
          irnComplete: true,
          reason: "The signing bridge has not confirmed Windows Certificate Store support. Detect bridges again in DSC Settings.",
        };
      }

      if (inv.dscStatus === "Failed") {
        return {
          status: "Failed",
          eligible: true,
          irnComplete: true,
          reason: inv.dscLastError || "Previous DSC signing failed. Eligible to retry.",
        };
      }

      return {
        status: "Pending",
        eligible: true,
        irnComplete: true,
        reason: `Eligible for DSC signing (${activeCert.holderName})`,
      };
    },
    [activeCert, signingCapability, userCanSignDsc]
  );

  const handleDirectDscSign = async (inv: any) => {
    if (signingInvoiceIdRef.current) return;
    if (inv.isDscSigned) {
      window.dispatchEvent(new CustomEvent("sap-status", {
        detail: { text: "This invoice is already digitally signed.", isError: true },
      }));
      return;
    }

    const state = getRowDscState(inv);
    if (!state.eligible) {
      window.dispatchEvent(
        new CustomEvent("sap-status", {
          detail: { text: `DSC signing unavailable: ${state.reason}`, isError: true },
        })
      );
      return;
    }

    const rowId = String(inv._id || inv.id || inv.invoiceNumber);
    signingInvoiceIdRef.current = rowId;
    setSigningInvoiceId(rowId);
    try {
      if (!activeCert) throw new Error("Select and save a usable DSC certificate in DSC Settings.");
      const result = await signInvoiceWithHardwareDscToken({
        invoiceId: String(inv._id || inv.id),
        certificate: activeCert,
      });
      handleDscSuccess(result.dscSignature, inv);
      window.dispatchEvent(new CustomEvent("sap-status", {
        detail: {
          text: `Invoice ${inv.invoiceNumber} signed by ${result.dscSignature.certificateHolder}.`,
          isError: false,
        },
      }));
    } catch (error: unknown) {
      window.dispatchEvent(new CustomEvent("sap-status", {
        detail: {
          text: error instanceof Error ? error.message : "DSC signing failed.",
          isError: true,
        },
      }));
    } finally {
      signingInvoiceIdRef.current = null;
      setSigningInvoiceId(null);
    }
  };

  const handleOpenAuditHistory = async (inv: any) => {
    setAuditInvoice(inv);
    setIsAuditLoading(true);
    setAuditLoadError(null);
    try {
      const logs = await fetchDscAuditHistory(inv.invoiceNumber);
      setAuditLogs(logs);
    } catch (error: unknown) {
      setAuditLogs([]);
      setAuditLoadError(error instanceof Error ? error.message : "Could not load DSC audit history.");
    } finally {
      setIsAuditLoading(false);
    }
  };

  const closePreview = useCallback(() => {
    setIsPreviewOpen(false);
    setSelectedInvoice(null);
    if (typeof document !== "undefined") {
      document.body.style.pointerEvents = "";
    }
  }, []);

  // Ensure pointer-events is cleaned up whenever preview closes
  useEffect(() => {
    if (!isPreviewOpen && typeof document !== "undefined") {
      document.body.style.pointerEvents = "";
    }
  }, [isPreviewOpen]);

  // Handle Esc key directly to close preview and prevent page freeze
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isPreviewOpen) {
        e.preventDefault();
        e.stopPropagation();
        closePreview();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isPreviewOpen, closePreview]);

  // Handle SAP cancel events
  useEffect(() => {
    const handleCancel = () => {
      if (isPreviewOpen) {
        closePreview();
      }
    };
    window.addEventListener("sap-toolbar-cancel", handleCancel);
    window.addEventListener("sap-cancel", handleCancel);
    return () => {
      window.removeEventListener("sap-toolbar-cancel", handleCancel);
      window.removeEventListener("sap-cancel", handleCancel);
    };
  }, [isPreviewOpen, closePreview]);

  // Date range filters (Default 1 week)
  const initialDates = useMemo(() => getInitialDates(), []);
  const [fromDate, setFromDate] = useState(initialDates.from);
  const [toDate, setToDate] = useState(initialDates.to);

  const [currentPage, setCurrentPage] = useState(1);
  const [pageJumpInput, setPageJumpInput] = useState("");
  const PAGE_SIZE = 15;

  useEffect(() => {
    const stored = localStorage.getItem("sikka_user");
    if (stored) {
      const parsed = JSON.parse(stored);
      const adminFlag = parsed.username === "ajaysomra" || parsed.role === 'admin';
      const perms = Array.isArray(parsed.tcodePermissions) ? parsed.tcodePermissions : [];
      setIsAdmin(adminFlag);
      setAuthorizedPlantIds(parsed.assignedPlantIds || []);
      setUserCanSignDsc(adminFlag || (perms.includes("VF03") && parsed.dscSigningAllowed !== false));
    }
  }, []);

  const invoicesQuery = useMemoDatabase(() => query(collection(db, "sales_invoices"), orderBy("createdAt", "desc")), [db]);
  const { data: invoices, isLoading: isInvoicesLoading } = useCollection(invoicesQuery);
  const customersQuery = useMemoDatabase(() => collection(db, "customers"), [db]);
  const { data: customers } = useCollection(customersQuery);
  const firmsQuery = useMemoDatabase(() => collection(db, "firms"), [db]);
  const { data: firms } = useCollection(firmsQuery);
  const plantsQuery = useMemoDatabase(() => collection(db, "plants"), [db]);
  const { data: plants } = useCollection(plantsQuery);

  const customerMap = useMemo(() => {
    const map: Record<string, any> = {};
    customers?.forEach(c => { map[c.customerId] = c; });
    return map;
  }, [customers]);

  const handleSort = (key: string) => {
    let direction: 'asc' | 'desc' = 'asc';
    if (sortConfig && sortConfig.key === key && sortConfig.direction === 'asc') {
      direction = 'desc';
    }
    setSortConfig({ key, direction });
  };

  const sortedData = useMemo(() => {
    if (!invoices) return [];

    const mergedInvoices = invoices.map((inv) => {
      const ov = signedOverrides[inv.id] || (inv._id ? signedOverrides[inv._id] : null);
      return ov ? { ...inv, ...ov } : inv;
    });

    let baseData = isAdmin ? mergedInvoices : mergedInvoices.filter(i => authorizedPlantIds.includes(i.plantId));

    // Apply multi-plant filter
    if (filterPlants.length > 0) {
      baseData = baseData.filter(i => filterPlants.includes(i.plantId));
    }

    // Apply Date Range Filter (From Date - To Date)
    if (fromDate || toDate) {
      baseData = baseData.filter(i => {
        const invDate = i.invoiceDate || i.createdAt;
        return matchesDateRange(invDate, fromDate, toDate);
      });
    }

    const filtered = baseData.filter(i => {
      const consigneeName = i.snapshotBillTo?.name || customerMap[i.billTo]?.name || "";
      const searchLower = search.toLowerCase();
      return i.invoiceNumber?.toLowerCase().includes(searchLower) ||
        i.billTo?.toLowerCase().includes(searchLower) ||
        consigneeName.toLowerCase().includes(searchLower) ||
        i.plantId?.toLowerCase().includes(searchLower) ||
        i.inventoryType?.toLowerCase().includes(searchLower) ||
        i.status?.toLowerCase().includes(searchLower);
    });
    if (!sortConfig) return filtered;
    return [...filtered].sort((a, b) => {
      let aVal = a[sortConfig.key];
      let bVal = b[sortConfig.key];
      if (sortConfig.key.includes('.')) {
        const parts = sortConfig.key.split('.');
        aVal = a[parts[0]]?.[parts[1]];
        bVal = b[parts[0]]?.[parts[1]];
      }
      if (typeof aVal === 'number' && typeof bVal === 'number') return sortConfig.direction === 'asc' ? aVal - bVal : bVal - aVal;
      const aStr = String(aVal || "").toLowerCase();
      const bStr = String(bVal || "").toLowerCase();
      if (aStr < bStr) return sortConfig.direction === 'asc' ? -1 : 1;
      if (aStr > bStr) return sortConfig.direction === 'asc' ? 1 : -1;
      return 0;
    });
  }, [invoices, search, sortConfig, isAdmin, authorizedPlantIds, customerMap, filterPlants, fromDate, toDate, signedOverrides]);

  // Reset to first page whenever filters/search change
  useEffect(() => {
    setCurrentPage(1);
  }, [search, filterPlants, authorizedPlantIds, isAdmin, fromDate, toDate]);

  const totalPages = Math.max(1, Math.ceil(sortedData.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedData = sortedData.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  const goToPage = (page: number) => {
    setCurrentPage(Math.min(Math.max(1, page), totalPages));
  };

  const handlePageJump = () => {
    const p = parseInt(pageJumpInput, 10);
    if (!isNaN(p) && p >= 1) {
      goToPage(p);
    }
    setPageJumpInput("");
  };

  const handleCsvExport = () => {
    if (sortedData.length === 0) {
      window.dispatchEvent(new CustomEvent('sap-status', { detail: { text: "No records to export", isError: true } }));
      return;
    }
    const headers = ["#", "Output", "Plant", "Invoice Number", "Invoice Date", "Consignor Name", "Bill to Party Name", "Charge Type", "Taxable Amount", "CGST", "SGST", "IGST", "Gross Amount", "IRN Status", "DSC Sign"];
    const rows = sortedData.map((inv, i) => {
      const consigneeName = inv.snapshotBillTo?.name || (customerMap[inv.billTo] ? customerMap[inv.billTo].name : inv.billTo);
      const isNonTaxInv = inv.docType?.toUpperCase() === "NON-TAX INVOICE";
      const irnStatus = inv.status === "Cancelled" ? "Cancelled" : isNonTaxInv ? "Non-Tax" : (!inv.irnNumber ? "Pending IRN" : "Completed");
      const dscState = getRowDscState(inv);
      return [
        i + 1,
        "",
        inv.plantId,
        inv.invoiceNumber,
        inv.invoiceDate,
        inv.consignorName || customerMap[inv.billTo]?.name || "-",
        consigneeName,
        inv.docCategory || "-",
        inv.totals?.taxableAmount || 0,
        inv.totals?.cgst || 0,
        inv.totals?.sgst || 0,
        inv.totals?.igst || 0,
        inv.totals?.grossAmount || 0,
        irnStatus,
        dscState.status,
      ];
    });
    downloadCsv("VF03", headers, rows);
  };

  const SortIcon = ({ column }: { column: string }) => {
    if (sortConfig?.key !== column) return <ArrowUpDown className="h-3 w-3 ml-1 opacity-30" />;
    return sortConfig.direction === 'asc' ? <ChevronUp className="h-3 w-3 ml-1 text-blue-600" /> : <ChevronDown className="h-3 w-3 ml-1 text-blue-600" />;
  };

  const handlePrint = (invoiceNumber?: string) => {
    const invNo = invoiceNumber || selectedInvoice?.invoiceNumber || "Invoice";

    if (selectedInvoice?.isDscSigned || selectedInvoice?.dscStatus === "Signed") {
      if (!selectedInvoice.signedPdfData) {
        window.dispatchEvent(new CustomEvent('sap-status', {
          detail: { text: 'The signed PDF is not available to print.', isError: true }
        }));
        return;
      }

      const base64 = selectedInvoice.signedPdfData.replace(/^data:application\/pdf;base64,/i, '');
      if (base64 === selectedInvoice.signedPdfData) {
        window.dispatchEvent(new CustomEvent('sap-status', {
          detail: { text: 'The signed PDF has an unsupported format and cannot be printed.', isError: true }
        }));
        return;
      }

      const printWindow = window.open('', '_blank');
      if (!printWindow) {
        window.dispatchEvent(new CustomEvent('sap-status', {
          detail: { text: 'Allow pop-ups to print the signed PDF.', isError: true }
        }));
        return;
      }

      try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }

        const pdfUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        printWindow.document.title = invNo;
        printWindow.document.documentElement.style.height = '100%';
        printWindow.document.body.style.cssText = 'height:100%;margin:0';
        const frame = printWindow.document.createElement('iframe');
        frame.title = `Signed invoice ${invNo}`;
        frame.style.cssText = 'width:100%;height:100%;border:0';
        frame.onload = () => {
          frame.contentWindow?.focus();
          frame.contentWindow?.print();
          window.setTimeout(() => URL.revokeObjectURL(pdfUrl), 60000);
        };
        frame.onerror = () => {
          URL.revokeObjectURL(pdfUrl);
          printWindow.close();
          window.dispatchEvent(new CustomEvent('sap-status', {
            detail: { text: 'The signed PDF could not be opened for printing.', isError: true }
          }));
        };
        frame.src = pdfUrl;
        printWindow.document.body.appendChild(frame);
      } catch {
        printWindow.close();
        window.dispatchEvent(new CustomEvent('sap-status', {
          detail: { text: 'The signed PDF could not be opened for printing.', isError: true }
        }));
      }
      return;
    }

    const previewArea = document.getElementById('invoice-print-area');
    if (!previewArea) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: 'The invoice preview is unavailable for printing.', isError: true }
      }));
      return;
    }

    const printWindow = window.open('', '_blank');
    if (!printWindow) {
      window.dispatchEvent(new CustomEvent('sap-status', {
        detail: { text: 'Allow pop-ups to print the invoice preview.', isError: true }
      }));
      return;
    }

    const printDocument = printWindow.document;
    printDocument.open();
    printDocument.write('<!doctype html><html><head></head><body></body></html>');
    printDocument.close();
    printDocument.title = invNo;
    printDocument.body.className = document.body.className;
    printDocument.body.setAttribute('style', document.body.getAttribute('style') || '');
    printDocument.documentElement.className = document.documentElement.className;
    printDocument.documentElement.setAttribute('style', document.documentElement.getAttribute('style') || '');

    const base = printDocument.createElement('base');
    base.href = window.location.href;
    printDocument.head.appendChild(base);

    const stylesheetLoads: Promise<void>[] = [];
    document.head.querySelectorAll('link[rel="stylesheet"], style').forEach((styleNode) => {
      const clonedStyle = styleNode.cloneNode(true) as HTMLElement;
      if (clonedStyle.tagName === 'LINK') {
        const link = clonedStyle as HTMLLinkElement;
        link.href = new URL(link.getAttribute('href') || '', window.location.href).toString();
        stylesheetLoads.push(new Promise((resolve, reject) => {
          link.addEventListener('load', () => resolve(), { once: true });
          link.addEventListener('error', () => reject(new Error('Invoice print styles could not be loaded.')), { once: true });
        }));
      }
      printDocument.head.appendChild(clonedStyle);
    });

    printDocument.body.appendChild(previewArea.cloneNode(true));
    const imageLoads = Array.from(printDocument.images).map((image) => {
      if (image.complete) {
        return image.naturalWidth > 0
          ? Promise.resolve()
          : Promise.reject(new Error('An invoice image could not be loaded for printing.'));
      }
      return new Promise<void>((resolve, reject) => {
        image.addEventListener('load', () => resolve(), { once: true });
        image.addEventListener('error', () => reject(new Error('An invoice image could not be loaded for printing.')), { once: true });
      });
    });

    void Promise.all([...stylesheetLoads, ...imageLoads])
      .then(() => {
        printWindow.focus();
        printWindow.addEventListener('afterprint', () => printWindow.close(), { once: true });
        printWindow.print();
      })
      .catch((error: unknown) => {
        printWindow.close();
        window.dispatchEvent(new CustomEvent('sap-status', {
          detail: {
            text: error instanceof Error ? error.message : 'The invoice preview could not be prepared for printing.',
            isError: true,
          }
        }));
      });
  };

  return (
    <div className="w-full flex flex-col bg-white min-h-full">
      <div className="sap-header-title">Billing Documents List: ALV Grid</div>

      <div className="sap-selection-area">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            {/* Search */}
            <div className="relative flex items-center bg-white border border-gray-400 h-7 w-60 px-1 group focus-within:border-blue-500 shadow-inner">
              <Search className="h-3.5 w-3.5 text-gray-400 mr-1 shrink-0" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full h-full text-xs outline-none bg-transparent"
                placeholder="Search Invoice / Status..."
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

            {/* Plant MultiSelect */}
            <div className="w-52">
              <PlantMultiSelect
                plants={plants}
                selected={filterPlants}
                onChange={setFilterPlants}
                allowedPlantIds={isAdmin ? undefined : authorizedPlantIds}
                placeholder="Filter by Plant(s)"
              />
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

            {/* Quick Actions */}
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
                    setFilterPlants([]);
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

          {/* DSC Settings Icon, Records & CSV Download */}
          <div className="flex items-center gap-3">
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!userCanSignDsc}
                    onClick={() => {
                      setIsDscDialogOpen(true);
                    }}
                    className="h-7 text-[10px] font-bold uppercase rounded-none bg-white border-blue-400 text-blue-900 hover:bg-blue-50 px-2.5 flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-50"
                  >
                    <Settings className="h-3.5 w-3.5 text-blue-700" />
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-700" />
                    <span>DSC Settings</span>
                    {activeCert && getCertDisplayStatus(activeCert) === "Valid" && (
                      <span className="text-emerald-700 font-black">✓</span>
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>DSC Certificate Settings</TooltipContent>
              </Tooltip>
            </TooltipProvider>
            <div className="text-[11px] font-bold text-gray-700 uppercase tracking-tight bg-gray-100 border border-gray-300 px-2.5 py-1 rounded-sm shadow-sm whitespace-nowrap">
              Records: <span className="text-blue-900 font-extrabold">{sortedData.length}</span>
            </div>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button onClick={handleCsvExport} className="p-1 hover:bg-blue-100 rounded text-blue-700 transition-colors" title="Download CSV">
                    <FileDown className="h-5 w-5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>Download CSV</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-auto no-scrollbar">
        <Table className="min-w-[1900px] sap-alv-grid">
          <TableHeader className="sap-alv-header">
            <TableRow className="h-8">
              <TableHead className="w-10 text-center text-[10px] font-bold border-r w-12 text-center">#</TableHead>
              <TableHead className="text-[11px] font-bold border-r w-16 text-center">Output</TableHead>
              <TableHead onClick={() => handleSort('plantId')} className="text-[11px] font-bold border-r w-24 text-center cursor-pointer hover:bg-gray-200">
                <div className="flex items-center justify-center">Plant <SortIcon column="plantId" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('invoiceNumber')} className="text-[11px] font-bold border-r w-32 cursor-pointer hover:bg-gray-200">
                <div className="flex items-center">Invoice Number <SortIcon column="invoiceNumber" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('invoiceDate')} className="text-[11px] font-bold border-r w-32 cursor-pointer hover:bg-gray-200">
                <div className="flex items-center">Invoice Date <SortIcon column="invoiceDate" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('consignorName')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">
                <div className="flex items-center">Consignor Name <SortIcon column="consignorName" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('billTo')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">
                <div className="flex items-center">Bill to Party Name <SortIcon column="billTo" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('docCategory')} className="text-[11px] font-bold border-r cursor-pointer hover:bg-gray-200">
                <div className="flex items-center">Charge Type <SortIcon column="docCategory" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('totals.taxableAmount')} className="text-[11px] font-bold border-r w-32 text-right cursor-pointer hover:bg-gray-200">
                <div className="flex items-center justify-end">Taxable Amount <SortIcon column="totals.taxableAmount" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('totals.cgst')} className="text-[11px] font-bold border-r w-32 text-right cursor-pointer hover:bg-gray-200">
                <div className="flex items-center justify-end">CGST <SortIcon column="totals.cgst" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('totals.sgst')} className="text-[11px] font-bold border-r w-32 text-right cursor-pointer hover:bg-gray-200">
                <div className="flex items-center justify-end">SGST <SortIcon column="totals.sgst" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('totals.igst')} className="text-[11px] font-bold border-r w-32 text-right cursor-pointer hover:bg-gray-200">
                <div className="flex items-center justify-end">IGST <SortIcon column="totals.igst" /></div>
              </TableHead>
              <TableHead onClick={() => handleSort('totals.grossAmount')} className="text-[11px] font-bold border-r text-right w-40 cursor-pointer hover:bg-gray-200">
                <div className="flex items-center justify-end">Gross Amount <SortIcon column="totals.grossAmount" /></div>
              </TableHead>
              <TableHead className="text-[11px] font-bold border-r w-32 text-center">IRN Status</TableHead>
              <TableHead className="w-44 text-center text-[11px] font-bold border-r">DSC Sign</TableHead>
              <TableHead className="w-20 text-center text-[11px] font-bold">Download</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isInvoicesLoading ? (
              <TableRow><TableCell colSpan={16} className="text-center py-10 text-xs">LOADING...</TableCell></TableRow>
            ) : sortedData.length === 0 ? (
              <TableRow><TableCell colSpan={16} className="text-center py-10 text-xs text-red-500 font-bold uppercase">Please select at least one Plant.</TableCell></TableRow>
            ) : paginatedData.map((inv, i) => {
              const consigneeName = inv.snapshotBillTo?.name || (customerMap[inv.billTo] ? customerMap[inv.billTo].name : inv.billTo);
              const rowNumber = (safePage - 1) * PAGE_SIZE + i + 1;

              const isNonTax = inv.docType?.toUpperCase() === "NON-TAX INVOICE";
              const isPending = !inv.irnNumber && !isNonTax;
              const isCancelled = inv.status === "Cancelled";
              const irnStatus = isCancelled ? (
                <span className="bg-gray-100 text-red-600 px-2 py-0.5 rounded-full font-black border border-red-200 inline-flex items-center gap-1 uppercase tracking-tighter">Cancelled</span>
              ) : isNonTax ? (
                <span className="bg-blue-50 text-blue-700 px-2 py-0.5 rounded-full font-bold border border-blue-200 inline-flex items-center gap-1 uppercase tracking-tighter">Non-Tax</span>
              ) : isPending ? (
                <span className="bg-red-50 text-red-700 px-2 py-0.5 rounded-full font-bold border border-red-200 inline-flex items-center gap-1 uppercase tracking-tighter"><Clock className="h-2.5 w-2.5" /> Pending IRN</span>
              ) : (
                <span className="bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full font-bold border border-emerald-200 inline-flex items-center gap-1 uppercase tracking-tighter"><CheckCircle2 className="h-2.5 w-2.5" /> Completed</span>
              );
              return (
                <TableRow key={inv.id} className="h-8 hover:bg-blue-50/20 transition-colors border-b border-gray-100 group">
                  <TableCell className="p-0 text-center text-[10px] border-r text-gray-400 group-hover:text-blue-600">{rowNumber}</TableCell>
                  <TableCell className="p-0 border-r text-center">
                    <button
                      onClick={() => {
                        setSelectedInvoice(inv);
                        setIsPreviewOpen(true);
                      }}
                      className="p-1 hover:text-blue-600 transition-colors cursor-pointer"
                      title="Preview & Print Invoice"
                    >
                      <PrinterIcon className="h-3.5 w-3.5" />
                    </button>
                  </TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-center font-bold text-gray-600">{inv.plantId}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r font-bold text-blue-700 font-mono">{inv.invoiceNumber}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r font-mono">{inv.invoiceDate}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-gray-600 truncate max-w-[150px]">{inv.consignorName || customerMap[inv.billTo]?.name || "-"}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-gray-700 truncate max-w-[180px]">{consigneeName}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-center uppercase">{inv.docCategory || "-"}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-right pr-2 text-gray-600">₹ {(inv.totals?.taxableAmount || 0).toLocaleString()}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-right pr-2 text-gray-600">₹ {(inv.totals?.cgst || 0).toLocaleString()}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-right pr-2 text-gray-600">₹ {(inv.totals?.sgst || 0).toLocaleString()}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-right pr-2 text-gray-600">₹ {(inv.totals?.igst || 0).toLocaleString()}</TableCell>
                  <TableCell className="p-0 px-2 text-[11px] border-r text-right font-black text-emerald-800 pr-2">₹ {(inv.totals?.grossAmount || 0).toLocaleString()}</TableCell>
                  <TableCell className="p-0 px-2 text-[10px] border-r text-center">{irnStatus}</TableCell>
                  <TableCell className="p-0 px-1.5 border-r text-center">
                    {(() => {
                      const dscState = getRowDscState(inv);
                      const statusColor =
                        dscState.status === "Signed"
                          ? "bg-emerald-50 text-emerald-700 border-emerald-300"
                          : dscState.status === "Failed"
                            ? "bg-amber-50 text-amber-800 border-amber-300"
                            : dscState.status === "Certificate Expired" || dscState.status === "Certificate Invalid"
                              ? "bg-red-50 text-red-700 border-red-300"
                              : "bg-slate-50 text-slate-600 border-slate-300";

                      return (
                        <div className="flex items-center justify-between gap-1">
                          <span
                            title={dscState.reason}
                            className={`px-1.5 py-0.5 text-[9.5px] font-bold border inline-flex items-center gap-1 whitespace-nowrap ${statusColor}`}
                          >
                            {dscState.status}
                            {(dscState.status === "Signed" || (dscState.irnComplete && dscState.eligible)) && (
                              <span className="text-emerald-600 font-black" title="IRN Complete & DSC Eligibility Passed">✓</span>
                            )}
                          </span>

                          <div className="flex items-center gap-1 shrink-0">
                            {!inv.isDscSigned && inv.dscStatus !== "Signed" && (
                              <Button
                                size="sm"
                                disabled={signingInvoiceId !== null || !dscState.eligible}
                                onClick={() => void handleDirectDscSign(inv)}
                                className="h-5 px-1.5 text-[9px] font-bold bg-blue-700 hover:bg-blue-800 text-white rounded-none uppercase cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                                title={dscState.reason}
                              >
                                {signingInvoiceId === String(inv._id || inv.id || inv.invoiceNumber) ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : "Sign"}
                              </Button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleOpenAuditHistory(inv)}
                              className="p-0.5 text-gray-500 hover:text-blue-700 cursor-pointer"
                              title="View DSC Audit History"
                            >
                              <History className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })()}
                  </TableCell>
                  <TableCell className="p-0 text-center">
                    {(() => {
                      const signed = inv.isDscSigned || inv.dscStatus === "Signed";
                      const canDownload = signed && Boolean(inv.signedPdfData);
                      const downloadTitle = canDownload
                        ? "Download signed PDF invoice"
                        : signed
                          ? "Signed PDF is unavailable"
                          : inv.dscStatus === "Failed"
                            ? "DSC signature failed — retry signing before download"
                            : "DSC signature pending — sign first to download";

                      return (
                        <span className="inline-flex" title={downloadTitle}>
                          <button
                            type="button"
                            onClick={() => downloadInvoice(inv)}
                            disabled={!canDownload}
                            aria-label={downloadTitle}
                            className={`p-1 ${canDownload ? "text-blue-500 hover:text-blue-600" : "cursor-not-allowed text-gray-400 opacity-50"}`}
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>
                        </span>
                      );
                    })()}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      {sortedData.length > 0 && (
        <div className="bg-[#333e4f] border-t border-black/30 px-4 py-2 flex items-center justify-between gap-4">
          <div className="text-[10px] font-bold text-white/80 uppercase tracking-widest">
            Page {safePage} of {totalPages} • {sortedData.length} Records
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-6 rounded-none text-[10px] font-bold border-white/30 bg-white/10 text-white hover:bg-white/20 gap-1"
              onClick={() => goToPage(safePage - 1)}
              disabled={safePage <= 1}
            >
              <ChevronUp className="h-3 w-3 rotate-180" /> Previous Page
            </Button>
            <div className="flex items-center gap-1 bg-white/10 border border-white/30 px-2 h-6">
              <span className="text-[9px] font-bold text-white/70 uppercase">Jump to</span>
              <input
                type="number"
                min={1}
                max={totalPages}
                value={pageJumpInput}
                onChange={e => setPageJumpInput(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handlePageJump()}
                className="w-12 h-4 text-center text-[10px] bg-white text-gray-800 outline-none rounded-sm"
                placeholder={String(safePage)}
              />
              <button
                onClick={handlePageJump}
                className="text-white/80 hover:text-white text-[10px] font-bold uppercase"
              >
                Go
              </button>
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-6 rounded-none text-[10px] font-bold border-white/30 bg-white/10 text-white hover:bg-white/20 gap-1"
              onClick={() => goToPage(safePage + 1)}
              disabled={safePage >= totalPages}
            >
              Next Page <ChevronDown className="h-3 w-3" />
            </Button>
          </div>
        </div>
      )}

      {/* Invoice Output & Print Preview Dialog */}
      <Dialog
        open={isPreviewOpen}
        onOpenChange={(open) => {
          if (!open) {
            closePreview();
          } else {
            setIsPreviewOpen(true);
          }
        }}
      >
        <DialogContent
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            closePreview();
          }}
          onPointerDownOutside={() => closePreview()}
          className="flex h-[95vh] max-h-[95vh] min-h-0 max-w-[850px] flex-col gap-0 overflow-hidden rounded-none border-none p-0 shadow-2xl"
        >
          {selectedInvoice && (
            <>
              <div className="sticky top-0 z-50 flex shrink-0 flex-wrap items-center justify-between gap-2 bg-[#333e4f] p-2 text-white">
                <DialogTitle className="min-w-0 flex-1 text-[11px] font-bold uppercase tracking-widest pl-2">
                  Document Output: {selectedInvoice.invoiceNumber}
                </DialogTitle>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  {selectedInvoice.isDscSigned || selectedInvoice.dscStatus === "Signed" ? (
                    <Button
                      size="sm"
                      disabled
                      className="h-7 rounded-none bg-emerald-700 text-white gap-1.5 text-[10px] font-bold px-3 cursor-not-allowed opacity-90"
                      title={`Digitally signed by ${selectedInvoice.dscSignature?.certificateHolder} on ${selectedInvoice.dscSignature?.signedAtFormatted}`}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" /> DSC SIGNED ✓
                    </Button>
                  ) : (
                    (() => {
                      const previewDsc = getRowDscState(selectedInvoice);
                      return (
                        <Button
                          size="sm"
                          disabled={signingInvoiceId !== null || !previewDsc.eligible}
                          onClick={() => void handleDirectDscSign(selectedInvoice)}
                          className="h-7 rounded-none bg-amber-600 hover:bg-amber-700 text-white gap-1.5 text-[10px] font-bold px-3 shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                          title={previewDsc.reason}
                        >
                          {signingInvoiceId === String(selectedInvoice._id || selectedInvoice.id || selectedInvoice.invoiceNumber)
                            ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            : <ShieldCheck className="h-3.5 w-3.5" />}
                          SIGN INVOICE
                        </Button>
                      );
                    })()
                  )}
                  <Button
                    size="sm"
                    onClick={() => handlePrint(selectedInvoice.invoiceNumber)}
                    className="h-7 rounded-none bg-emerald-600 hover:bg-emerald-700 gap-2 text-[10px] font-bold px-4"
                  >
                    <Printer className="h-3.5 w-3.5" /> PRINT COPIES
                  </Button>
                  <Button
                    size="sm"
                    disabled={!(selectedInvoice.isDscSigned || selectedInvoice.dscStatus === "Signed") || !selectedInvoice.signedPdfData}
                    onClick={() => downloadInvoice(selectedInvoice)}
                    className="h-7 rounded-none bg-sky-700 hover:bg-sky-800 gap-2 text-[10px] font-bold px-4 disabled:cursor-not-allowed disabled:opacity-50"
                    title={
                      (selectedInvoice.isDscSigned || selectedInvoice.dscStatus === "Signed") && selectedInvoice.signedPdfData
                        ? "Download the cryptographically signed PDF"
                        : "Sign the invoice before saving a signed PDF"
                    }
                  >
                    <FileDown className="h-3.5 w-3.5" /> SAVE AS PDF
                  </Button>
                  <DialogClose asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={closePreview}
                      className="h-7 w-7 text-white hover:bg-white/10 rounded-none cursor-pointer"
                      title="Close (Esc)"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </DialogClose>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-auto bg-white" id="invoice-print-area">
                {selectedInvoice.isDscSigned || selectedInvoice.dscStatus === "Signed" ? (
                  selectedInvoice.signedPdfData ? (
                    <SignedInvoicePreviewPanel
                      pdfData={selectedInvoice.signedPdfData}
                      invoiceNumber={selectedInvoice.invoiceNumber}
                    />
                  ) : (
                    <div role="alert" className="p-6 text-sm text-red-700">
                      The signed PDF is unavailable, so the verified invoice cannot be previewed.
                    </div>
                  )
                ) : (
                  <>
                    <InvoicePreview invoice={selectedInvoice} copyLabel="ORIGINAL: FOR RECIPIENT" firms={firms} customerMap={customerMap} />
                    <div className="page-break"></div>
                    <InvoicePreview invoice={selectedInvoice} copyLabel="DUPLICATE: FOR CONSIGNEE" firms={firms} customerMap={customerMap} />
                  </>
                )}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* DSC Certificate Settings */}
      <DscSigningDialog
        isOpen={isDscDialogOpen}
        onClose={() => {
          setIsDscDialogOpen(false);
          void refreshDscTokenState();
        }}
        onCertificateUpdated={(_, chosen) => setActiveCert(chosen)}
      />

      {/* Invoice-wise DSC Audit History Dialog */}
      <Dialog open={!!auditInvoice} onOpenChange={(open) => { if (!open) setAuditInvoice(null); }}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto p-0 rounded-none border border-gray-400 shadow-2xl">
          <div className="bg-[#1e293b] text-white p-3 flex justify-between items-center sticky top-0 z-10">
            <DialogTitle className="text-xs font-bold uppercase tracking-wider flex items-center gap-2">
              <History className="h-4 w-4 text-sky-400" />
              DSC Audit History • Invoice {auditInvoice?.invoiceNumber}
            </DialogTitle>
            <button
              type="button"
              onClick={() => setAuditInvoice(null)}
              className="text-white hover:bg-white/10 p-1 rounded-sm cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="p-4 bg-white">
            {isAuditLoading ? (
              <div className="py-10 text-center text-xs text-gray-500 flex items-center justify-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" /> Loading DSC Audit History...
              </div>
            ) : auditLoadError ? (
              <div role="alert" className="py-10 text-center text-xs text-red-700">
                {auditLoadError}
              </div>
            ) : auditLogs.length === 0 ? (
              <div className="py-10 text-center text-xs text-gray-500">
                {auditInvoice?.isDscSigned || auditInvoice?.dscStatus === "Signed"
                  ? "Signed (audit record not available)"
                  : "No DSC signing attempts recorded for this invoice yet."}
              </div>
            ) : (
              <Table>
                <TableHeader className="bg-[#e7ebf1]">
                  <TableRow className="h-8">
                    <TableHead className="text-[10px] font-bold border-r">Date &amp; Time (IST)</TableHead>
                    <TableHead className="text-[10px] font-bold border-r">Customer</TableHead>
                    <TableHead className="text-[10px] font-bold border-r">DSC Certificate Holder</TableHead>
                    <TableHead className="text-[10px] font-bold border-r">Serial Number</TableHead>
                    <TableHead className="text-[10px] font-bold border-r">Signed By</TableHead>
                    <TableHead className="text-[10px] font-bold border-r">Verification</TableHead>
                    <TableHead className="text-[10px] font-bold border-r">Result</TableHead>
                    <TableHead className="text-[10px] font-bold">Error Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {auditLogs.map((log, idx) => (
                    <TableRow key={idx} className="text-[10.5px] border-b">
                      <TableCell className="font-mono whitespace-nowrap border-r">{log.signingDateFormatted || log.createdAt}</TableCell>
                      <TableCell className="font-mono border-r">{log.customerCode || auditInvoice?.billTo || "-"}</TableCell>
                      <TableCell className="font-semibold border-r">{log.certificateHolder || "-"}</TableCell>
                      <TableCell className="font-mono border-r">{log.certificateSerialNumber || "-"}</TableCell>
                      <TableCell className="border-r">{log.signedBy || log.userName || log.userId}</TableCell>
                      <TableCell className="border-r">{log.signatureVerificationStatus || log.validationStatus}</TableCell>
                      <TableCell className="border-r">
                        <span
                          className={`px-1.5 py-0.5 text-[9.5px] font-bold border ${
                            log.signingResult === "Success" || log.status === "Success"
                              ? "bg-emerald-50 text-emerald-700 border-emerald-300"
                              : "bg-red-50 text-red-700 border-red-300"
                          }`}
                        >
                          {log.signingResult || log.status}
                        </span>
                      </TableCell>
                      <TableCell className="text-red-700">{log.errorDetails || log.failureReason || "-"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

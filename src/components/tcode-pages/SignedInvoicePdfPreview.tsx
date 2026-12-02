"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

if (typeof window !== "undefined") {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url,
  ).toString();
}

interface SignedInvoicePdfPreviewProps {
  pdfData: string;
  invoiceNumber: string;
  onPreviewSettled?: () => void;
}

export default function SignedInvoicePdfPreview({
  pdfData,
  invoiceNumber,
  onPreviewSettled,
}: SignedInvoicePdfPreviewProps) {
  const viewerRef = useRef<HTMLDivElement>(null);
  const loadTimeoutRef = useRef<number | null>(null);
  const [pageWidth, setPageWidth] = useState(720);
  const [numPages, setNumPages] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [pdfObjectUrl, setPdfObjectUrl] = useState<string | null>(null);
  const pdfBytes = useMemo(() => {
    const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i.exec(pdfData);
    if (!match) return null;
    try {
      const binary = atob(match[1].replace(/\s/g, ""));
      return Uint8Array.from(binary, (character) => character.charCodeAt(0));
    } catch {
      return null;
    }
  }, [pdfData]);

  useEffect(() => {
    if (!pdfBytes) {
      setPdfObjectUrl(null);
      return;
    }
    const blob = new Blob([Uint8Array.from(pdfBytes).buffer], { type: "application/pdf" });
    const objectUrl = URL.createObjectURL(blob);
    setPdfObjectUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [pdfBytes]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;

    const updatePageWidth = () => {
      setPageWidth(Math.max(280, Math.floor(viewer.clientWidth - 32)));
    };

    const observer = new ResizeObserver(updatePageWidth);
    observer.observe(viewer);
    updatePageWidth();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setNumPages(0);
    setLoadError(pdfBytes ? null : "The signed PDF data is invalid or could not be decoded.");
    if (!pdfBytes) {
      onPreviewSettled?.();
      return;
    }
    loadTimeoutRef.current = window.setTimeout(() => {
      loadTimeoutRef.current = null;
      setLoadError("The signed PDF preview timed out after 15 seconds. Check the PDF data and retry.");
      onPreviewSettled?.();
    }, 15000);
    return () => {
      if (loadTimeoutRef.current !== null) {
        window.clearTimeout(loadTimeoutRef.current);
        loadTimeoutRef.current = null;
      }
    };
  }, [pdfBytes, retryCount, onPreviewSettled]);

  if (!pdfBytes || loadError) {
    return (
      <div role="alert" className="flex flex-col items-center gap-3 p-6 text-sm text-red-700">
        <p>{loadError || "The signed PDF preview data is invalid for invoice " + invoiceNumber + "."}</p>
        <div className="flex items-center gap-4">
          <button
            type="button"
            className="rounded border border-red-300 px-3 py-1 font-semibold hover:bg-red-50"
            onClick={() => {
              setLoadError(null);
              setRetryCount((count) => count + 1);
            }}
          >
            Retry
          </button>
          {pdfObjectUrl && (
            <a
              href={pdfObjectUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold underline"
            >
              Open signed PDF in new tab
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      ref={viewerRef}
      className="h-full min-h-0 w-full overflow-auto bg-gray-200 p-4"
      aria-label={`Signed PDF preview for invoice ${invoiceNumber}`}
    >
      <Document
        key={`${invoiceNumber}-${retryCount}`}
        file={{ data: pdfBytes }}
        onLoadSuccess={({ numPages: pageCount }) => {
          if (loadTimeoutRef.current !== null) {
            window.clearTimeout(loadTimeoutRef.current);
            loadTimeoutRef.current = null;
          }
          setNumPages(pageCount);
          setLoadError(null);
          onPreviewSettled?.();
        }}
        onLoadError={(error) => {
          if (loadTimeoutRef.current !== null) {
            window.clearTimeout(loadTimeoutRef.current);
            loadTimeoutRef.current = null;
          }
          setNumPages(0);
          setLoadError(`Signed PDF preview failed: ${error.message || String(error)}`);
          onPreviewSettled?.();
        }}
        loading={
          <div className="py-8 text-center text-sm text-gray-700">
            Loading signed PDF preview…
          </div>
        }
        error={
          <div role="alert" className="py-8 text-center text-sm text-red-700">
            The signed PDF could not be loaded for invoice {invoiceNumber}.
          </div>
        }
      >
        {Array.from({ length: numPages }, (_, index) => (
          <Page
            key={`signed-invoice-${invoiceNumber}-${index + 1}`}
            pageNumber={index + 1}
            width={pageWidth}
            renderAnnotationLayer={false}
            renderTextLayer={false}
            className="mx-auto mb-4 shadow-md"
          />
        ))}
      </Document>
    </div>
  );
}

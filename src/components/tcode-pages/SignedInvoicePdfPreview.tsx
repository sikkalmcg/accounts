"use client";

import { useEffect, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

if (typeof window !== "undefined") {
  pdfjs.GlobalWorkerOptions.workerSrc = "/api/pdfjs-worker";
}

interface SignedInvoicePdfPreviewProps {
  pdfData: string;
  invoiceNumber: string;
}

export default function SignedInvoicePdfPreview({
  pdfData,
  invoiceNumber,
}: SignedInvoicePdfPreviewProps) {
  const viewerRef = useRef<HTMLDivElement>(null);
  const [pageWidth, setPageWidth] = useState(720);
  const [numPages, setNumPages] = useState(0);
  const [loadError, setLoadError] = useState(false);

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
    setLoadError(false);
  }, [pdfData]);

  if (!/^data:application\/pdf;base64,[A-Za-z0-9+/=\s]+$/.test(pdfData)) {
    return (
      <div role="alert" className="p-6 text-sm text-red-700">
        The signed PDF preview data is invalid for invoice {invoiceNumber}.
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
        file={pdfData}
        onLoadSuccess={({ numPages: pageCount }) => {
          setNumPages(pageCount);
          setLoadError(false);
        }}
        onLoadError={() => {
          setNumPages(0);
          setLoadError(true);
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
        {loadError ? null : Array.from({ length: numPages }, (_, index) => (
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

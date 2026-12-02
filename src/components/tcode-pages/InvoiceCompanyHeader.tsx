"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import {
  fitInvoiceLogo,
  INVOICE_LOGO_MAX_HEIGHT,
  INVOICE_LOGO_SLOT_WIDTH,
  INVOICE_LOGO_TEXT_GAP,
} from "@/lib/invoice-header-layout";

type InvoiceCompanyHeaderProps = {
  firm: any;
  fallbackAddress: string;
  includeContact?: boolean;
};

export default function InvoiceCompanyHeader({
  firm,
  fallbackAddress,
  includeContact = true,
}: InvoiceCompanyHeaderProps) {
  const companyBlockRef = useRef<HTMLDivElement>(null);
  const [companyBlockHeight, setCompanyBlockHeight] = useState(56);
  const [logoNaturalSize, setLogoNaturalSize] = useState({ width: 56, height: 56 });
  const logoDimensions = fitInvoiceLogo(
    logoNaturalSize.width,
    logoNaturalSize.height,
    companyBlockHeight
  );

  useEffect(() => {
    const companyBlock = companyBlockRef.current;
    if (!companyBlock) return;

    const updateHeight = () => {
      const height = companyBlock.getBoundingClientRect().height;
      if (height > 0) setCompanyBlockHeight((current) => Math.abs(current - height) < 1 ? current : height);
    };

    const observer = new ResizeObserver(updateHeight);
    observer.observe(companyBlock);
    updateHeight();
    return () => observer.disconnect();
  }, []);

  return (
    <div className="flex min-w-0 flex-1 items-start" style={{ gap: INVOICE_LOGO_TEXT_GAP }}>
      {firm?.logoData ? (
        <div
          className="relative flex-none overflow-hidden border border-gray-200"
          style={{ width: INVOICE_LOGO_SLOT_WIDTH, height: logoDimensions.height }}
        >
          <Image
            src={firm.logoData}
            alt="Logo"
            fill
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              setLogoNaturalSize({ width: naturalWidth, height: naturalHeight });
            }}
            style={{ objectFit: "contain", objectPosition: "right top" }}
          />
        </div>
      ) : (
        <div
          className="flex flex-none items-center justify-center bg-gray-100 font-bold text-gray-400"
          style={{ width: INVOICE_LOGO_SLOT_WIDTH, height: Math.min(INVOICE_LOGO_MAX_HEIGHT, companyBlockHeight) }}
        >
          LOGO
        </div>
      )}
      <div ref={companyBlockRef} className="min-w-0 flex-1 leading-tight">
        <h1 className="mb-1 text-sm font-black uppercase">{firm?.name || "SIKKA INDUSTRIES AND LOGISTICS"}</h1>
        <p className="max-w-xs">{firm?.address || fallbackAddress}</p>
        <p className="mt-1 font-bold">
          GSTIN: {firm?.gstin || "09AYQPS6936B1ZV"} | PAN: {firm?.pan || "AYQPS6936B"}
        </p>
        <p>State: {firm?.state?.toUpperCase() || "UTTAR PRADESH"} (Code: {firm?.stateCode || "09"})</p>
        {includeContact && (
          <p>Contact: {firm?.mobile || "9911008000"} | Email: {firm?.email || "sil@sikkaenterprises.com"}</p>
        )}
      </div>
    </div>
  );
}

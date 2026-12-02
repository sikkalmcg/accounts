export const INVOICE_LOGO_SLOT_WIDTH = 80;
export const INVOICE_LOGO_MAX_HEIGHT = 64;
export const INVOICE_LOGO_TEXT_GAP = 9;

export type InvoiceLogoDimensions = {
  width: number;
  height: number;
};

export function fitInvoiceLogo(
  naturalWidth: number,
  naturalHeight: number,
  companyBlockHeight: number
): InvoiceLogoDimensions {
  const maxHeight = Math.min(INVOICE_LOGO_MAX_HEIGHT, Math.max(0, companyBlockHeight));
  if (naturalWidth <= 0 || naturalHeight <= 0 || maxHeight <= 0) {
    return { width: 0, height: 0 };
  }

  const scale = Math.min(
    INVOICE_LOGO_SLOT_WIDTH / naturalWidth,
    maxHeight / naturalHeight
  );
  return {
    width: naturalWidth * scale,
    height: naturalHeight * scale,
  };
}

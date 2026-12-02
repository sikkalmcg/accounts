import forge from 'node-forge';
import crypto from 'crypto';
import * as asn1js from 'asn1js';
import * as pkijs from 'pkijs';
import { PDFDocument, PDFName, PDFHexString, PDFString, PDFNumber, StandardFonts, rgb, type PDFPage } from 'pdf-lib';
import { DscSignatureMetadata, formatDscSignatureDate } from './dsc-types';
import { computeItemTableColumns, getInvoiceItemCellValue, type ItemTableColumnInput } from './invoice-items-table';
import { fitInvoiceLogo, INVOICE_LOGO_SLOT_WIDTH, INVOICE_LOGO_TEXT_GAP } from './invoice-header-layout';

pkijs.setEngine('SikkaNodeCrypto', globalThis.crypto, globalThis.crypto.subtle);

function sanitizeWinAnsi(input: any): string {
  if (input === null || input === undefined) return '';
  const str = String(input);
  return str
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/[✓✔]/g, '')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
}

function fitPdfText(input: string, font: any, size: number, maxWidth: number): string {
  let text = sanitizeWinAnsi(input);
  while (text.length > 1 && font.widthOfTextAtSize(text, size) > maxWidth) {
    text = text.slice(0, -1);
  }
  return text;
}

function wrapPdfText(input: string, font: any, size: number, maxWidth: number): string[] {
  const text = sanitizeWinAnsi(input).trim();
  if (!text) return [''];
  if (maxWidth <= 0) return [text];

  const lines: string[] = [];
  let line = '';

  for (const word of text.split(/\s+/)) {
    let remaining = word;
    const candidate = line ? `${line} ${remaining}` : remaining;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }

    if (line) {
      lines.push(line);
      line = '';
    }

    while (remaining && font.widthOfTextAtSize(remaining, size) > maxWidth) {
      let splitAt = 1;
      while (
        splitAt < remaining.length &&
        font.widthOfTextAtSize(remaining.slice(0, splitAt + 1), size) <= maxWidth
      ) {
        splitAt += 1;
      }
      lines.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt);
    }
    line = remaining;
  }

  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function amountInWords(num: number): string {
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
}

/**
 * Generates an invoice PDF with a ByteRange + /Contents PKCS#7 signature container
 * sized for real hardware USB DSC token signing (including full certificate chains).
 */
export async function generateCryptographicSignedPdf({
  invoice,
  firm,
  customerMap,
  dscMetadata,
}: {
  invoice: any;
  firm: any;
  customerMap: Record<string, any>;
  dscMetadata: DscSignatureMetadata;
}): Promise<{ pdfBytes: Uint8Array; base64DataUri: string; documentHash: string }> {
  const pdfDoc = await PDFDocument.create();
  let page = pdfDoc.addPage([595.28, 841.89]);
  const { width, height } = page.getSize();

  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const fontMono = await pdfDoc.embedFont(StandardFonts.CourierBold);

  const billToCust = invoice.snapshotBillTo || customerMap[invoice.billTo] || {};
  const shipToCust = invoice.snapshotShipTo || customerMap[invoice.shipTo] || billToCust;
  const totals = invoice.totals || {};
  const taxable = Number(totals.taxableAmount || 0);
  const cgst = Number(totals.cgst || 0);
  const sgst = Number(totals.sgst || 0);
  const igst = Number(totals.igst || 0);
  const rawTotal = taxable + cgst + sgst + igst;
  const roundedTotal = Math.round(rawTotal);
  const items = Array.isArray(invoice.items) ? invoice.items : [];

  // Outer document border
  page.drawRectangle({
    x: 25,
    y: 25,
    width: width - 50,
    height: height - 50,
    borderColor: rgb(0, 0, 0),
    borderWidth: 1.5,
  });

  // Header: Document Type
  const docTypeHeader = sanitizeWinAnsi((invoice.docType || 'TAX INVOICE').toUpperCase());
  page.drawText(docTypeHeader, {
    x: width / 2 - fontBold.widthOfTextAtSize(docTypeHeader, 14) / 2,
    y: height - 48,
    size: 14,
    font: fontBold,
    color: rgb(0, 0, 0),
  });

  // Firm Info (Left)
  const firmNameBaseline = height - 70;
  const firmNameSize = 9.5;
  const firmNameTop = firmNameBaseline + fontBold.heightAtSize(firmNameSize, { descender: false });
  const logoX = 35;
  const qrX = width - 135;
  const qrY = height - 190;
  const qrSize = 100;
  const firmTextX = logoX + INVOICE_LOGO_SLOT_WIDTH + INVOICE_LOGO_TEXT_GAP;
  const firmTextWidth = qrX - firmTextX - 10;
  const firmName = sanitizeWinAnsi((firm?.name || 'SIKKA INDUSTRIES AND LOGISTICS').toUpperCase());
  const firmAddr = sanitizeWinAnsi(firm?.address || 'PLOT NO. C-17, INDUSTRIAL AREA, SSGT ROAD, GHAZIABAD');
  const gstinPan = sanitizeWinAnsi(`GSTIN: ${firm?.gstin || '-'} | PAN: ${firm?.pan || '-'}`);
  const stateStr = sanitizeWinAnsi(`State: ${firm?.state?.toUpperCase() || '-'} (Code: ${firm?.stateCode || '-'})`);
  const contactStr = sanitizeWinAnsi(`Contact: ${firm?.mobile || '-'} | Email: ${firm?.email || '-'}`);
  const firmRows = [
    { text: firmName, font: fontBold, size: firmNameSize, lineHeight: 11 },
    { text: firmAddr, font: fontRegular, size: 8, lineHeight: 10 },
    { text: gstinPan, font: fontRegular, size: 8, lineHeight: 10 },
    { text: stateStr, font: fontRegular, size: 8, lineHeight: 10 },
    { text: contactStr, font: fontRegular, size: 7.5, lineHeight: 9.5 },
  ].map((row) => ({ ...row, lines: wrapPdfText(row.text, row.font, row.size, firmTextWidth) }));
  const firmBlockHeight = Math.max(
    0,
    firmRows.reduce((total, row) => total + row.lines.length * row.lineHeight, 0) - 2
  );
  const logoData = typeof firm?.logoData === 'string' ? firm.logoData : '';
  let logo;
  if (logoData.startsWith('data:image/')) {
    const logoBytes = Buffer.from(logoData.split(',')[1] || '', 'base64');
    if (logoData.startsWith('data:image/png')) {
      logo = await pdfDoc.embedPng(logoBytes);
    } else if (logoData.startsWith('data:image/jpeg') || logoData.startsWith('data:image/jpg')) {
      logo = await pdfDoc.embedJpg(logoBytes);
    } else {
      throw new Error('The firm logo uses an unsupported image format for the signed invoice PDF.');
    }
  }
  const logoDimensions = logo
    ? fitInvoiceLogo(logo.width, logo.height, firmBlockHeight)
    : fitInvoiceLogo(1, 1, firmBlockHeight);
  const logoDrawX = logoX + INVOICE_LOGO_SLOT_WIDTH - logoDimensions.width;
  if (logo) {
    page.drawImage(logo, {
      x: logoDrawX,
      y: firmNameTop - logoDimensions.height,
      width: logoDimensions.width,
      height: logoDimensions.height,
    });
  } else {
    page.drawRectangle({
      x: logoDrawX,
      y: firmNameTop - logoDimensions.height,
      width: logoDimensions.width,
      height: logoDimensions.height,
      color: rgb(0.96, 0.96, 0.96),
      borderColor: rgb(0.88, 0.88, 0.88),
      borderWidth: 0.5,
    });
    const placeholderText = 'LOGO';
    page.drawText('LOGO', {
      x: logoDrawX + (logoDimensions.width - fontBold.widthOfTextAtSize(placeholderText, 7)) / 2,
      y: firmNameTop - logoDimensions.height / 2 - 2.5,
      size: 7,
      font: fontBold,
      color: rgb(0.55, 0.55, 0.55),
    });
  }

  let firmTextY = firmNameBaseline;
  firmRows.forEach((row) => {
    row.lines.forEach((line) => {
      page.drawText(line, { x: firmTextX, y: firmTextY, size: row.size, font: row.font });
      firmTextY -= row.lineHeight;
    });
  });
  const firmBlockBottomY = firmTextY + firmRows[firmRows.length - 1].lineHeight - 2;

  // QR Code (Right side)
  page.drawText('e-Invoice', {
    x: qrX + 24,
    y: qrY + qrSize + 3,
    size: 7,
    font: fontBold,
  });

  if (invoice.qrData && typeof invoice.qrData === 'string' && invoice.qrData.startsWith('data:image/')) {
    try {
      const base64Data = invoice.qrData.split(',')[1];
      const imgBuffer = Buffer.from(base64Data, 'base64');
      const embeddedQr = invoice.qrData.includes('image/png')
        ? await pdfDoc.embedPng(imgBuffer)
        : await pdfDoc.embedJpg(imgBuffer);
      page.drawRectangle({
        x: qrX - 4,
        y: qrY - 4,
        width: qrSize + 8,
        height: qrSize + 8,
        borderColor: rgb(0.8, 0.8, 0.8),
        borderWidth: 0.5,
        color: rgb(1, 1, 1),
      });
      page.drawImage(embeddedQr, { x: qrX, y: qrY, width: qrSize, height: qrSize });
      page.drawText('e-Invoice QR', {
        x: qrX + 15,
        y: qrY + qrSize + 3,
        size: 7,
        font: fontBold,
        color: rgb(0.3, 0.3, 0.3),
      });
    } catch {
      page.drawRectangle({ x: qrX, y: qrY, width: qrSize, height: qrSize, borderColor: rgb(0.5, 0.5, 0.5), borderWidth: 1 });
      page.drawText('QR CODE', { x: qrX + 20, y: qrY + 40, size: 8, font: fontBold });
    }
  }

  // IRN details row
  let dividerY = Math.min(height - 210, firmBlockBottomY - 14, qrY - 14);
  if (invoice.irnNumber) {
    page.drawLine({ start: { x: 25, y: dividerY }, end: { x: width - 25, y: dividerY }, thickness: 1, color: rgb(0, 0, 0) });
    dividerY -= 14;
    page.drawText(sanitizeWinAnsi(`IRN: ${invoice.irnNumber}`), { x: 35, y: dividerY, size: 7.5, font: fontMono });
    dividerY -= 12;
    page.drawText(sanitizeWinAnsi(`Ack No: ${invoice.ackNo || 'N/A'}    Ack Date: ${invoice.ackDate || 'N/A'}`), {
      x: 35,
      y: dividerY,
      size: 8,
      font: fontRegular,
    });
    dividerY -= 6;
  }

  page.drawLine({ start: { x: 25, y: dividerY }, end: { x: width - 25, y: dividerY }, thickness: 1, color: rgb(0, 0, 0) });

  // Invoice Meta Rows
  dividerY -= 16;
  page.drawText(sanitizeWinAnsi(`Invoice No: ${invoice.invoiceNumber}`), { x: 35, y: dividerY, size: 9, font: fontBold });
  page.drawText(sanitizeWinAnsi(`Date: ${invoice.invoiceDate || 'N/A'}`), { x: 245, y: dividerY, size: 9, font: fontBold });
  page.drawText(sanitizeWinAnsi(`Working Month: ${invoice.billMonth || 'N/A'}`), { x: 415, y: dividerY, size: 9, font: fontBold });

  dividerY -= 10;
  page.drawLine({ start: { x: 25, y: dividerY }, end: { x: width - 25, y: dividerY }, thickness: 1, color: rgb(0, 0, 0) });
  if (invoice.docType?.toUpperCase() !== 'NON-TAX INVOICE') {
    dividerY -= 13;
    page.drawText(sanitizeWinAnsi(`Plant: ${invoice.plantId || 'N/A'}`), { x: 35, y: dividerY, size: 8, font: fontRegular });
    page.drawText(sanitizeWinAnsi(`Charge Type: ${invoice.docCategory || '-'}`), { x: 285, y: dividerY, size: 8, font: fontRegular });
    dividerY -= 8;
    page.drawLine({ start: { x: 25, y: dividerY }, end: { x: width - 25, y: dividerY }, thickness: 0.75, color: rgb(0, 0, 0) });
  }

  // Bill To / Ship To party block
  dividerY -= 15;
  const isShipToApplicable = invoice.shipTo && invoice.shipTo !== invoice.billTo;
  page.drawText('BILL TO PARTY:', { x: 35, y: dividerY, size: 8, font: fontBold });
  if (isShipToApplicable) {
    page.drawText('SHIP TO:', { x: 310, y: dividerY, size: 8, font: fontBold });
  }
  dividerY -= 12;

  const billName = sanitizeWinAnsi((billToCust.name || invoice.billTo || 'N/A').toUpperCase());
  const shipName = sanitizeWinAnsi((shipToCust.name || billName).toUpperCase());
  page.drawText(billName.substring(0, 42), { x: 35, y: dividerY, size: 8.5, font: fontBold });
  if (isShipToApplicable) {
    page.drawText(shipName.substring(0, 42), { x: 310, y: dividerY, size: 8.5, font: fontBold });
  }
  dividerY -= 11;

  const billAddr = sanitizeWinAnsi(billToCust.address || '');
  const shipAddr = sanitizeWinAnsi(shipToCust.address || billAddr);
  page.drawText(billAddr.substring(0, 48), { x: 35, y: dividerY, size: 7.5, font: fontRegular });
  if (isShipToApplicable) {
    page.drawText(shipAddr.substring(0, 48), { x: 310, y: dividerY, size: 7.5, font: fontRegular });
  }
  dividerY -= 11;

  page.drawText(sanitizeWinAnsi(`State: ${billToCust.stateName?.toUpperCase() || 'N/A'} (Code: ${billToCust.stateCode || ''})`), {
    x: 35,
    y: dividerY,
    size: 7.5,
    font: fontRegular,
  });
  if (isShipToApplicable) {
    page.drawText(sanitizeWinAnsi(`State: ${shipToCust.stateName?.toUpperCase() || 'N/A'} (Code: ${shipToCust.stateCode || ''})`), {
      x: 310,
      y: dividerY,
      size: 7.5,
      font: fontRegular,
    });
  }
  dividerY -= 10;
  page.drawText(sanitizeWinAnsi(`GSTIN: ${billToCust.gstin || '-'}${billToCust.pan ? ` | PAN: ${billToCust.pan}` : ''}`), {
    x: 35,
    y: dividerY,
    size: 7.5,
    font: fontRegular,
  });
  if (isShipToApplicable) {
    page.drawText(sanitizeWinAnsi(`GSTIN: ${shipToCust.gstin || billToCust.gstin || '-'}${shipToCust.pan ? ` | PAN: ${shipToCust.pan}` : ''}`), {
      x: 310,
      y: dividerY,
      size: 7.5,
      font: fontRegular,
    });
  }

  dividerY -= 10;
  page.drawLine({ start: { x: 25, y: dividerY }, end: { x: width - 25, y: dividerY }, thickness: 1, color: rgb(0, 0, 0) });

  // Item columns are measured with the same allocator used by the HTML preview and print.
  const customHeaders = Array.isArray(invoice.customHeaders) ? invoice.customHeaders : [];
  const visibleCustomHeaders = customHeaders
    .map((label: string, index: number) => ({ label, index }))
    .filter(({ index }: { label: string; index: number }) =>
      items.some((item: any) => item?.customValues?.[index] !== undefined && String(item.customValues[index]).trim() !== '')
    );
  const showActivityColumn = items.some((item: any) => item?.activity && String(item.activity).trim() !== '');
  const columnInputs: ItemTableColumnInput[] = [
    { key: 'index', label: '#', kind: 'compact', values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, 'index', index)) },
    { key: 'description', label: 'Item Description', kind: 'flexible', values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, 'description', index)) },
  ];
  if (showActivityColumn) {
    columnInputs.push({
      key: 'activity',
      label: 'Activity',
      kind: 'flexible',
      values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, 'activity', index)),
    });
  }
  visibleCustomHeaders.forEach(({ label, index }: { label: string; index: number }) => {
    const key = `custom-${index}`;
    columnInputs.push({
      key,
      label,
      kind: 'compact',
      values: items.map((item: any, rowIndex: number) => getInvoiceItemCellValue(item, key, rowIndex)),
    });
  });
  [
    { key: 'hsn', label: 'HSN/SAC' },
    { key: 'qty', label: 'Qty' },
    { key: 'uom', label: 'UOM' },
    { key: 'rate', label: 'Rate' },
    { key: 'amount', label: 'Amount' },
  ].forEach(({ key, label }) => {
    columnInputs.push({
      key,
      label,
      kind: 'compact',
      values: items.map((item: any, index: number) => getInvoiceItemCellValue(item, key, index)),
    });
  });

  const tableX = 25;
  const tableWidth = width - 50;
  const itemTableLayout = computeItemTableColumns(
    columnInputs,
    (text, size, bold) => (bold ? fontBold : fontRegular).widthOfTextAtSize(sanitizeWinAnsi(text), size),
    tableWidth,
    { fontSize: 7, minFontSize: 7, padding: 3, minPadding: 1 }
  );
  const columns = itemTableLayout.columns;
  const itemFontSize = itemTableLayout.fontSize;
  const cellPadding = itemTableLayout.padding;
  const headerLineHeight = itemFontSize * 1.2;
  const rowLineHeight = itemFontSize * 1.25;
  const rowVerticalPadding = Math.max(1, cellPadding);
  const headerLines = columns.map((column) =>
    wrapPdfText(column.label, fontBold, itemFontSize, Math.max(1, column.width - cellPadding * 2))
  );
  const getCellTextX = (text: string, font: any, column: (typeof columns)[number], columnX: number) => {
    const textWidth = font.widthOfTextAtSize(text, itemFontSize);
    if (column.key === 'index' || column.key === 'hsn' || column.key === 'uom') {
      return columnX + (column.width - textWidth) / 2;
    }
    if (column.key === 'qty' || column.key === 'rate' || column.key === 'amount') {
      return columnX + column.width - cellPadding - textWidth;
    }
    return columnX + cellPadding;
  };
  const tableHeaderHeight = Math.max(
    headerLineHeight + rowVerticalPadding * 2,
    ...headerLines.map((lines) => lines.length * headerLineHeight + rowVerticalPadding * 2)
  );
  const drawTableHeader = (targetPage: PDFPage, top: number) => {
    const bottom = top - tableHeaderHeight;
    targetPage.drawRectangle({ x: tableX, y: bottom, width: tableWidth, height: tableHeaderHeight, color: rgb(1, 1, 1) });
    targetPage.drawLine({ start: { x: tableX, y: top }, end: { x: tableX + tableWidth, y: top }, thickness: 0.75, color: rgb(0, 0, 0) });
    targetPage.drawLine({ start: { x: tableX, y: bottom }, end: { x: tableX + tableWidth, y: bottom }, thickness: 0.75, color: rgb(0, 0, 0) });
    let columnX = tableX;
    columns.forEach((column, columnIndex) => {
      headerLines[columnIndex].forEach((line, lineIndex) => {
        targetPage.drawText(line, {
          x: getCellTextX(line, fontBold, column, columnX),
          y: top - rowVerticalPadding - itemFontSize - lineIndex * headerLineHeight,
          size: itemFontSize,
          font: fontBold,
        });
      });
      targetPage.drawLine({ start: { x: columnX, y: top }, end: { x: columnX, y: bottom }, thickness: 0.5, color: rgb(0, 0, 0) });
      columnX += column.width;
    });
    targetPage.drawLine({ start: { x: tableX + tableWidth, y: top }, end: { x: tableX + tableWidth, y: bottom }, thickness: 0.5, color: rgb(0, 0, 0) });
    return bottom;
  };

  const isNonTaxInvoice = invoice.docType?.toUpperCase() === 'NON-TAX INVOICE';
  const totalRows: Array<{ label: string; value: string; bold?: boolean; fill?: boolean; height: number }> = [];
  if (isNonTaxInvoice) {
    totalRows.push({ label: 'No taxes applicable for Non-Tax Invoice', value: '', height: 18 });
  } else {
    totalRows.push({ label: 'Taxable Amount', value: taxable.toFixed(2), height: 13 });
    if (totals.isInterstate) {
      totalRows.push({ label: `IGST @ ${Number(totals.avgGst || 0)}%`, value: igst.toFixed(2), height: 13 });
    } else {
      totalRows.push({ label: `CGST @ ${Number(totals.avgGst || 0) / 2}%`, value: cgst.toFixed(2), height: 13 });
      totalRows.push({ label: `SGST @ ${Number(totals.avgGst || 0) / 2}%`, value: sgst.toFixed(2), height: 13 });
    }
    totalRows.push({ label: 'Round Off', value: (roundedTotal - rawTotal).toFixed(2), height: 13 });
  }
  totalRows.push({
    label: isNonTaxInvoice ? 'Net Total Amount' : 'Net Payable Amount',
    value: `Rs. ${roundedTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
    bold: true,
    fill: true,
    height: 18,
  });

  const totalsWidth = 225;
  const totalsHeight = totalRows.reduce((total, row) => total + row.height, 0);
  const amountWordsLines = wrapPdfText(
    `Amount in words: ${amountInWords(roundedTotal)}`,
    fontBold,
    7.5,
    tableWidth - 20
  );
  const amountWordsHeight = Math.max(18, amountWordsLines.length * 9 + 6);
  const noteLines = invoice.note
    ? wrapPdfText(`Note: ${String(invoice.note).toUpperCase()}`, fontRegular, 7.5, tableWidth - 20)
    : [];
  const noteHeight = noteLines.length ? Math.max(20, noteLines.length * 9 + 6) : 0;

  const footerBottomMargin = Math.max(25, height * 0.03);
  const bankY = footerBottomMargin + 115;
  const bankBoxHeight = 70;
  const bankFooterTop = firm?.bankName && firm?.accountNumber ? bankY + 5 : 0;
  const sigBoxX = width - 245;
  const sigBoxW = 210;
  const signerLines = wrapPdfText(`Digitally signed by: ${dscMetadata.certificateHolder}`, fontRegular, 6.5, sigBoxW - 8);
  const dateText = `Date: ${sanitizeWinAnsi(formatDscSignatureDate(dscMetadata.signedAt, dscMetadata.signedAtFormatted))}`;
  const dateLines = wrapPdfText(dateText, fontRegular, 6.5, sigBoxW - 8);
  const signatureBoxHeight = 8 + 9 + 2 + signerLines.length * 8 + 2 + dateLines.length * 8 + 5;
  const authorizedLabelY = footerBottomMargin + 20;
  const signatureRuleY = authorizedLabelY + 11;
  const sigBoxY = signatureRuleY + 6;
  const footerTop = Math.max(bankFooterTop, sigBoxY + signatureBoxHeight);
  const summaryGap = 10;
  const finalTableBottom = footerTop + summaryGap + noteHeight + amountWordsHeight + totalsHeight + summaryGap;

  const drawPageBorder = (targetPage: PDFPage) => {
    targetPage.drawRectangle({
      x: 25,
      y: 25,
      width: width - 50,
      height: height - 50,
      borderColor: rgb(0, 0, 0),
      borderWidth: 1.5,
    });
  };
  const itemRows = items.map((item: any, index: number) => {
    const cellLines = columns.map((column) => {
      const value = getInvoiceItemCellValue(item, column.key, index);
      return wrapPdfText(value, fontRegular, itemFontSize, Math.max(1, column.width - cellPadding * 2));
    });
    return {
      cellLines,
      height: Math.max(...cellLines.map((lines) => lines.length * rowLineHeight + rowVerticalPadding * 2)),
    };
  });
  const drawItemRow = (targetPage: PDFPage, row: { height: number; cellLines: string[][] }, top: number) => {
    const bottom = top - row.height;
    let columnX = tableX;
    columns.forEach((column, columnIndex) => {
      const lines = row.cellLines[columnIndex];
      lines.forEach((line, lineIndex) => {
        targetPage.drawText(line, {
          x: getCellTextX(line, fontRegular, column, columnX),
          y: top - rowVerticalPadding - itemFontSize - lineIndex * rowLineHeight,
          size: itemFontSize,
          font: fontRegular,
        });
      });
      targetPage.drawLine({ start: { x: columnX, y: top }, end: { x: columnX, y: bottom }, thickness: 0.5, color: rgb(0, 0, 0) });
      columnX += column.width;
    });
    targetPage.drawLine({ start: { x: tableX + tableWidth, y: top }, end: { x: tableX + tableWidth, y: bottom }, thickness: 0.5, color: rgb(0, 0, 0) });
    targetPage.drawLine({ start: { x: tableX, y: bottom }, end: { x: tableX + tableWidth, y: bottom }, thickness: 0.5, color: rgb(0, 0, 0) });
    return bottom;
  };

  dividerY -= 14;
  let rowTop = drawTableHeader(page, dividerY);
  const originalPages: PDFPage[] = [page];
  for (const row of itemRows) {
    if (rowTop - row.height < finalTableBottom) {
      page = pdfDoc.addPage([width, height]);
      originalPages.push(page);
      drawPageBorder(page);
      const continuedLabel = `${invoice.invoiceNumber || 'Invoice'} - Continued`;
      page.drawText(sanitizeWinAnsi(continuedLabel), { x: 35, y: height - 45, size: 9, font: fontBold });
      page.drawLine({ start: { x: 25, y: height - 55 }, end: { x: width - 25, y: height - 55 }, thickness: 0.75, color: rgb(0, 0, 0) });
      rowTop = drawTableHeader(page, height - 62);
    }
    rowTop = drawItemRow(page, row, rowTop);
  }

  // Totals and words follow the final item row and stay above the reserved footer area.
  dividerY = rowTop;
  const totalsX = width - 25 - totalsWidth;
  const totalsBottom = dividerY - totalsHeight;
  page.drawRectangle({
    x: tableX,
    y: totalsBottom,
    width: tableWidth,
    height: totalsHeight,
    borderColor: rgb(0, 0, 0),
    borderWidth: 0.75,
  });
  page.drawLine({
    start: { x: totalsX, y: dividerY },
    end: { x: totalsX, y: totalsBottom },
    thickness: 0.75,
    color: rgb(0, 0, 0),
  });

  let totalRowTop = dividerY;
  for (const row of totalRows) {
    const rowBottom = totalRowTop - row.height;
    if (row.fill) {
      page.drawRectangle({
        x: totalsX,
        y: rowBottom,
        width: totalsWidth,
        height: row.height,
        color: rgb(0.96, 0.96, 0.96),
      });
    }
    const rowFont = row.bold ? fontBold : fontRegular;
    const rowSize = row.bold ? 9 : 8;
    const textY = rowBottom + (row.height - rowSize) / 2;
    page.drawText(fitPdfText(row.label, rowFont, rowSize, totalsWidth - 16), {
      x: totalsX + 8,
      y: textY,
      size: rowSize,
      font: rowFont,
    });
    const valueText = sanitizeWinAnsi(row.value);
    if (valueText) {
      page.drawText(valueText, {
        x: totalsX + totalsWidth - 8 - rowFont.widthOfTextAtSize(valueText, rowSize),
        y: textY,
        size: rowSize,
        font: rowFont,
      });
    }
    page.drawLine({
      start: { x: totalsX, y: rowBottom },
      end: { x: totalsX + totalsWidth, y: rowBottom },
      thickness: row.bold ? 0.75 : 0.35,
      color: rgb(0, 0, 0),
    });
    totalRowTop = rowBottom;
  }
  page.drawLine({
    start: { x: tableX, y: totalsBottom },
    end: { x: tableX + tableWidth, y: totalsBottom },
    thickness: 0.75,
    color: rgb(0, 0, 0),
  });
  page.drawLine({
    start: { x: tableX, y: dividerY },
    end: { x: tableX, y: totalsBottom },
    thickness: 0.75,
    color: rgb(0, 0, 0),
  });
  page.drawLine({
    start: { x: tableX + tableWidth, y: dividerY },
    end: { x: tableX + tableWidth, y: totalsBottom },
    thickness: 0.75,
    color: rgb(0, 0, 0),
  });

  const amountWordsTop = totalsBottom - summaryGap;
  const amountWordsBottom = amountWordsTop - amountWordsHeight;
  page.drawRectangle({
    x: tableX,
    y: amountWordsBottom,
    width: tableWidth,
    height: amountWordsHeight,
    color: rgb(1, 1, 1),
    borderColor: rgb(0, 0, 0),
    borderWidth: 0.75,
  });
  amountWordsLines.forEach((line, index) => {
    page.drawText(line, {
      x: tableX + 10,
      y: amountWordsTop - 7.5 - index * 9,
      size: 7.5,
      font: fontBold,
      color: rgb(0.2, 0.2, 0.2),
    });
  });
  if (noteLines.length) {
    const noteTop = amountWordsBottom - summaryGap;
    const noteBottom = noteTop - noteHeight;
    page.drawRectangle({
      x: tableX,
      y: noteBottom,
      width: tableWidth,
      height: noteHeight,
      borderColor: rgb(0, 0, 0),
      borderWidth: 0.5,
    });
    noteLines.forEach((line, index) => {
      page.drawText(line, {
        x: tableX + 10,
        y: noteTop - 7.5 - index * 9,
        size: 7.5,
        font: fontRegular,
      });
    });
  }

  // Bank Details (Bottom Left)
  if (firm?.bankName && firm?.accountNumber) {
    page.drawRectangle({ x: 35, y: bankY - 65, width: 220, height: bankBoxHeight, borderColor: rgb(0, 0, 0), borderWidth: 1 });
    page.drawText('BANK DETAILS:', { x: 42, y: bankY - 12, size: 7.5, font: fontBold });
    page.drawText(sanitizeWinAnsi(`Bank: ${firm.bankName}`), { x: 42, y: bankY - 24, size: 7, font: fontRegular });
    page.drawText(sanitizeWinAnsi(`A/C No: ${firm.accountNumber}`), { x: 42, y: bankY - 36, size: 7, font: fontRegular });
    page.drawText(sanitizeWinAnsi(`IFSC: ${firm.ifscCode || '-'}`), { x: 42, y: bankY - 48, size: 7, font: fontRegular });
  }

  // Visible DSC signature appearance (Bottom Right)
  const signatureGreen = rgb(0.06, 0.58, 0.28);
  const signatureRuleWidth = 120;
  const signatureRuleX = sigBoxX + (sigBoxW - signatureRuleWidth) / 2;

  const signatureValidText = 'Signature valid';
  let signatureTextY = sigBoxY + signatureBoxHeight - 8 - 7.5;
  page.drawText(signatureValidText, {
    x: sigBoxX + (sigBoxW - fontBold.widthOfTextAtSize(signatureValidText, 7.5)) / 2,
    y: signatureTextY,
    size: 7.5,
    font: fontBold,
    color: signatureGreen,
  });
  signatureTextY -= 11;
  for (const line of signerLines) {
    page.drawText(line, {
      x: sigBoxX + (sigBoxW - fontRegular.widthOfTextAtSize(line, 6.5)) / 2,
      y: signatureTextY,
      size: 6.5,
      font: fontRegular,
      color: rgb(0.15, 0.15, 0.15),
    });
    signatureTextY -= 8;
  }
  signatureTextY -= 2;
  for (const line of dateLines) {
    page.drawText(line, {
      x: sigBoxX + (sigBoxW - fontRegular.widthOfTextAtSize(line, 6.5)) / 2,
      y: signatureTextY,
      size: 6.5,
      font: fontRegular,
      color: rgb(0.2, 0.2, 0.2),
    });
    signatureTextY -= 8;
  }

  page.drawLine({
    start: { x: signatureRuleX, y: signatureRuleY },
    end: { x: signatureRuleX + signatureRuleWidth, y: signatureRuleY },
    thickness: 1,
    color: rgb(0, 0, 0),
  });
  page.drawText('AUTHORIZED SIGNATURE', {
    x: sigBoxX + sigBoxW / 2 - fontBold.widthOfTextAtSize('AUTHORIZED SIGNATURE', 8) / 2,
    y: authorizedLabelY,
    size: 8,
    font: fontBold,
    color: rgb(0, 0, 0),
  });

  const originalCopyLabel = 'ORIGINAL: FOR RECIPIENT';
  let duplicateFirstPage: PDFPage | undefined;
  if (SIGN_COPIES === 'all') {
    const originalPageIndexes = originalPages.map((_, index) => index);
    const duplicatePages = await pdfDoc.copyPages(pdfDoc, originalPageIndexes);
    duplicatePages.forEach((duplicatePage) => pdfDoc.addPage(duplicatePage));
    duplicateFirstPage = pdfDoc.getPages()[originalPages.length];
  }
  originalPages[0].drawText(originalCopyLabel, {
    x: width - 35 - fontBold.widthOfTextAtSize(originalCopyLabel, 6.5),
    y: height - 65,
    size: 6.5,
    font: fontBold,
  });
  if (duplicateFirstPage) {
    const duplicateCopyLabel = 'DUPLICATE: FOR CONSIGNEE';
    duplicateFirstPage.drawText(duplicateCopyLabel, {
      x: width - 35 - fontBold.widthOfTextAtSize(duplicateCopyLabel, 6.5),
      y: height - 65,
      size: 6.5,
      font: fontBold,
    });
  }

  // Cryptographic PDF Digital Signature Dictionary & Placeholder
  // Sized to 16384 hex chars (8192 bytes) to hold full Indian CCA certificate chains.
  const SIG_LEN = 16384;
  const placeholderSig = '0'.repeat(SIG_LEN);

  const sigDict = pdfDoc.context.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'adbe.pkcs7.detached',
    ByteRange: [
      PDFNumber.of(0),
      PDFNumber.of(1000000000),
      PDFNumber.of(1000000000),
      PDFNumber.of(1000000000),
    ],
    Contents: PDFHexString.of(placeholderSig),
    Reason: PDFString.of('Digitally Signed by Authorized Signatory'),
    Location: PDFString.of(sanitizeWinAnsi(firm?.state || 'India')),
    M: PDFString.of('D:' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + "+05'30'"),
    ContactInfo: PDFString.of(sanitizeWinAnsi(firm?.email || 'sil@sikkaenterprises.com')),
    Name: PDFString.of(sanitizeWinAnsi(dscMetadata.certificateHolder)),
  });

  const sigDictRef = pdfDoc.context.register(sigDict);
  const widgetDict = pdfDoc.context.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    Rect: [sigBoxX, sigBoxY, sigBoxX + sigBoxW, sigBoxY + signatureBoxHeight],
    V: sigDictRef,
    T: PDFString.of('Signature_Authorized_Signatory'),
    F: 4,
    P: page.ref,
  });
  const widgetDictRef = pdfDoc.context.register(widgetDict);

  page.node.set(PDFName.of('Annots'), pdfDoc.context.obj([widgetDictRef]));
  pdfDoc.catalog.set(
    PDFName.of('AcroForm'),
    pdfDoc.context.obj({
      Fields: [widgetDictRef],
      SigFlags: 3,
    })
  );

  const pdfBytes = Buffer.from(await pdfDoc.save({ useObjectStreams: false }));

  const byteRangePlaceholder = '/ByteRange [ 0 1000000000 1000000000 1000000000 ]';
  const byteRangePos = pdfBytes.indexOf(byteRangePlaceholder);
  if (byteRangePos === -1) {
    throw new Error('ByteRange placeholder not found during PDF preparation.');
  }

  const contentsTag = '/Contents <';
  const contentsPos = pdfBytes.indexOf(contentsTag, byteRangePos);
  if (contentsPos === -1) {
    throw new Error('Contents placeholder not found during PDF preparation.');
  }

  const sigStart = contentsPos + contentsTag.length;
  const sigEnd = sigStart + SIG_LEN;

  const actualLen1 = sigStart - 1;
  const actualStart2 = sigEnd + 1;
  const actualLen2 = pdfBytes.length - actualStart2;

  const newByteRange = `/ByteRange [ 0 ${actualLen1} ${actualStart2} ${actualLen2} ]`;
  const paddedByteRange = newByteRange.padEnd(byteRangePlaceholder.length, ' ');
  pdfBytes.write(paddedByteRange, byteRangePos, 'utf8');

  const range1 = pdfBytes.subarray(0, actualLen1);
  const range2 = pdfBytes.subarray(actualStart2, actualStart2 + actualLen2);
  const documentHashHex = crypto.createHash('sha256').update(range1).update(range2).digest('hex');

  return {
    pdfBytes,
    base64DataUri: `data:application/pdf;base64,${pdfBytes.toString('base64')}`,
    documentHash: documentHashHex,
  };
}

export interface PdfSignatureVerificationResult {
  valid: boolean;
  reason?: string;
  code?: string;
  check?: string;
  signerCommonName?: string;
  signerThumbprint?: string;
  signerSerialNumber?: string;
  digestAlgorithm?: string;
  documentHash?: string;
}

const OID_TO_HASH: Record<string, string> = {
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
  '1.3.14.3.2.26': 'sha1',
};

const RSA_SIGNATURE_OIDS: Record<string, string | undefined> = {
  '1.2.840.113549.1.1.1': undefined,
  '1.2.840.113549.1.1.5': 'sha1',
  '1.2.840.113549.1.1.11': 'sha256',
  '1.2.840.113549.1.1.12': 'sha384',
  '1.2.840.113549.1.1.13': 'sha512',
};

const SIGN_COPIES: 'all' | 'first' = 'all';

function trimCmsDer(paddedDer: Buffer): { der: Buffer; asn1: asn1js.FromBerResult['result'] } {
  if (paddedDer.length < 2 || paddedDer[0] !== 0x30) {
    throw new Error('PDF signature container does not start with a DER SEQUENCE.');
  }

  const firstLengthByte = paddedDer[1];
  if (firstLengthByte === 0x80) {
    // fromBER reports the consumed length; use it to exclude trailing placeholder padding.
    const parsed = asn1js.fromBER(paddedDer);
    if (parsed.offset <= 0 || parsed.offset > paddedDer.length) {
      throw new Error(parsed.result.error || 'Invalid indefinite-length CMS container.');
    }
    return { der: paddedDer.subarray(0, parsed.offset), asn1: parsed.result };
  }

  let headerLength = 2;
  let contentLength = firstLengthByte;
  if (firstLengthByte > 0x80) {
    const lengthByteCount = firstLengthByte & 0x7f;
    headerLength += lengthByteCount;
    if (headerLength > paddedDer.length) {
      throw new Error('Truncated DER length in PDF signature container.');
    }

    contentLength = 0;
    for (let index = 2; index < headerLength; index += 1) {
      const lengthByte = paddedDer[index];
      if (contentLength > Math.floor((Number.MAX_SAFE_INTEGER - lengthByte) / 256)) {
        throw new Error('DER length in PDF signature container is too large.');
      }
      contentLength = contentLength * 256 + lengthByte;
    }
  }

  const derLength = headerLength + contentLength;
  if (!Number.isSafeInteger(derLength) || derLength > paddedDer.length) {
    throw new Error('Truncated DER value in PDF signature container.');
  }

  const der = paddedDer.subarray(0, derLength);
  const parsed = asn1js.fromBER(der);
  if (parsed.offset !== der.length) {
    throw new Error(parsed.result.error || 'Unparsed DER bytes remain after ASN.1 parsing.');
  }
  return { der, asn1: parsed.result };
}

/**
 * Cryptographically verifies a PAdES / PKCS#7 detached signature embedded in a PDF.
 * Checks ByteRange integrity, PKCS#7 SignedData structure, messageDigest attribute,
 * RSA signature against the embedded signer certificate, certificate validity, and key usage.
 */
export async function verifySignedPdfSignature(
  pdfBytes: Buffer,
  expectedSerialNumber?: string,
  expectedThumbprint?: string,
  expectedCommonName?: string
): Promise<PdfSignatureVerificationResult> {
  try {
    const ascii = pdfBytes.toString('latin1');
    const brMatch = ascii.match(/\/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/);
    if (!brMatch) {
      return { valid: false, reason: 'Signed PDF does not contain a valid ByteRange.' };
    }

    const len1 = parseInt(brMatch[1], 10);
    const start2 = parseInt(brMatch[2], 10);
    const len2 = parseInt(brMatch[3], 10);

    if (
      !Number.isSafeInteger(len1) ||
      !Number.isSafeInteger(start2) ||
      !Number.isSafeInteger(len2) ||
      len1 <= 0 ||
      start2 <= len1 ||
      start2 + len2 > pdfBytes.length
    ) {
      return { valid: false, reason: 'Invalid PDF ByteRange boundaries.' };
    }

    const contentsTag = '/Contents <';
    const contentsIdx = ascii.indexOf(contentsTag);
    if (contentsIdx === -1) {
      return { valid: false, reason: 'Signed PDF has no /Contents signature block.' };
    }

    const hexStart = contentsIdx + contentsTag.length;
    const hexEnd = ascii.indexOf('>', hexStart);
    if (hexEnd === -1) {
      return { valid: false, reason: 'Malformed /Contents signature hex delimiter.' };
    }

    if (len1 !== hexStart - 1 || start2 !== hexEnd + 1 || start2 + len2 !== pdfBytes.length) {
      return {
        valid: false,
        reason: 'ByteRange does not cover the complete PDF except for the /Contents signature string.',
      };
    }

    const rawHex = ascii.slice(hexStart, hexEnd).replace(/\s+/g, '');
    if (!rawHex || /^0+$/.test(rawHex)) {
      return { valid: false, reason: 'PDF signature container is empty (not cryptographically signed).' };
    }

    if (rawHex.length % 2 !== 0) {
      return { valid: false, reason: 'PDF signature container has an incomplete hexadecimal byte.' };
    }

    const { der: rawDerBuffer, asn1: cmsAsn1 } = trimCmsDer(Buffer.from(rawHex, 'hex'));
    const cmsContentInfo = new pkijs.ContentInfo({ schema: cmsAsn1 });
    if (cmsContentInfo.contentType !== pkijs.ContentInfo.SIGNED_DATA) {
      return { valid: false, reason: 'PDF signature container is not CMS SignedData.' };
    }
    const signedData = new pkijs.SignedData({ schema: cmsContentInfo.content });
    const signerInfo = signedData.signerInfos[0];
    if (!signerInfo) {
      return { valid: false, reason: 'No SignerInfo structure found inside PKCS#7 signature.' };
    }

    const signedAttributes = signerInfo.signedAttrs;
    const authenticatedAttributes = signedAttributes?.attributes;
    if (!signedAttributes || !authenticatedAttributes?.length) {
      return {
        valid: false,
        reason: 'PKCS#7 authenticatedAttributes missing messageDigest.',
        code: 'CMS_MESSAGE_DIGEST_ATTRIBUTE_MISSING',
        check: 'signedAttrs[1.2.840.113549.1.9.4]',
      };
    }

    const messageDigestAttribute = authenticatedAttributes.find(
      (attribute) => attribute.type === '1.2.840.113549.1.9.4'
    );
    if (!messageDigestAttribute) {
      return {
        valid: false,
        reason: 'PKCS#7 authenticatedAttributes missing messageDigest.',
        code: 'CMS_MESSAGE_DIGEST_ATTRIBUTE_MISSING',
        check: 'signedAttrs[1.2.840.113549.1.9.4]',
      };
    }
    const messageDigestValue = messageDigestAttribute.values[0];
    if (!(messageDigestValue instanceof asn1js.OctetString)) {
      return {
        valid: false,
        reason: 'PKCS#7 messageDigest attribute is not an OCTET STRING.',
        code: 'CMS_MESSAGE_DIGEST_ATTRIBUTE_INVALID',
        check: 'signedAttrs[1.2.840.113549.1.9.4]',
      };
    }

    const contentTypeAttribute = authenticatedAttributes.find(
      (attribute) => attribute.type === '1.2.840.113549.1.9.3'
    );
    if (!contentTypeAttribute) {
      return { valid: false, reason: 'PKCS#7 authenticatedAttributes missing contentType.' };
    }
    const contentTypeValue = contentTypeAttribute.values[0];
    if (
      !(contentTypeValue instanceof asn1js.ObjectIdentifier) ||
      contentTypeValue.valueBlock.toString() !== pkijs.SignedData.ID_DATA
    ) {
      return { valid: false, reason: 'PKCS#7 contentType attribute is invalid for detached PDF data.' };
    }

    const digestOid = signerInfo.digestAlgorithm.algorithmId;
    const hashName = OID_TO_HASH[digestOid];
    if (!hashName) {
      return { valid: false, reason: `Unsupported CMS digest algorithm (${digestOid}).` };
    }

    // Compute digest over ByteRange
    const range1 = pdfBytes.subarray(0, len1);
    const range2 = pdfBytes.subarray(start2, start2 + len2);
    const computedDigest = crypto.createHash(hashName).update(range1).update(range2).digest();
    const detachedBytes = Buffer.concat([range1, range2]);
    const documentHashHex = crypto.createHash('sha256').update(detachedBytes).digest('hex');
    const embeddedDigestBytes = Buffer.from(messageDigestValue.valueBlock.valueHexView);
    if (!embeddedDigestBytes.equals(computedDigest)) {
      return {
        valid: false,
        reason: 'PDF ByteRange digest does not match the PKCS#7 messageDigest attribute.',
        code: 'CMS_MESSAGE_DIGEST_MISMATCH',
        check: 'sha256(ByteRange) === signedAttrs[1.2.840.113549.1.9.4]',
      };
    }

    const signatureOid = signerInfo.signatureAlgorithm.algorithmId;
    if (!Object.prototype.hasOwnProperty.call(RSA_SIGNATURE_OIDS, signatureOid)) {
      return { valid: false, reason: `Unsupported CMS signature algorithm (${signatureOid}).` };
    }
    const signatureHash = RSA_SIGNATURE_OIDS[signatureOid];
    if (signatureHash && signatureHash !== hashName) {
      return { valid: false, reason: 'CMS signature and digest algorithms do not match.' };
    }

    const detachedData = new ArrayBuffer(detachedBytes.length);
    new Uint8Array(detachedData).set(detachedBytes);
    let signedDataVerification: Awaited<ReturnType<typeof signedData.verify>>;
    try {
      signedDataVerification = await signedData.verify({
        signer: 0,
        data: detachedData,
        checkChain: false,
        extendedMode: true,
      });
    } catch (error) {
      return {
        valid: false,
        reason: `CMS detached signature verification failed: ${error instanceof Error ? error.message : 'Invalid signature.'}`,
        code: 'CMS_SIGNATURE_INVALID',
        check: 'SignedData.verify(detached ByteRange, checkChain=false)',
      };
    }

    if (!signedDataVerification.signatureVerified || !signedDataVerification.signerCertificate) {
      return {
        valid: false,
        reason: 'CMS detached signature verification did not identify a valid signer certificate.',
        code: 'CMS_SIGNATURE_INVALID',
        check: 'SignedData.verify(detached ByteRange, checkChain=false)',
      };
    }

    const signerCertificateDer = Buffer.from(signedDataVerification.signerCertificate.toSchema().toBER(false));
    const signerCertificateAsn1 = forge.asn1.fromDer(
      forge.util.createBuffer(signerCertificateDer.toString('binary'))
    );
    const signerCert = forge.pki.certificateFromAsn1(signerCertificateAsn1);
    const targetSerial = (expectedSerialNumber || '').replace(/^0+/, '').toUpperCase();
    const signerSerial = (signerCert.serialNumber || '').replace(/^0+/, '').toUpperCase();
    if (targetSerial && signerSerial !== targetSerial) {
      return {
        valid: false,
        reason: `Signed certificate serial number does not match the selected certificate (${expectedSerialNumber}).`,
      };
    }

    const signerThumbprint = crypto.createHash('sha1').update(signerCertificateDer).digest('hex').toUpperCase();
    const targetThumbprint = (expectedThumbprint || '').replace(/\s/g, '').toUpperCase();
    if (targetThumbprint && signerThumbprint !== targetThumbprint) {
      return {
        valid: false,
        reason: 'Signed certificate thumbprint does not match the selected certificate.',
      };
    }
    const cnAttr = signerCert.subject?.getField('CN');
    const signerCommonName = cnAttr ? String(cnAttr.value) : '';
    if (
      expectedCommonName &&
      signerCommonName.trim().toLowerCase() !== expectedCommonName.trim().toLowerCase()
    ) {
      return {
        valid: false,
        reason: 'Signed certificate common name does not match the visible signature name.',
      };
    }

    const now = new Date();
    if (now < signerCert.validity.notBefore || now > signerCert.validity.notAfter) {
      return {
        valid: false,
        reason: 'Signer certificate in PDF signature is expired or not yet valid.',
      };
    }

    const kuExt = signerCert.getExtension('keyUsage');
    const keyUsageAllowsSigning = kuExt && (
      ('digitalSignature' in kuExt && kuExt.digitalSignature === true) ||
      ('nonRepudiation' in kuExt && kuExt.nonRepudiation === true)
    );
    if (kuExt && !keyUsageAllowsSigning) {
      return {
        valid: false,
        reason: 'Signer certificate does not permit digitalSignature or nonRepudiation.',
      };
    }

    return {
      valid: true,
      signerCommonName: signerCommonName || 'Unknown',
      signerThumbprint,
      signerSerialNumber: signerCert.serialNumber,
      digestAlgorithm: hashName.toUpperCase(),
      documentHash: documentHashHex,
    };
  } catch (err: unknown) {
    return {
      valid: false,
      reason: `PDF signature verification error: ${err instanceof Error ? err.message : 'Malformed PKCS#7 container'}`,
      code: 'PDF_SIGNATURE_VERIFICATION_ERROR',
      check: 'PDF/CMS parsing',
    };
  }
}

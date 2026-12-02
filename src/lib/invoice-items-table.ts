export type ItemTableColumnInput = {
  key: string;
  label: string;
  kind: "compact" | "flexible";
  values: readonly string[];
};

export type ItemTableColumnLayout = {
  key: string;
  label: string;
  kind: ItemTableColumnInput["kind"];
  width: number;
};

export type ItemTableLayout = {
  columns: ItemTableColumnLayout[];
  fontSize: number;
  padding: number;
  wrapText: boolean;
  breakWords: boolean;
};

type MeasureText = (text: string, fontSize: number, bold?: boolean) => number;

type ColumnMeasurements = {
  natural: number;
  minimum: number;
  breakMinimum: number;
};

type ColumnAllocation = {
  widths: number[];
  wrapText: boolean;
  breakWords: boolean;
};

const EXTRA_SPACE_COLUMNS: readonly string[] | null = null;
const wordsIn = (text: string) => text.trim().split(/\s+/).filter(Boolean);

function measureLongestWord(text: string, fontSize: number, bold: boolean, measureText: MeasureText) {
  return wordsIn(text).reduce(
    (width, word) => Math.max(width, measureText(word, fontSize, bold)),
    0
  );
}

function measureLongestCharacter(text: string, fontSize: number, bold: boolean, measureText: MeasureText) {
  return Array.from(text).reduce(
    (width, character) => Math.max(width, measureText(character, fontSize, bold)),
    0
  );
}

function allocateColumnWidths(
  columns: readonly ItemTableColumnInput[],
  measurements: readonly ColumnMeasurements[],
  availableWidth: number
) {
  const naturalWidths = measurements.map((measurement) => measurement.natural);
  const naturalWidth = naturalWidths.reduce((total, width) => total + width, 0);
  if (naturalWidth <= availableWidth) {
    const widths = naturalWidths.slice();
    const extraColumnIndexes = columns
      .map((column, index) =>
        EXTRA_SPACE_COLUMNS === null || EXTRA_SPACE_COLUMNS.includes(column.key) ? index : -1
      )
      .filter((index) => index >= 0);
    if (extraColumnIndexes.length === 0) return null;

    const extra = availableWidth - naturalWidth;
    const share = Math.floor(extra / extraColumnIndexes.length);
    extraColumnIndexes.forEach((index) => {
      widths[index] += share;
    });
    widths[extraColumnIndexes[extraColumnIndexes.length - 1]] += extra - share * extraColumnIndexes.length;
    const allocation: ColumnAllocation = { widths, wrapText: false, breakWords: false };
    return allocation;
  }

  const widths = columns.map((column, index) =>
    column.kind === "compact" ? measurements[index].natural : measurements[index].minimum
  );
  const flexibleIndexes = columns
    .map((column, index) => column.kind === "flexible" ? index : -1)
    .filter((index) => index >= 0);
  const flexibleAvailable = availableWidth - widths.reduce(
    (total, width, index) => total + (columns[index].kind === "compact" ? width : 0),
    0
  );
  const minimumFlexibleWidth = flexibleIndexes.reduce(
    (total, index) => total + measurements[index].minimum,
    0
  );

  if (flexibleAvailable < minimumFlexibleWidth) return null;

  if (flexibleIndexes.length === 0) return null;
  if (flexibleIndexes.length === 1) {
    widths[flexibleIndexes[0]] = flexibleAvailable;
    const allocation: ColumnAllocation = { widths, wrapText: true, breakWords: false };
    return allocation;
  }

  const remainingWidth = flexibleAvailable - minimumFlexibleWidth;
  const totalDemand = flexibleIndexes.reduce(
    (total, index) => total + Math.max(0, measurements[index].natural - measurements[index].minimum),
    0
  );
  flexibleIndexes.forEach((index) => {
    const demand = Math.max(0, measurements[index].natural - measurements[index].minimum);
    widths[index] += totalDemand > 0 ? remainingWidth * demand / totalDemand : remainingWidth / flexibleIndexes.length;
  });
  const allocation: ColumnAllocation = { widths, wrapText: true, breakWords: false };
  return allocation;
}

export function getInvoiceItemCellValue(item: any, key: string, rowIndex: number): string {
  if (key === "index") return String(rowIndex + 1);
  if (key === "description") return String(item?.descName || item?.desc || "-");
  if (key === "activity") {
    return item?.activity !== null && item?.activity !== undefined && String(item.activity).trim() !== ""
      ? String(item.activity)
      : "-";
  }
  if (key.startsWith("custom-")) {
    const customIndex = Number(key.slice("custom-".length));
    return String(item?.customValues?.[customIndex] ?? "-");
  }
  return String(item?.[key] ?? "-");
}

export function computeItemTableColumns(
  columns: readonly ItemTableColumnInput[],
  measureText: MeasureText,
  tableWidth: number,
  options: {
    fontSize: number;
    minFontSize: number;
    padding: number;
    minPadding: number;
  }
): ItemTableLayout {
  const measureColumns = (fontSize: number, padding: number, breakWords: boolean) =>
    columns.map((column): ColumnMeasurements => {
      const headerMax = measureText(column.label, fontSize, true);
      const headerMin = measureLongestWord(column.label, fontSize, true, measureText);
      const valueMax = column.values.reduce(
        (width, value) => Math.max(width, measureText(value, fontSize)),
        0
      );
      const valueMin = column.values.reduce(
        (width, value) => Math.max(width, measureLongestWord(value, fontSize, false, measureText)),
        0
      );
      const natural = Math.ceil(Math.max(headerMax, valueMax) + padding * 2);
      const minimum = Math.max(headerMin, valueMin) + padding * 2;
      const breakMinimum = Math.max(
        measureLongestCharacter(column.label, fontSize, true, measureText),
        ...column.values.map((value) => measureLongestCharacter(value, fontSize, false, measureText))
      ) + padding * 2;

      return {
        natural,
        minimum: breakWords ? breakMinimum : minimum,
        breakMinimum: Math.ceil(breakMinimum),
      };
    });

  const tryLayout = (fontSize: number, padding: number, breakWords: boolean) => {
    const measurements = measureColumns(fontSize, padding, breakWords);
    const allocation = allocateColumnWidths(columns, measurements, Math.round(tableWidth));
    if (!allocation) return null;
    allocation.breakWords = breakWords && allocation.wrapText;
    return {
      columns: allocation.widths.map((width, index) => ({
        key: columns[index].key,
        label: columns[index].label,
        kind: columns[index].kind,
        width,
      })),
      wrapText: allocation.wrapText,
      breakWords: allocation.breakWords,
    };
  };

  for (let padding = options.padding; padding >= options.minPadding; padding -= 1) {
    const layout = tryLayout(options.fontSize, padding, false);
    if (layout) return { ...layout, fontSize: options.fontSize, padding };
  }

  const minimumPadding = Math.max(0, options.minPadding);
  const fontStep = 0.25;
  const fontSizes: number[] = [];
  for (let fontSize = options.fontSize - fontStep; fontSize > options.minFontSize; fontSize -= fontStep) {
    fontSizes.push(fontSize);
  }
  if (options.minFontSize < options.fontSize) fontSizes.push(options.minFontSize);
  for (const fontSize of fontSizes) {
    const layout = tryLayout(fontSize, minimumPadding, false);
    if (layout) return { ...layout, fontSize, padding: minimumPadding };
  }

  const fallbackFontSize = options.minFontSize;
  const fallbackLayout = tryLayout(fallbackFontSize, minimumPadding, true);
  if (fallbackLayout) {
    return { ...fallbackLayout, fontSize: fallbackFontSize, padding: minimumPadding };
  }

  const measurements = measureColumns(fallbackFontSize, 0, true);
  const widths = measurements.map((measurement, index) =>
    columns[index].kind === "compact" ? measurement.natural : measurement.breakMinimum
  );
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total > Math.round(tableWidth)) {
    const flexibleIndexes = columns
      .map((column, index) => column.kind === "flexible" ? index : -1)
      .filter((index) => index >= 0);
    const compactWidth = columns.reduce(
      (sum, column, index) => sum + (column.kind === "compact" ? widths[index] : 0),
      0
    );
    const availableFlexible = Math.max(0, Math.round(tableWidth) - compactWidth);
    const totalFlexible = flexibleIndexes.reduce((sum, index) => sum + widths[index], 0);
    flexibleIndexes.forEach((index) => {
      widths[index] = totalFlexible > 0 ? availableFlexible * widths[index] / totalFlexible : 0;
    });
  }
  return {
    columns: columns.map((column, index) => ({
      key: column.key,
      label: column.label,
      kind: column.kind,
      width: widths[index],
    })),
    fontSize: fallbackFontSize,
    padding: 0,
    wrapText: true,
    breakWords: true,
  };
}

import type { sheets_v4 } from "@googleapis/sheets";
import type { CellValue } from "./schema.js";

type Request = sheets_v4.Schema$Request;
type Cell = sheets_v4.Schema$CellData;
type Spreadsheet = sheets_v4.Schema$Spreadsheet;
type Batch = sheets_v4.Params$Resource$Spreadsheets$Batchupdate;

export interface SheetsClient {
  readonly spreadsheets: {
    get(
      params: sheets_v4.Params$Resource$Spreadsheets$Get,
    ): Promise<{ data: Spreadsheet }>;
    getByDataFilter(
      params: sheets_v4.Params$Resource$Spreadsheets$Getbydatafilter,
    ): Promise<{ data: Spreadsheet }>;
    batchUpdate(
      params: Batch,
      options: { retry: false; retryConfig: { retry: 0 } },
    ): Promise<unknown>;
  };
}

export interface Sheet {
  id: number;
  name: string;
  grid: boolean;
  rowCount: number;
  columnCount: number;
  rows: Cell[][];
}

function literal(value: CellValue): Cell {
  if (value === null) return {};
  if (typeof value === "string")
    return { userEnteredValue: { stringValue: value } };
  if (typeof value === "number")
    return { userEnteredValue: { numberValue: value } };
  return { userEnteredValue: { boolValue: value } };
}

export function occupied(cell: Cell | undefined): boolean {
  return (
    Object.keys(cell?.userEnteredValue ?? {}).length > 0 ||
    Object.keys(cell?.effectiveValue ?? {}).length > 0
  );
}

export function lastUsedRow(rows: readonly Cell[][]): number {
  return rows.findLastIndex((row) => row.some(occupied));
}

export function cellValue(cell: Cell | undefined): CellValue {
  const value = cell?.effectiveValue ?? cell?.userEnteredValue;
  return value?.stringValue ?? value?.numberValue ?? value?.boolValue ?? null;
}

const PROPERTIES =
  "sheetId,title,sheetType,gridProperties(rowCount,columnCount)";

function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { response?: { status?: unknown } }).response
    ?.status;
  return typeof status === "number" ? status : undefined;
}

export async function connect(spreadsheetId: string, client?: SheetsClient) {
  if (
    typeof spreadsheetId !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(spreadsheetId)
  ) {
    throw new Error("Specify a valid Google Spreadsheet ID.");
  }
  if (!client) {
    try {
      const { auth, sheets } = await import("@googleapis/sheets");
      const googleAuth = new auth.GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/spreadsheets"],
      });
      await googleAuth.getClient();
      client = sheets({ version: "v4", auth: googleAuth });
    } catch {
      throw new Error(
        "Google authentication failed. Check Application Default Credentials and Sheets access.",
      );
    }
  }
  return new SpreadsheetConnection(spreadsheetId, client);
}

class SpreadsheetConnection {
  constructor(
    private readonly spreadsheetId: string,
    private readonly client: SheetsClient,
  ) {}

  private async readSheets(request: () => Promise<{ data: Spreadsheet }>) {
    try {
      const { data } = await request();
      return data.sheets ?? [];
    } catch (error) {
      const status = httpStatus(error);
      const detail = status === undefined ? "" : ` (HTTP ${status})`;
      throw new Error(
        `Could not read the spreadsheet${detail}. Check Sheets API access, credentials, and the target ID.`,
      );
    }
  }

  async read(names: readonly string[]): Promise<Sheet[]> {
    const known = new Set(names.map((name) => name.toLowerCase()));
    const sheets = (
      await this.readSheets(() =>
        this.client.spreadsheets.get({
          spreadsheetId: this.spreadsheetId,
          fields: `sheets(properties(${PROPERTIES}))`,
        }),
      )
    ).map(({ properties }) => {
      if (properties?.sheetId == null || typeof properties.title !== "string") {
        throw new Error("Sheets API returned incomplete sheet properties.");
      }
      return {
        id: properties.sheetId,
        name: properties.title,
        grid: properties.sheetType === "GRID",
        rowCount: properties.gridProperties?.rowCount ?? 0,
        columnCount: properties.gridProperties?.columnCount ?? 0,
        rows: [] as Cell[][],
      };
    });

    const selected = sheets.filter(
      (sheet) => sheet.grid && known.has(sheet.name.toLowerCase()),
    );
    if (selected.length === 0) return sheets;
    const data = await this.readSheets(() =>
      this.client.spreadsheets.getByDataFilter({
        spreadsheetId: this.spreadsheetId,
        requestBody: {
          dataFilters: selected.map(({ id }) => ({
            gridRange: { sheetId: id },
          })),
        },
        fields:
          "sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue,effectiveValue))))",
      }),
    );
    const byId = new Map(
      data.map((sheet) => [sheet.properties?.sheetId, sheet]),
    );
    for (const sheet of selected) {
      if (sheet.rowCount < 1 || sheet.columnCount < 1) {
        throw new Error(
          `Sheets API returned incomplete grid dimensions for "${sheet.name}".`,
        );
      }
      const result = byId.get(sheet.id);
      if (!result)
        throw new Error(
          "The spreadsheet changed while reading managed sheets.",
        );
      const [grid, ...otherGrids] = result.data ?? [];
      if (otherGrids.length > 0 || grid?.startRow || grid?.startColumn) {
        throw new Error("Sheets API returned an unexpected grid range.");
      }
      sheet.rows = (grid?.rowData ?? []).map((row) => row.values ?? []);
    }
    return sheets;
  }

  async commit(requests: Request[], label: string): Promise<void> {
    const requestBody = { requests };
    if (Buffer.byteLength(JSON.stringify(requestBody)) > 2_000_000) {
      throw new Error(
        `${label} exceeds the 2 MB batch limit. Split the unapplied work into smaller migrations.`,
      );
    }
    try {
      await this.client.spreadsheets.batchUpdate(
        { spreadsheetId: this.spreadsheetId, requestBody },
        // Override client-wide Gaxios retry settings as well as the retry flag.
        { retry: false, retryConfig: { retry: 0 } },
      );
    } catch (error) {
      const status = httpStatus(error);
      if (status === 413) {
        throw new Error(
          `${label} exceeds the Sheets API request limit. Split the unapplied work into smaller migrations.`,
        );
      }
      if (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 499
      ) {
        throw new Error(
          `${label} was rejected by Sheets (HTTP ${status}). Check permissions and protected ranges. If a Sheets limit was reached, split the unapplied work into smaller migrations.`,
        );
      }
      throw new Error(
        `${label} has an unknown outcome. Confirm that the request has finished, then check migration status before retrying. Investigate manually if you cannot confirm the outcome.`,
      );
    }
  }
}

export class BatchPlan {
  readonly requests: Request[] = [];

  private readonly sheets: Map<string, Sheet>;
  private readonly usedIds: Set<number>;
  private nextSheetId = 1;

  constructor(sheets: readonly Sheet[]) {
    this.sheets = new Map(
      sheets.map((sheet) => [sheet.name.toLowerCase(), sheet]),
    );
    this.usedIds = new Set(sheets.map((sheet) => sheet.id));
  }

  get(name: string): Sheet | undefined {
    return this.sheets.get(name.toLowerCase());
  }

  create(name: string, columns: readonly string[]): Sheet {
    if (this.get(name)) throw new Error(`Sheet "${name}" already exists.`);
    while (this.usedIds.has(this.nextSheetId)) this.nextSheetId++;
    const id = this.nextSheetId++;
    const sheet: Sheet = {
      id,
      name,
      grid: true,
      rowCount: 1,
      columnCount: columns.length,
      rows: [],
    };
    this.requests.push({
      addSheet: {
        properties: {
          sheetId: id,
          title: name,
          gridProperties: {
            rowCount: sheet.rowCount,
            columnCount: sheet.columnCount,
          },
        },
      },
    });
    this.sheets.set(name.toLowerCase(), sheet);
    this.write(sheet, 0, 0, [columns]);
    return sheet;
  }

  write(
    sheet: Sheet,
    row: number,
    column: number,
    values: readonly (readonly CellValue[])[],
  ): void {
    const rowCount = Math.max(sheet.rowCount, row + values.length);
    const columnCount = values.reduce(
      (count, cells) => Math.max(count, column + cells.length),
      sheet.columnCount,
    );
    if (rowCount > sheet.rowCount) {
      this.requests.push({
        appendDimension: {
          sheetId: sheet.id,
          dimension: "ROWS",
          length: rowCount - sheet.rowCount,
        },
      });
      sheet.rowCount = rowCount;
    }
    if (columnCount > sheet.columnCount) {
      this.requests.push({
        appendDimension: {
          sheetId: sheet.id,
          dimension: "COLUMNS",
          length: columnCount - sheet.columnCount,
        },
      });
      sheet.columnCount = columnCount;
    }
    const rows = values.map((cells, index) => {
      const destination = (sheet.rows[row + index] ??= []);
      const encoded = cells.map(literal);
      encoded.forEach((cell, offset) => {
        destination[column + offset] = cell;
      });
      return { values: encoded };
    });
    this.requests.push({
      updateCells: {
        start: { sheetId: sheet.id, rowIndex: row, columnIndex: column },
        rows,
        fields: "userEnteredValue",
      },
    });
  }
}

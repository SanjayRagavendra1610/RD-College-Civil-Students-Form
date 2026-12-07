import { google } from "googleapis";
import {
  checkRateLimit,
  getRequestOrigin,
  hasAdminSession,
  isAllowedOrigin,
  optionsResponse,
  parseJsonBody,
  response,
} from "./_shared/admin-auth.mjs";
import { ensureStudentSheet, SPREADSHEET_ID } from "./_shared/lead-sheet-schema.mjs";

const ADMIN_API_LIMIT = 300;
const ADMIN_API_WINDOW_MS = 15 * 60 * 1000;
const MAX_DELETE_IDS = 500;

function sheetsClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !SPREADSHEET_ID) {
    throw new Error("Google Sheets is not configured.");
  }
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

async function getSheetRows(sheets, spreadsheetId) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties(sheetId,title,gridProperties)",
  });
  const worksheetProperties = (spreadsheet.data.sheets || []).map((sheet) => sheet.properties).filter(Boolean);
  const studentSheet = await ensureStudentSheet(sheets, spreadsheetId, worksheetProperties);
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `'${studentSheet.title.replace(/'/g, "''")}'!A2:L`,
  });
  return { studentSheet, values: result.data.values || [] };
}

function toEntry(row, index) {
  const submittedAt = String(row[0] || "");
  const date = new Date(submittedAt);
  return {
    id: String(row[11] || `sheet-row-${index + 2}`),
    submittedAt,
    submittedReadable: Number.isNaN(date.getTime()) ? submittedAt : date.toLocaleString("en-IN"),
    studentName: String(row[1] || ""),
    schoolName: String(row[2] || ""),
    district: String(row[3] || ""),
    className: String(row[4] || ""),
    parentName: String(row[5] || ""),
    parentPhone: String(row[6] || ""),
    parentEmail: String(row[7] || ""),
    interest: String(row[8] || ""),
    message: String(row[9] || ""),
    civilServiceInterested: String(row[10] || ""),
    targetAccount: "rdccpscollege@gmail.com",
  };
}

export async function handler(event) {
  const origin = getRequestOrigin(event);
  if (event.httpMethod === "OPTIONS") return optionsResponse(event, "GET, DELETE");
  if (!["GET", "DELETE"].includes(event.httpMethod)) {
    return response(405, { success: false, error: "Method not allowed." }, origin);
  }
  if (!isAllowedOrigin(event)) return response(403, { success: false, error: "Origin not allowed." });

  const rate = checkRateLimit(event, "admin-leads", ADMIN_API_LIMIT, ADMIN_API_WINDOW_MS);
  if (!rate.allowed) {
    return response(
      429,
      { success: false, error: "Too many requests. Please wait and try again." },
      origin,
      { "Retry-After": String(rate.retryAfterSeconds) },
    );
  }

  if (!hasAdminSession(event)) return response(401, { success: false, error: "Admin sign-in required." }, origin);

  try {
    let deletePayload = null;
    if (event.httpMethod === "DELETE") {
      const parsed = parseJsonBody(event, 65536);
      if (!parsed.ok) return response(parsed.status, { success: false, error: parsed.error }, origin);
      deletePayload = parsed.data;
      const deleteAll = deletePayload.deleteAll === true;
      if (!deleteAll) {
        if (!Array.isArray(deletePayload.ids) || deletePayload.ids.length === 0) {
          return response(400, { success: false, error: "Choose at least one response to delete." }, origin);
        }
        if (deletePayload.ids.length > MAX_DELETE_IDS) {
          return response(400, { success: false, error: `Cannot delete more than ${MAX_DELETE_IDS} responses at once.` }, origin);
        }
        if (deletePayload.ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 150)) {
          return response(400, { success: false, error: "Invalid response ID in delete request." }, origin);
        }
      }
    }

    const sheets = sheetsClient();
    const spreadsheetId = SPREADSHEET_ID;
    const { studentSheet, values } = await getSheetRows(sheets, spreadsheetId);

    if (event.httpMethod === "DELETE") {
      const deleteAll = deletePayload.deleteAll === true;
      const ids = new Set(deleteAll ? [] : deletePayload.ids.map((id) => id.trim()));
      const indexes = values.map((row, index) => ({ row, index }))
        .filter(({ row, index }) => deleteAll || ids.has(String(row[11] || `sheet-row-${index + 2}`)))
        .map(({ index }) => index + 1)
        .sort((a, b) => b - a);
      if (indexes.length) {
        const requests = indexes.map((startIndex) => ({
          deleteDimension: {
            range: { sheetId: studentSheet.sheetId, dimension: "ROWS", startIndex, endIndex: startIndex + 1 },
          },
        }));
        await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
      }
      return response(200, { success: true, deletedCount: indexes.length }, origin);
    }

    const rows = values.map(toEntry).sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
    return response(200, {
      success: true,
      rows,
      sheetUrl: `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`,
    }, origin);
  } catch (error) {
    console.error("admin-leads failed", { status: error?.response?.status || 500 });
    return response(500, { success: false, error: "Could not load saved responses from Google Sheets." }, origin);
  }
}

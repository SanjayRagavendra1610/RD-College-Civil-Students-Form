import { google } from "googleapis";
import { ensureStudentSheet, SPREADSHEET_ID, STUDENT_SHEET_HEADERS } from "./_shared/lead-sheet-schema.mjs";
import {
  checkRateLimit,
  getRequestOrigin,
  isAllowedOrigin,
  optionsResponse,
  parseJsonBody,
  response,
  validPhone,
} from "./_shared/admin-auth.mjs";

const SUBMIT_LIMIT = 20;
const SUBMIT_WINDOW_MS = 15 * 60 * 1000;

const REQUIRED_FIELD_LIMITS = {
  studentName: 500,
  schoolName: 500,
  district: 100,
  className: 100,
  parentName: 500,
  parentPhone: 30,
  interest: 1000,
  civilServiceInterested: 10,
};

const TAMIL_NADU_DISTRICTS = new Set([
  "Ariyalur", "Chengalpattu", "Chennai", "Coimbatore", "Cuddalore", "Dharmapuri",
  "Dindigul", "Erode", "Kallakurichi", "Kancheepuram", "Kanniyakumari", "Karur",
  "Krishnagiri", "Madurai", "Mayiladuthurai", "Nagapattinam", "Namakkal", "Perambalur",
  "Pudukkottai", "Ramanathapuram", "Ranipet", "Salem", "Sivaganga", "Tenkasi",
  "Thanjavur", "Theni", "The Nilgiris", "Thoothukudi", "Tiruchirappalli", "Tirunelveli",
  "Tirupathur", "Tiruppur", "Tiruvallur", "Tiruvannamalai", "Tiruvarur", "Vellore",
  "Viluppuram", "Virudhunagar",
]);

export async function handler(event) {
  const origin = getRequestOrigin(event);
  if (event.httpMethod === "OPTIONS") return optionsResponse(event, "POST", "Content-Type");
  if (event.httpMethod !== "POST") return response(405, { success: false, error: "Method not allowed." }, origin);
  if (!isAllowedOrigin(event)) return response(403, { success: false, error: "Origin not allowed." });

  const rate = checkRateLimit(event, "submit-lead", SUBMIT_LIMIT, SUBMIT_WINDOW_MS);
  if (!rate.allowed) {
    return response(
      429,
      { success: false, error: "Too many submissions. Please wait a few minutes and try again." },
      origin,
      { "Retry-After": String(rate.retryAfterSeconds) },
    );
  }

  try {
    if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !SPREADSHEET_ID) {
      console.error("Missing Google Sheets service account credentials or spreadsheet ID.");
      return response(503, {
        success: false,
        code: "SHEETS_NOT_CONFIGURED",
        error: "Registration is temporarily unavailable. Please contact the organizer to configure Google Sheets access.",
      }, origin);
    }

    const parsed = parseJsonBody(event, 32768);
    if (!parsed.ok) return response(parsed.status, { success: false, error: parsed.error }, origin);
    const payload = parsed.data;

    if (String(payload.companyWebsite || "").trim()) {
      return response(400, { success: false, error: "Invalid submission." }, origin);
    }

    for (const [field, maxLen] of Object.entries(REQUIRED_FIELD_LIMITS)) {
      if (typeof payload[field] !== "string" || !payload[field].trim()) {
        return response(400, { success: false, error: `Missing or invalid field: ${field}` }, origin);
      }
      if (payload[field].length > maxLen) {
        return response(400, { success: false, error: `Field is too long: ${field}` }, origin);
      }
    }
    if (!TAMIL_NADU_DISTRICTS.has(payload.district.trim())) {
      return response(400, { success: false, error: "Select a valid Tamil Nadu district." }, origin);
    }
    if (!validPhone(payload.parentPhone)) {
      return response(400, { success: false, error: "Enter a valid parent phone number." }, origin);
    }
    if (!["Yes", "No"].includes(payload.civilServiceInterested)) {
      return response(400, { success: false, error: "Choose Yes or No for Civil Service Exam Preparation." }, origin);
    }

    if (typeof payload.parentEmail !== "undefined" && typeof payload.parentEmail !== "string") {
      return response(400, { success: false, error: "Invalid parent email." }, origin);
    }
    const parentEmail = String(payload.parentEmail || "").trim();
    if (parentEmail.length > 320 || (parentEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail))) {
      return response(400, { success: false, error: "Enter a valid parent email address." }, origin);
    }
    if (typeof payload.message !== "undefined" && typeof payload.message !== "string") {
      return response(400, { success: false, error: "Invalid field: message" }, origin);
    }
    if (String(payload.message || "").length > 5000) {
      return response(400, { success: false, error: "Message is too long." }, origin);
    }

    const recordId = String(payload.id || "");
    if (!/^[a-zA-Z0-9_-]{12,150}$/.test(recordId)) {
      return response(400, { success: false, error: "Missing or invalid submission ID." }, origin);
    }

    const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    const sheets = google.sheets({ version: "v4", auth });
    const spreadsheetId = SPREADSHEET_ID;
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties(sheetId,title,gridProperties)",
    });
    const worksheetProperties = (spreadsheet.data.sheets || []).map((sheet) => sheet.properties).filter(Boolean);
    const studentSheet = await ensureStudentSheet(sheets, spreadsheetId, worksheetProperties);
    const sheetTitle = studentSheet.title.replace(/'/g, "''");

    const existingIds = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${sheetTitle}'!L2:L`,
    });
    if ((existingIds.data.values || []).some((row) => String(row[0] || "") === recordId)) {
      return response(200, { success: true, duplicate: true }, origin);
    }

    const values = [
      new Date().toISOString(),
      payload.studentName.trim(),
      payload.schoolName.trim(),
      payload.district.trim(),
      payload.className.trim(),
      payload.parentName.trim(),
      payload.parentPhone.trim(),
      parentEmail,
      payload.interest.trim(),
      String(payload.message || "").trim(),
      payload.civilServiceInterested,
      recordId,
    ];
    if (values.length !== STUDENT_SHEET_HEADERS.length) throw new Error("Student row does not match sheet schema.");

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${sheetTitle}'!A:L`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [values] },
    });
    return response(200, { success: true }, origin);
  } catch (error) {
    // Keep permission details out of logs and return an actionable public message.
    console.error("submit-lead failed", { status: error?.response?.status || 500 });
    const googleError = error?.response?.data?.error;
    if (error?.response?.status === 403 && googleError?.message === "The caller does not have permission") {
      return response(503, {
        success: false,
        code: "SHEET_ACCESS_DENIED",
        error: "Registration is temporarily unavailable because Google Sheet access has not been granted. Please contact the organizer.",
      }, origin);
    }
    return response(500, { success: false, error: "Could not save to Google Sheets. Please try again." }, origin);
  }
}

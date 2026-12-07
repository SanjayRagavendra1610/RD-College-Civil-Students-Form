import { google } from "googleapis";
import {
  checkRateLimit,
  getRequestOrigin,
  isAllowedOrigin,
  optionsResponse,
  parseJsonBody,
  response,
  validPhone,
} from "./_shared/admin-auth.mjs";
import {
  ensureScholarshipSheet,
  getScholarshipSpreadsheetId,
  SCHOLARSHIP_SHEET_HEADERS,
} from "./_shared/scholarship-sheet-schema.mjs";

const SUBMIT_LIMIT = 20;
const SUBMIT_WINDOW_MS = 15 * 60 * 1000;

const REQUIRED_FIELDS = [
  "studentName", "studentMobile", "emailId", "guardianName", "parentMobile",
  "residentialAddress", "district", "class10Year", "class10Board", "class10Marks",
  "class10MaxMarks", "class12Year", "class12Board", "class12Marks", "class12MaxMarks",
  "preferredCourse", "class12School",
];

const TAMIL_NADU_DISTRICTS = new Set([
  "Ariyalur", "Chengalpattu", "Chennai", "Coimbatore", "Cuddalore", "Dharmapuri",
  "Dindigul", "Erode", "Kallakurichi", "Kancheepuram", "Kanniyakumari", "Karur",
  "Krishnagiri", "Madurai", "Mayiladuthurai", "Nagapattinam", "Namakkal", "Perambalur",
  "Pudukkottai", "Ramanathapuram", "Ranipet", "Salem", "Sivaganga", "Tenkasi",
  "Thanjavur", "Theni", "The Nilgiris", "Thoothukudi", "Tiruchirappalli", "Tirunelveli",
  "Tirupathur", "Tiruppur", "Tiruvallur", "Tiruvannamalai", "Tiruvarur", "Vellore",
  "Viluppuram", "Virudhunagar",
]);

const BOARDS = new Set(["State Board", "CBSE", "ICSE", "Other"]);
const COURSES = new Set([
  "B.Com with CA",
  "B.Com with CMA",
  "B.Com with CS",
  "B.Com with ACCA",
  "B.A. Political Science with Civil Services Preparation",
  "B.A. Public Administration with Civil Services Preparation",
]);

function numberInRange(value, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max;
}

export async function handler(event) {
  const origin = getRequestOrigin(event);
  if (event.httpMethod === "OPTIONS") return optionsResponse(event, "POST", "Content-Type");
  if (event.httpMethod !== "POST") return response(405, { success: false, error: "Method not allowed." }, origin);
  if (!isAllowedOrigin(event)) return response(403, { success: false, error: "Origin not allowed." });

  const rate = checkRateLimit(event, "submit-scholarship", SUBMIT_LIMIT, SUBMIT_WINDOW_MS);
  if (!rate.allowed) {
    return response(
      429,
      { success: false, error: "Too many submissions. Please wait a few minutes and try again." },
      origin,
      { "Retry-After": String(rate.retryAfterSeconds) },
    );
  }

  try {
    const spreadsheetId = getScholarshipSpreadsheetId();
    if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !spreadsheetId) {
      console.error("Missing Google Sheets service account credentials or GOOGLE_SCHOLARSHIP_SHEET_ID.");
      return response(503, {
        success: false,
        code: "SHEETS_NOT_CONFIGURED",
        error: "Scholarship applications are temporarily unavailable. Please contact the organizer.",
      }, origin);
    }

    const parsed = parseJsonBody(event, 32768);
    if (!parsed.ok) return response(parsed.status, { success: false, error: parsed.error }, origin);
    const payload = parsed.data;

    if (String(payload.companyWebsite || "").trim()) {
      return response(400, { success: false, error: "Invalid application." }, origin);
    }

    for (const field of REQUIRED_FIELDS) {
      if (typeof payload[field] !== "string" || !payload[field].trim()) {
        return response(400, { success: false, error: "Please complete all required fields." }, origin);
      }
      if (payload[field].length > 1000) {
        return response(400, { success: false, error: "One or more fields are too long." }, origin);
      }
    }

    if (!TAMIL_NADU_DISTRICTS.has(payload.district.trim())) {
      return response(400, { success: false, error: "Select a valid Tamil Nadu district." }, origin);
    }
    if (!BOARDS.has(payload.class10Board) || !BOARDS.has(payload.class12Board)) {
      return response(400, { success: false, error: "Select a valid education board for both classes." }, origin);
    }
    for (const field of ["class10BoardOther", "class12BoardOther"]) {
      if (typeof payload[field] !== "undefined" && typeof payload[field] !== "string") {
        return response(400, { success: false, error: "Enter a valid education board." }, origin);
      }
      if (String(payload[field] || "").length > 100) {
        return response(400, { success: false, error: "Education board name is too long." }, origin);
      }
    }
    if ((payload.class10Board === "Other" && !String(payload.class10BoardOther || "").trim()) ||
        (payload.class12Board === "Other" && !String(payload.class12BoardOther || "").trim())) {
      return response(400, { success: false, error: "Please enter the other education board name." }, origin);
    }
    if (!COURSES.has(payload.preferredCourse)) {
      return response(400, { success: false, error: "Select a valid preferred course." }, origin);
    }
    if (!validPhone(payload.studentMobile) || !validPhone(payload.parentMobile)) {
      return response(400, { success: false, error: "Enter valid student and parent mobile numbers." }, origin);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.emailId.trim()) || payload.emailId.length > 320) {
      return response(400, { success: false, error: "Enter a valid email address." }, origin);
    }
    for (const field of ["class10Year", "class12Year"]) {
      if (!/^\d{4}$/.test(payload[field]) || !numberInRange(payload[field], 2000, 2100)) {
        return response(400, { success: false, error: "Enter a valid year of passing for both classes." }, origin);
      }
    }
    for (const [obtained, maximum] of [["class10Marks", "class10MaxMarks"], ["class12Marks", "class12MaxMarks"]]) {
      if (!numberInRange(payload[maximum], 0.01, 100000) || !numberInRange(payload[obtained], 0, Number(payload[maximum]))) {
        return response(400, { success: false, error: "Marks obtained must be within the maximum marks for each class." }, origin);
      }
    }
    if (payload.declarationAccepted !== true) {
      return response(400, { success: false, error: "Accept the declaration to submit your application." }, origin);
    }

    const recordId = String(payload.recordId || "");
    if (!/^[a-zA-Z0-9_-]{12,150}$/.test(recordId)) {
      return response(400, { success: false, error: "Invalid application ID." }, origin);
    }

    const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    const sheets = google.sheets({ version: "v4", auth });
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties(sheetId,title,gridProperties)",
    });
    const worksheetProperties = (spreadsheet.data.sheets || []).map((sheet) => sheet.properties).filter(Boolean);
    const scholarshipSheet = await ensureScholarshipSheet(sheets, spreadsheetId, worksheetProperties);
    const sheetTitle = scholarshipSheet.title.replace(/'/g, "''");
    const existingIds = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${sheetTitle}'!B2:B`,
    });
    if ((existingIds.data.values || []).some((row) => String(row[0] || "") === recordId)) {
      return response(200, { success: true, duplicate: true }, origin);
    }

    const values = [
      new Date().toISOString(),
      recordId,
      payload.studentName.trim(),
      payload.studentMobile.trim(),
      payload.emailId.trim(),
      payload.guardianName.trim(),
      payload.parentMobile.trim(),
      payload.residentialAddress.trim(),
      payload.district.trim(),
      payload.class10Year,
      payload.class10Board,
      String(payload.class10BoardOther || "").trim(),
      String(Number(payload.class10Marks)),
      String(Number(payload.class10MaxMarks)),
      payload.class12Year,
      payload.class12Board,
      String(payload.class12BoardOther || "").trim(),
      String(Number(payload.class12Marks)),
      String(Number(payload.class12MaxMarks)),
      payload.preferredCourse,
      payload.class12School.trim(),
      "Yes",
    ];
    if (values.length !== SCHOLARSHIP_SHEET_HEADERS.length) throw new Error("Scholarship row does not match sheet schema.");

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `'${sheetTitle}'!A:V`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [values] },
    });
    return response(200, { success: true }, origin);
  } catch (error) {
    console.error("submit-scholarship failed", { status: error?.response?.status || 500 });
    const googleError = error?.response?.data?.error;
    if (error?.response?.status === 403 && googleError?.message === "The caller does not have permission") {
      return response(503, {
        success: false,
        code: "SHEET_ACCESS_DENIED",
        error: "Scholarship applications are temporarily unavailable. Please contact the organizer.",
      }, origin);
    }
    return response(500, { success: false, error: "Could not save your application. Please try again." }, origin);
  }
}

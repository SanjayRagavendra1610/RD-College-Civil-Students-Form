import { google } from "googleapis";
import { allowedOrigins } from "./_shared/admin-auth.mjs";
import { SPREADSHEET_ID } from "./_shared/lead-sheet-schema.mjs";
import { ensureScholarshipSheet, SCHOLARSHIP_SHEET_HEADERS } from "./_shared/scholarship-sheet-schema.mjs";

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

function json(statusCode, body, origin = "") {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...(origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    },
    body: JSON.stringify(body),
  };
}

function numberInRange(value, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max;
}

function validPhone(value) {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 && /^[0-9+() .-]+$/.test(value);
}

export async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin || "";
  const origins = allowedOrigins();
  const allowedOrigin = origin && origins.has(origin) ? origin : [...origins][0];

  if (event.httpMethod === "OPTIONS") {
    if (origin && !origins.has(origin)) return json(403, { success: false, error: "Origin not allowed." });
    return {
      statusCode: 204,
      headers: {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      },
      body: "",
    };
  }
  if (event.httpMethod !== "POST") return json(405, { success: false, error: "Method not allowed." });
  if (origin && !origins.has(origin)) return json(403, { success: false, error: "Origin not allowed." });

  try {
    if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON || !SPREADSHEET_ID) {
      console.error("Missing Google Sheets service account credentials or spreadsheet ID.");
      return json(503, {
        success: false,
        code: "SHEETS_NOT_CONFIGURED",
        error: "Scholarship applications are temporarily unavailable. Please contact the organizer.",
      }, origin);
    }

    const payload = JSON.parse(event.body || "{}");
    if (String(payload.companyWebsite || "").trim()) return json(400, { success: false, error: "Invalid application." }, origin);

    for (const field of REQUIRED_FIELDS) {
      if (typeof payload[field] !== "string" || !payload[field].trim()) {
        return json(400, { success: false, error: "Please complete all required fields." }, origin);
      }
      if (payload[field].length > 1000) {
        return json(400, { success: false, error: "One or more fields are too long." }, origin);
      }
    }

    if (!TAMIL_NADU_DISTRICTS.has(payload.district.trim())) {
      return json(400, { success: false, error: "Select a valid Tamil Nadu district." }, origin);
    }
    if (!BOARDS.has(payload.class10Board) || !BOARDS.has(payload.class12Board)) {
      return json(400, { success: false, error: "Select a valid education board for both classes." }, origin);
    }
    for (const field of ["class10BoardOther", "class12BoardOther"]) {
      if (typeof payload[field] !== "undefined" && typeof payload[field] !== "string") {
        return json(400, { success: false, error: "Enter a valid education board." }, origin);
      }
      if (String(payload[field] || "").length > 100) {
        return json(400, { success: false, error: "Education board name is too long." }, origin);
      }
    }
    if ((payload.class10Board === "Other" && !String(payload.class10BoardOther || "").trim()) ||
        (payload.class12Board === "Other" && !String(payload.class12BoardOther || "").trim())) {
      return json(400, { success: false, error: "Please enter the other education board name." }, origin);
    }
    if (!COURSES.has(payload.preferredCourse)) {
      return json(400, { success: false, error: "Select a valid preferred course." }, origin);
    }
    if (!validPhone(payload.studentMobile.trim()) || !validPhone(payload.parentMobile.trim())) {
      return json(400, { success: false, error: "Enter valid student and parent mobile numbers." }, origin);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.emailId.trim()) || payload.emailId.length > 320) {
      return json(400, { success: false, error: "Enter a valid email address." }, origin);
    }
    for (const field of ["class10Year", "class12Year"]) {
      if (!/^\d{4}$/.test(payload[field]) || !numberInRange(payload[field], 2000, 2100)) {
        return json(400, { success: false, error: "Enter a valid year of passing for both classes." }, origin);
      }
    }
    for (const [obtained, maximum] of [["class10Marks", "class10MaxMarks"], ["class12Marks", "class12MaxMarks"]]) {
      if (!numberInRange(payload[maximum], 0.01, 100000) || !numberInRange(payload[obtained], 0, Number(payload[maximum]))) {
        return json(400, { success: false, error: "Marks obtained must be within the maximum marks for each class." }, origin);
      }
    }
    if (payload.declarationAccepted !== true) {
      return json(400, { success: false, error: "Accept the declaration to submit your application." }, origin);
    }

    const recordId = String(payload.recordId || "");
    if (!/^[a-zA-Z0-9_-]{12,150}$/.test(recordId)) {
      return json(400, { success: false, error: "Invalid application ID." }, origin);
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
    const scholarshipSheet = await ensureScholarshipSheet(sheets, spreadsheetId, worksheetProperties);
    const sheetTitle = scholarshipSheet.title.replace(/'/g, "''");
    const existingIds = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${sheetTitle}'!B2:B`,
    });
    if ((existingIds.data.values || []).some((row) => String(row[0] || "") === recordId)) {
      return json(200, { success: true, duplicate: true }, origin);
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
    return json(200, { success: true }, origin);
  } catch (error) {
    console.error("submit-scholarship failed", { status: error?.response?.status || 500 });
    const googleError = error?.response?.data?.error;
    if (error?.response?.status === 403 && googleError?.message === "The caller does not have permission") {
      return json(503, {
        success: false,
        code: "SHEET_ACCESS_DENIED",
        error: "Scholarship applications are temporarily unavailable. Please contact the organizer.",
      }, origin);
    }
    return json(500, { success: false, error: "Could not save your application. Please try again." }, origin);
  }
}
